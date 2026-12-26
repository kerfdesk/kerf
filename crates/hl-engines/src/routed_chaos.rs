// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Garbage-in harness for the router and the TWAP. Only looks for panics and for
//! orders that break the hard rules (price limit, side, size > 0).

use crate::fuzz_tests::Rng;
use crate::maker_chase::RepriceMode;
use crate::passive_twap::{PassiveTwap, SliceMode, TwapConfig};
use crate::sim_desk::route;
use crate::smart_router::{RouterConfig, RouterVenue, SmartRouter, LEG_TAKER};
use crate::{
    make_cloid, Cloid, ExecCmd, ExecResult, Fill, MarketSpec, RejectKind, RoutedTask, Timing,
};
use hl_core::book::{L2Book, Level};
use hl_core::builder::{FeeStamp, FeeTier};
use hl_core::px;
use hl_core::ws::Trade;
use rust_decimal::Decimal;
use std::str::FromStr;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

const COINS: [&str; 3] = ["xyz:NVDA", "io:NVDA", "km:NVDA"];

struct World {
    rng: Rng,
    base: Decimal,
    szds: Vec<u32>,
    coins: Vec<&'static str>,
    now: u64,
    late: bool,
    sent: Vec<ExecCmd>,
    cloids: Vec<Cloid>,
    is_buy: bool,
    limit: Option<Decimal>,
    log: Vec<String>,
}

impl World {
    fn px(&mut self) -> Decimal {
        let k = self.rng.range(-30, 30);
        let tick = px::tick_at(self.base, self.szds[0]);
        (self.base + tick * Decimal::from(k)).max(Decimal::ZERO)
    }

    fn sz(&mut self) -> Decimal {
        match self.rng.below(8) {
            0 => Decimal::ZERO,
            1 => d("1000000000000000"),
            2 => d("0.00000001"),
            3 => d("-1"),
            _ => px::lot(self.szds[0]) * Decimal::from(1 + self.rng.below(5_000)),
        }
    }

    fn book(&mut self, coin: &str) -> L2Book {
        let mut bids = Vec::new();
        let mut asks = Vec::new();
        let mid = self.px();
        let szd = self.szds[self.coins.iter().position(|c| *c == coin).unwrap_or(0)];
        let style = self.rng.below(12);
        let n_bids = if style == 0 { 0 } else { 1 + self.rng.below(4) };
        let n_asks = if style == 1 { 0 } else { 1 + self.rng.below(4) };
        let mut p = mid;
        for _ in 0..n_bids {
            p = px::step_px(
                px::round_px(p, szd, px::Round::Down),
                -(1 + self.rng.below(3) as i32),
                szd,
            );
            let sz = self.sz();
            bids.push(Level { px: p, sz, n: 1 });
        }
        let mut p = if style == 2 {
            mid - px::tick_at(mid, szd) * Decimal::from(5)
        } else {
            mid
        };
        for _ in 0..n_asks {
            p = px::step_px(
                px::round_px(p.max(Decimal::ZERO), szd, px::Round::Up),
                1 + self.rng.below(3) as i32,
                szd,
            );
            let sz = self.sz();
            asks.push(Level { px: p, sz, n: 1 });
        }
        if style == 3 {
            bids.iter_mut().for_each(|l| l.px = Decimal::ZERO);
        }
        L2Book {
            coin: coin.to_string(),
            time_ms: self.now,
            bids,
            asks,
        }
    }

    fn tick_time(&mut self) {
        match self.rng.below(60) {
            0 => self.now = self.now.saturating_sub(self.rng.below(100_000)),
            1 => self.now = self.now.saturating_add(self.rng.below(10_000_000)),
            2 if self.late => self.now = u64::MAX - self.rng.below(5_000),
            3 => self.now = self.rng.below(1_000),
            _ => self.now = self.now.saturating_add(self.rng.below(300)),
        }
    }

    fn result(&mut self, cmd: &ExecCmd) -> ExecResult {
        let reject = |kind, m: &str| ExecResult::Rejected {
            kind,
            message: m.to_string(),
        };
        let oid = 1_000 + self.rng.below(1_000_000);
        match self.rng.below(14) {
            0 => reject(RejectKind::Transport, "timeout"),
            1 => reject(RejectKind::RateLimited, "429"),
            2 => reject(RejectKind::Blocked, "guard"),
            3 => reject(RejectKind::WouldCross, "post only"),
            4 => reject(RejectKind::MinNotional, "minimum value"),
            5 => reject(RejectKind::MissingOrder, "never placed"),
            6 => reject(RejectKind::NoLiquidity, "could not immediately match"),
            7 => reject(RejectKind::Other, "Invalid nonce"),
            8 => ExecResult::Filled {
                oid,
                total_sz: self.sz(),
                avg_px: self.px(),
            },
            9 => ExecResult::Batch(vec![ExecResult::Canceled]),
            10 | 11 if cmd.is_cancel() => ExecResult::Canceled,
            _ if cmd.is_cancel() => ExecResult::Canceled,
            _ => ExecResult::Resting { oid },
        }
    }

    fn check(&mut self, cmds: &[ExecCmd], ended: bool, seed: u64) {
        for cmd in cmds {
            self.log.push(format!("{} {cmd:?}", self.now));
            assert!(!ended, "seed {seed}: command after the end: {cmd:?}");
            let (px, sz, is_buy) = match cmd {
                ExecCmd::Place {
                    px,
                    sz,
                    is_buy,
                    cloid,
                    ..
                } => {
                    self.cloids.push(*cloid);
                    (*px, *sz, *is_buy)
                }
                ExecCmd::Modify {
                    px,
                    sz,
                    is_buy,
                    cloid,
                    ..
                } => {
                    self.cloids.push(*cloid);
                    (*px, *sz, *is_buy)
                }
                _ => continue,
            };
            assert!(
                sz > Decimal::ZERO && px > Decimal::ZERO,
                "seed {seed}: {cmd:?}"
            );
            assert_eq!(is_buy, self.is_buy, "seed {seed}: {cmd:?}");
            if let Some(limit) = self.limit.filter(|l| *l > Decimal::ZERO) {
                assert!(
                    if self.is_buy {
                        px <= limit
                    } else {
                        px >= limit
                    },
                    "seed {seed}: beyond the limit {limit}: {cmd:?}"
                );
            }
        }
        self.sent.extend(cmds.iter().cloned());
        if self.sent.len() > 400 {
            self.sent.drain(..200);
        }
        if self.cloids.len() > 400 {
            self.cloids.drain(..200);
        }
    }
}

fn venues(w: &mut World) -> Vec<RouterVenue> {
    let n = w.coins.len();
    let route = if n == 1 {
        crate::venue::Route::solo(w.coins[0])
    } else {
        let shares: Vec<(&str, u32)> = w
            .coins
            .iter()
            .map(|c| (*c, 1 + w.rng.below(9) as u32))
            .collect();
        route(&shares)
    };
    route
        .legs()
        .iter()
        .enumerate()
        .map(|(i, leg)| {
            let k = w.coins.iter().position(|c| *c == leg.coin()).unwrap();
            let spec = MarketSpec {
                coin: leg.coin().to_string(),
                asset_id: 7 + k as u32,
                sz_decimals: w.szds[k],
                taker_fee: 0.00045,
                maker_fee: 0.00015,
                spot: false,
            };
            RouterVenue::new(
                leg,
                70 + i as u32,
                spec,
                FeeStamp::published(FeeTier::Standard),
            )
            .unwrap()
        })
        .collect()
}

fn world(seed: u64, late: bool) -> (World, RouterConfig) {
    let mut rng = Rng(seed);
    let n = 1 + rng.below(3) as usize;
    let coins: Vec<&'static str> = COINS[..n].to_vec();
    let szds: Vec<u32> = (0..n).map(|_| rng.below(9) as u32).collect();
    let base = d(rng.pick(&[
        "0.00000001",
        "0.000123",
        "0.5",
        "9.9999",
        "141.64",
        "99999",
        "1000000000",
        "100000",
        "1",
    ]));
    let is_buy = rng.chance(0.5);
    let total = match rng.below(6) {
        0 => Decimal::ZERO,
        1 => d("1000000000000000"),
        2 => d("0.00000001"),
        _ => Decimal::from(1 + rng.below(1_000)) * px::lot(szds[0]),
    };
    let mut cfg = RouterConfig::new(is_buy, total);
    cfg.offset_ticks = rng.range(-5, 20) as i32;
    cfg.max_chase_bps = rng.pick(&[
        0.0,
        5.0,
        50.0,
        10_000.0,
        f64::NAN,
        f64::INFINITY,
        -1.0,
        1e308,
    ]);
    cfg.min_requote_ms = rng.pick(&[0, 50, 200, 10_000]);
    cfg.shield.enabled = rng.chance(0.5);
    cfg.await_order_final = rng.chance(0.5);
    cfg.reprice_mode = if rng.chance(0.5) {
        RepriceMode::Modify
    } else {
        RepriceMode::CancelReplace
    };
    cfg.max_spread_bps = rng.pick(&[
        None,
        Some(2.5),
        Some(f64::NAN),
        Some(0.0),
        Some(-1.0),
        Some(1e308),
    ]);
    cfg.catch_up_slippage_bps = rng.pick(&[10.0, 0.0, f64::NAN, 1e9, -5.0, f64::INFINITY]);
    cfg.keep_open = rng.chance(0.3);
    let limit = match rng.below(8) {
        0 => Some(Decimal::ZERO),
        1 => Some(d("-5")),
        2 => Some(d("79228162514264337593543950335")),
        3 => Some(d("0.0000000000000000000000000001")),
        4 | 5 => Some(base),
        _ => None,
    };
    cfg.price_limit = limit;
    let w = World {
        rng,
        base,
        szds,
        coins,
        now: 1_000,
        late,
        sent: Vec::new(),
        cloids: Vec::new(),
        is_buy,
        limit,
        log: Vec::new(),
    };
    (w, cfg)
}

/// One random host event.
fn event<T: RoutedTask>(w: &mut World, task: &mut T) -> Vec<ExecCmd> {
    w.tick_time();
    let now = w.now;
    let coin = w.coins[w.rng.below(w.coins.len() as u64) as usize];
    match w.rng.below(22) {
        0..=6 => {
            let book = w.book(coin);
            task.on_book(&book, now)
        }
        7..=10 => task.on_tick(now),
        11 => {
            let oracle = w
                .rng
                .pick(&[141.6, 0.0, f64::NAN, f64::INFINITY, -3.0, 1e300, 1e-300]);
            task.on_ctx(coin, oracle, now)
        }
        12 => {
            let trade = Trade {
                coin: coin.to_string(),
                px: w.px(),
                sz: w.sz(),
                side: if w.rng.chance(0.5) {
                    "B".into()
                } else {
                    "A".into()
                },
                time: w.rng.pick(&[0, now, u64::MAX]),
                tid: w.rng.below(50),
                users: None,
            };
            task.on_trade(&trade, now);
            Vec::new()
        }
        13..=16 => {
            // an answer: to a command that was sent, or to none
            let req = if w.sent.is_empty() || w.rng.chance(0.1) {
                w.rng.next()
            } else {
                w.sent[w.sent.len() - 1 - w.rng.below(w.sent.len().min(4) as u64) as usize].req_id()
            };
            let cmd = w
                .sent
                .iter()
                .rev()
                .find(|c| c.req_id() == req)
                .cloned()
                .unwrap_or(ExecCmd::Cancel {
                    req_id: req,
                    coin: coin.to_string(),
                    asset: 7,
                    oid: 1,
                });
            let result = w.result(&cmd);
            w.log.push(format!("{now} answer {req} {result:?}"));
            task.on_exec_result(req, result, Timing::default(), now)
        }
        17 | 18 => {
            let cloid = if w.cloids.is_empty() || w.rng.chance(0.2) {
                make_cloid(
                    70 + w.rng.below(4) as u32,
                    if w.rng.chance(0.5) { LEG_TAKER } else { 0 },
                    w.rng.below(20),
                )
            } else {
                w.cloids[w.cloids.len() - 1 - w.rng.below(w.cloids.len().min(4) as u64) as usize]
            };
            let fill = Fill {
                coin: coin.to_string(),
                oid: w.rng.below(50),
                cloid: if w.rng.chance(0.05) {
                    None
                } else {
                    Some(cloid)
                },
                tid: w.rng.below(200),
                px: w.px(),
                sz: w.sz(),
                is_buy: if w.rng.chance(0.9) {
                    w.is_buy
                } else {
                    !w.is_buy
                },
                fee: w.rng.pick(&[None, Some(0.01), Some(f64::NAN)]),
                builder_fee: w.rng.pick(&[None, Some(0.001), Some(f64::INFINITY)]),
                fee_base: None,
                crossed: w.rng.chance(0.3),
                time_ms: w.rng.pick(&[0, now, u64::MAX]),
            };
            w.log.push(format!("{now} fill {fill:?}"));
            task.on_fill(&fill, now)
        }
        19 => {
            let cloid = if w.cloids.is_empty() {
                make_cloid(70, 0, 1)
            } else {
                w.cloids[w.rng.below(w.cloids.len() as u64) as usize]
            };
            if w.rng.chance(0.5) {
                task.on_order_gone(cloid, now)
            } else {
                let filled = w.sz();
                task.on_order_final(&cloid, filled, now)
            }
        }
        20 => {
            let paused = w.rng.chance(0.5);
            task.set_paused(coin, paused, now)
        }
        _ => {
            if w.rng.chance(0.03) {
                task.cancel(now)
            } else {
                Vec::new()
            }
        }
    }
}

fn run(seed: u64, late: bool, twap: bool) {
    let (mut w, cfg) = world(seed, late);
    let venues = venues(&mut w);
    if twap {
        let tcfg = TwapConfig {
            leave_rest: false,
            total_sz: cfg.total_sz,
            duration_ms: w.rng.pick(&[60_000u64, 600_000, 86_400_000]),
            slice_interval_ms: w.rng.pick(&[None, Some(5_000), Some(u64::MAX)]),
            randomize: w.rng.chance(0.5),
            mode: w.rng.pick(&[
                SliceMode::Carry,
                SliceMode::CatchUp,
                SliceMode::StrictPassive,
            ]),
            seed,
            taker_fee: w.rng.pick(&[0.00045, f64::NAN, -1.0]),
            maker_fee: 0.00015,
            fee: FeeStamp::published(FeeTier::Standard),
            adaptive: None,
        };
        let ref_px = w.rng.pick(&[141.65, 1e-8, 1e9, 1e-300, 1e300]);
        let szd = w.szds[0];
        let Ok(mut task) = PassiveTwap::new(7, tcfg, cfg, venues, szd, ref_px, w.now) else {
            return;
        };
        for _ in 0..600 {
            let ended = task.is_terminal();
            let cmds = event(&mut w, &mut task);
            w.check(&cmds, ended, seed);
            if w.rng.chance(0.05) {
                let snapshot = task.snapshot();
                assert!(serde_json::to_string(&snapshot).is_ok());
                assert!(task.released() <= task.total_sz(), "seed {seed}");
                let _ = (
                    task.savings(),
                    task.take_notes(),
                    task.claimed_cloids(),
                    task.resting_cloids(),
                );
            }
        }
    } else {
        let Ok(mut task) = SmartRouter::new(7, cfg, venues, w.now) else {
            return;
        };
        for _ in 0..600 {
            let ended = task.is_terminal();
            let mut cmds = event(&mut w, &mut task);
            let now = w.now;
            match w.rng.below(40) {
                0 => {
                    let total = w.sz();
                    cmds.extend(task.set_budget(total, now).1);
                }
                1 => {
                    let cap = w.sz();
                    cmds.extend(task.catch_up(cap, now));
                }
                2 => {
                    let hold = w.rng.chance(0.5);
                    cmds.extend(task.set_hold(hold, now));
                }
                3 => task.re_anchor(),
                _ => {}
            }
            w.check(&cmds, ended, seed);
            if w.rng.chance(0.05) {
                let snapshot = task.snapshot();
                assert!(serde_json::to_string(&snapshot).is_ok());
                let _ = (
                    task.held(),
                    task.filled_bound(),
                    task.touch(),
                    task.blocked_reason(),
                    task.take_notes(),
                    task.savings_parts(),
                    task.claimed_cloids(),
                );
            }
        }
    }
}

static WHERE: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());

fn sweep(late: bool, twap: bool, seeds: u64) -> Vec<(u64, String)> {
    let hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(|info| {
        if let Some(l) = info.location() {
            *WHERE.lock().unwrap() = format!("{}:{}", l.file(), l.line());
        }
    }));
    let mut found = Vec::new();
    for seed in 0..seeds {
        let outcome = std::panic::catch_unwind(|| {
            run(
                seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ 0xC0FFEE,
                late,
                twap,
            )
        });
        if let Err(payload) = outcome {
            let text = payload
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| payload.downcast_ref::<&str>().map(|s| s.to_string()))
                .unwrap_or_default();
            let at = WHERE.lock().unwrap().clone();
            found.push((seed, format!("{at} {text}")));
        }
    }
    std::panic::set_hook(hook);
    found
}

fn report(title: &str, found: &[(u64, String)]) {
    let mut kinds: std::collections::BTreeMap<String, (u64, usize)> =
        std::collections::BTreeMap::new();
    for (seed, text) in found {
        let key: String = text.chars().take(160).collect();
        let entry = kinds.entry(key).or_insert((*seed, 0));
        entry.1 += 1;
    }
    println!("=== {title}: {} panics / violations", found.len());
    for (text, (seed, count)) in kinds.iter().take(25) {
        println!("  x{count} (first seed {seed}): {text}");
    }
}

fn seeds() -> u64 {
    std::env::var("CHAOS_SEEDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(2_000)
}

#[test]
fn chaos_router() {
    let found = sweep(false, false, seeds());
    report("router, sane clock", &found);
    assert!(found.is_empty());
}

#[test]
fn chaos_twap() {
    let found = sweep(false, true, seeds());
    report("twap, sane clock", &found);
    assert!(found.is_empty());
}

#[test]
fn chaos_router_end_of_time() {
    let found = sweep(true, false, seeds());
    report("router, clock near u64::MAX", &found);
    assert!(found.is_empty());
}

#[test]
fn chaos_twap_end_of_time() {
    let found = sweep(true, true, seeds());
    report("twap, clock near u64::MAX", &found);
    assert!(found.is_empty());
}

#[test]
fn chaos_one() {
    let Some(seed) = std::env::var("CHAOS_SEED")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
    else {
        return;
    };
    let late = std::env::var("CHAOS_LATE").is_ok();
    let twap = std::env::var("CHAOS_TWAP").is_ok();
    run(
        seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ 0xC0FFEE,
        late,
        twap,
    );
}
