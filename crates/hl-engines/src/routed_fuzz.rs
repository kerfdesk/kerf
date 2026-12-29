// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Randomized invariant harness for the Smart Router and the Passive TWAP, on the desk of
//! simulated markets: random books that drift apart, partial fills, lost answers, rate limits,
//! local refusals, hard refusals, orders canceled from outside, markets paused and resumed by
//! the host, user cancels.
//!
//! Three timings, as in `fuzz_tests`:
//! * atomic: commands apply at once and fills arrive at once. Any fill beyond the size, or more
//!   resting than the budget allows, is the engine's fault.
//! * live: commands, answers, fills and final statuses each take their own time; the engines
//!   wait for final statuses and re-price with cancel + replace, which is how the host runs them
//!   live. Nothing may exceed the size here either.
//! * loose: the same delays without final statuses and with `batchModify` (not a setting the
//!   host uses for these engines). A late fill can outrun the fixed settle pause, so over-fills
//!   are reported as `info:` only.
//!
//! After every step: no command breaks a rule (post-only except the catch-up IOCs, the right
//! side, lots, the price limit, nothing on a paused market, nothing after the end), fills plus
//! resting orders stay within the budget, the engine never counts more than the exchange filled.
//! Every episode ends on a healthy network and must finish with nothing left on the books.
//!
//! `FUZZ_SCALE=25` (with `--release`) runs about two million steps.

use crate::fuzz_tests::{
    first_episode, on_lot, scale, trace_seed, Faults, MarketDef, Rng, Violations, NO_FAULTS,
};
use crate::maker_chase::{ChaseOutcome, RepriceMode};
use crate::passive_twap::{PassiveTwap, SliceMode, TwapConfig};
use crate::sim_desk::{route, Desk, IO, KM, XYZ};
use crate::smart_router::{RouterConfig, RouterVenue, SmartRouter, LEG_TAKER};
use crate::venue::Route;
use crate::{parse_cloid, size_for_usd, ExecCmd, RoutedTask, Tif, MIN_ORDER_NOTIONAL};
use hl_core::builder::{FeeStamp, FeeTier};
use hl_core::px::{self, to_f64, Round};
use rust_decimal::Decimal;
use std::collections::HashSet;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Net {
    Atomic,
    Live,
    Loose,
}

const FAULTS: Faults = Faults {
    transport: 0.02,
    rate: 0.03,
    blocked: 0.01,
    other_cancel: 0.0,
    hard_reject: 0.0005,
    dup_result: 0.0,
    ext_cancel: 0.0,
};

struct Episode {
    desk: Desk,
    is_buy: bool,
    total: Decimal,
    limit: Option<Decimal>,
    /// an over-fill is a failure (see the module notes)
    exact: bool,
    paused: HashSet<&'static str>,
    checked: usize,
    /// chance per step that the user cancels
    p_cancel: f64,
    canceled: bool,
    v: Violations,
    tag: String,
    /// this is the episode named by `FUZZ_REPLAY`: print what happens
    trace: bool,
}

impl Episode {
    fn new(seed: u64, net: Net, title: &str) -> (Self, Vec<MarketDef>, RouterConfig) {
        let mut rng = Rng(seed);
        let defs: Vec<MarketDef> = match rng.below(4) {
            0 => vec![XYZ],
            1 => vec![XYZ, IO],
            2 => vec![IO, KM],
            _ => vec![XYZ, IO, KM],
        };
        let mut desk = Desk::new(rng.next(), &defs);
        desk.racy = net != Net::Atomic;
        desk.finals = net != Net::Loose;
        desk.faults = FAULTS;
        let is_buy = rng.chance(0.5);
        let usd = rng.pick(&[25.0, 60.0, 150.0, 400.0, 1_500.0, 6_000.0]);
        let mid = to_f64(desk.markets[0].bid);
        let total = size_for_usd(usd, mid, defs[0].szd);
        let mut cfg = RouterConfig::new(is_buy, total);
        cfg.offset_ticks = rng.range(-2, 3) as i32;
        cfg.max_chase_bps = rng.pick(&[5.0, 50.0, 500.0, 10_000.0]);
        cfg.min_requote_ms = rng.pick(&[0, 50, 200]);
        cfg.shield.enabled = rng.chance(0.5);
        cfg.await_order_final = desk.finals;
        cfg.reprice_mode = if net == Net::Loose || (net == Net::Atomic && rng.chance(0.5)) {
            RepriceMode::Modify
        } else {
            RepriceMode::CancelReplace
        };
        cfg.seed = rng.next();
        cfg.max_spread_bps = rng.chance(0.2).then_some(2.5);
        // a price limit a few ticks to either side of the start, in a third of the episodes
        let limit = rng.chance(0.33).then(|| {
            let ticks = rng.range(-6, 12) as i32;
            px::step_px(
                desk.markets[0].bid,
                if is_buy { ticks } else { -ticks },
                defs[0].szd,
            )
        });
        cfg.price_limit = limit;
        let tag = format!(
            "[{title} {net:?} seed {seed:#x}] {} {} on {:?} limit {limit:?} {:?}",
            if is_buy { "BUY" } else { "SELL" },
            total,
            defs.iter().map(|d| d.coin).collect::<Vec<_>>(),
            cfg.reprice_mode
        );
        let episode = Episode {
            desk,
            is_buy,
            total,
            limit,
            exact: net != Net::Loose,
            paused: HashSet::new(),
            checked: 0,
            p_cancel: 0.0006,
            canceled: false,
            v: Violations::default(),
            tag,
            trace: trace_seed() == Some(seed),
        };
        (episode, defs, cfg)
    }

    fn venues(&self, defs: &[MarketDef], rng: &mut Rng) -> Vec<RouterVenue> {
        let route = if defs.len() == 1 {
            Route::solo(defs[0].coin)
        } else {
            let shares: Vec<(&str, u32)> = defs
                .iter()
                .map(|d| (d.coin, 1 + rng.below(6) as u32))
                .collect();
            route(&shares)
        };
        route
            .legs()
            .iter()
            .enumerate()
            .map(|(i, leg)| {
                let spec = self
                    .desk
                    .markets
                    .iter()
                    .find(|m| m.def.coin == leg.coin())
                    .unwrap()
                    .spec
                    .clone();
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

    fn fail(&mut self, kind: &'static str, text: String) {
        if self.trace {
            println!("{:>7} VIOLATION [{kind}] {text}", self.desk.now);
        }
        self.v
            .add(kind, format!("{} at {}: {text}", self.tag, self.desk.now));
    }

    /// Checks the commands sent since the last call.
    fn check_commands(&mut self, ended_before: bool) {
        let new: Vec<ExecCmd> = self.desk.sent[self.checked..].to_vec();
        self.checked = self.desk.sent.len();
        if self.trace {
            for cmd in &new {
                println!("{:>7} {cmd:?}", self.desk.now);
            }
        }
        for cmd in new {
            if ended_before {
                self.fail("command after the end", format!("{cmd:?}"));
            }
            let (px, sz, is_buy, post_only, reduce_only, taker) = match &cmd {
                ExecCmd::Place {
                    px,
                    sz,
                    is_buy,
                    tif,
                    reduce_only,
                    cloid,
                    ..
                } => (
                    *px,
                    *sz,
                    *is_buy,
                    *tif == Tif::Alo,
                    *reduce_only,
                    parse_cloid(cloid).is_some_and(|c| c.1 == LEG_TAKER),
                ),
                ExecCmd::Modify {
                    px,
                    sz,
                    is_buy,
                    reduce_only,
                    ..
                } => (*px, *sz, *is_buy, true, *reduce_only, false),
                ExecCmd::Cancel { .. } | ExecCmd::CancelByCloid { .. } => continue,
                other => {
                    self.fail("unexpected command", format!("{other:?}"));
                    continue;
                }
            };
            let coin = cmd.coin().to_string();
            let Some(szd) = self
                .desk
                .markets
                .iter()
                .find(|m| m.def.coin == coin)
                .map(|m| m.def.szd)
            else {
                self.fail("order on a foreign market", format!("{cmd:?}"));
                continue;
            };
            if post_only == taker {
                self.fail(
                    "wrong time in force",
                    format!("post-only {post_only}, catch-up id {taker}: {cmd:?}"),
                );
            }
            if is_buy != self.is_buy || reduce_only {
                self.fail("wrong side or reduce-only", format!("{cmd:?}"));
            }
            if sz <= Decimal::ZERO || !on_lot(sz, szd) || !px::is_valid_px(px, szd) {
                self.fail("size or price off the grid", format!("{cmd:?}"));
            }
            if matches!(cmd, ExecCmd::Place { .. })
                && to_f64(px) * to_f64(sz) < MIN_ORDER_NOTIONAL * 0.999
                && !taker
            {
                self.fail("order below $10", format!("{cmd:?}"));
            }
            if let Some(limit) = self.limit {
                let bound = px::round_px(
                    limit,
                    szd,
                    if self.is_buy { Round::Down } else { Round::Up },
                );
                if (self.is_buy && px > bound) || (!self.is_buy && px < bound) {
                    self.fail(
                        "order beyond the price limit",
                        format!("limit {limit}: {cmd:?}"),
                    );
                }
            }
            if self.paused.contains(coin.as_str()) {
                self.fail("order on a paused market", format!("{cmd:?}"));
            }
            if self.canceled {
                self.fail("order after the user's cancel", format!("{cmd:?}"));
            }
        }
    }

    /// Fills and resting orders against what the engine may have out (`budget`) and the size.
    fn check_state(&mut self, budget: Decimal, counted: Decimal) {
        let filled = self.desk.filled_total();
        let exposure = filled + self.desk.resting_total();
        if filled > self.total {
            let kind = if self.exact {
                "filled more than the size"
            } else {
                "info: over-fill without final statuses"
            };
            self.fail(kind, format!("{filled} of {}", self.total));
        }
        if exposure > budget.max(filled) {
            let kind = if self.exact {
                "fills + resting orders exceed the budget"
            } else {
                "info: resting beyond the budget without final statuses"
            };
            self.fail(
                kind,
                format!("{exposure} against {budget} ({filled} filled)"),
            );
        }
        if counted > filled {
            self.fail(
                "engine counts more than was filled",
                format!("{counted} vs {filled}"),
            );
        }
        if std::mem::take(&mut self.desk.runaway) {
            self.fail(
                "command loop within one tick",
                format!("last: {:?}", self.desk.sent.last()),
            );
        }
        for i in 0..self.desk.markets.len() {
            let coin = self.desk.markets[i].def.coin;
            if self.desk.markets[i].orders.len() > 1 && self.exact {
                self.fail(
                    "two orders on one market",
                    format!(
                        "{coin}: {:?}",
                        self.desk.markets[i]
                            .orders
                            .values()
                            .map(|o| (o.px, o.remaining()))
                            .collect::<Vec<_>>()
                    ),
                );
            }
        }
    }

    /// One step of market life before the engine's tick: moves, books, fills, host actions.
    fn churn<T: RoutedTask>(&mut self, task: &mut T, calm: bool, ended: bool) {
        self.desk.now += 50;
        for i in 0..self.desk.markets.len() {
            if !calm && self.desk.rng.chance(0.35) {
                let mut rng = Rng(self.desk.rng.next());
                self.desk.markets[i].move_market(&mut rng, 40.0);
            }
        }
        // a book now and then does not arrive
        if calm || self.desk.rng.chance(0.9) {
            self.desk.books(task);
        }
        if calm {
            // someone trades down (or up) to wherever the order rests
            for i in 0..self.desk.markets.len() {
                if self.desk.rng.chance(0.3) {
                    let coin = self.desk.markets[i].def.coin;
                    let lots = Decimal::from(1 + self.desk.rng.below(400));
                    self.desk
                        .hit_quietly(task, coin, lots * px::lot(self.desk.markets[i].def.szd));
                }
            }
            return;
        }
        self.desk.market_fills(task, 0.06);
        if self.desk.rng.chance(0.004) {
            let coin = self.desk.markets
                [self.desk.rng.below(self.desk.markets.len() as u64) as usize]
                .def
                .coin;
            let pause = !self.paused.contains(coin);
            // what was sent so far was sent before the pause
            self.check_commands(ended);
            let commands = task.set_paused(coin, pause, self.desk.now);
            if pause {
                self.paused.insert(coin);
            } else {
                self.paused.remove(coin);
            }
            self.desk.handle(task, commands);
        }
        if self.desk.rng.chance(0.002) {
            // an order canceled from outside (another app, the exchange): the host's re-sync says so
            let i = self.desk.rng.below(self.desk.markets.len() as u64) as usize;
            let oid = self.desk.markets[i].orders.keys().next().copied();
            if let Some(order) = oid.and_then(|oid| self.desk.markets[i].take_order(oid)) {
                let commands = task.on_order_gone(order.cloid, self.desk.now);
                self.desk.handle(task, commands);
            }
        }
        if !self.canceled && self.desk.rng.chance(self.p_cancel) {
            self.check_commands(ended);
            let commands = task.cancel(self.desk.now);
            self.canceled = true;
            self.desk.handle(task, commands);
        }
    }

    /// Healthy network from here on: no faults, every market resumed and back within the limit.
    fn heal<T: RoutedTask>(&mut self, task: &mut T) {
        self.desk.faults = NO_FAULTS;
        self.check_commands(task.is_terminal());
        for coin in std::mem::take(&mut self.paused) {
            let commands = task.set_paused(coin, false, self.desk.now);
            self.desk.handle(task, commands);
        }
        for i in 0..self.desk.markets.len() {
            let szd = self.desk.markets[i].def.szd;
            let mut bid = self.desk.markets[i].anchor;
            if let Some(limit) = self.limit {
                bid = if self.is_buy {
                    bid.min(px::step_px(limit, -6, szd))
                } else {
                    bid.max(px::step_px(limit, 6, szd))
                };
            }
            self.desk.markets[i].bid = bid;
            self.desk.markets[i].spread = 2;
            let mut rng = Rng(self.desk.rng.next());
            self.desk.markets[i].regen_depth(&mut rng);
        }
    }
}

fn run_router(net: Net, episodes: u64, steps: u64, seed0: u64) -> (Violations, u64, String) {
    let title = "Smart Router";
    let mut all = Violations::default();
    let (mut total_steps, mut done, mut failed, mut canceled) = (0u64, 0u64, 0u64, 0u64);
    for e in first_episode()..first_episode() + episodes {
        let seed = seed0.wrapping_add(e.wrapping_mul(0x9E37_79B9));
        let (mut ep, defs, cfg) = Episode::new(seed, net, title);
        let mut rng = Rng(seed ^ 0x51ED);
        let venues = ep.venues(&defs, &mut rng);
        let mut router = SmartRouter::new(7, cfg, venues, ep.desk.now).unwrap();
        for _ in 0..steps {
            if router.is_terminal() && ep.desk.idle() {
                break;
            }
            let ended = router.is_terminal();
            ep.churn(&mut router, false, ended);
            ep.desk.tick(&mut router);
            ep.check_commands(ended);
            ep.check_state(ep.total, router.filled());
            total_steps += 1;
        }
        ep.heal(&mut router);
        for _ in 0..3_000 {
            if router.is_terminal() && ep.desk.idle() {
                break;
            }
            let ended = router.is_terminal();
            ep.churn(&mut router, true, ended);
            ep.desk.tick(&mut router);
            ep.check_commands(ended);
            ep.check_state(ep.total, router.filled());
            total_steps += 1;
        }
        let snapshot = router.snapshot();
        if ep.trace {
            print_events(&ep, &snapshot);
        }
        match router.outcome() {
            None => ep.fail(
                "not finished on a healthy network",
                format!(
                    "phase {}, legs {:?}",
                    snapshot.phase,
                    snapshot
                        .legs
                        .iter()
                        .map(|l| (l.state, l.chase.phase))
                        .collect::<Vec<_>>()
                ),
            ),
            Some(ChaseOutcome::Done) => {
                done += 1;
                let left =
                    to_f64(ep.total - ep.desk.filled_total()) * to_f64(ep.desk.markets[0].bid);
                if left >= MIN_ORDER_NOTIONAL * 1.2 {
                    ep.fail(
                        "done with a tradable remainder",
                        format!("${left:.2} left: {}", snapshot.reason),
                    );
                }
            }
            Some(ChaseOutcome::Failed) => failed += 1,
            Some(ChaseOutcome::Canceled) => canceled += 1,
        }
        if router.is_terminal() {
            if !ep.desk.resting_total().is_zero() {
                ep.fail(
                    "orders left on the books after the end",
                    format!("{}", ep.desk.resting_total()),
                );
            }
            if router.filled() != ep.desk.filled_total() && ep.exact {
                ep.fail(
                    "fills not all counted at the end",
                    format!("{} vs {}", router.filled(), ep.desk.filled_total()),
                );
            }
        }
        if !(0.0..=1.0).contains(&snapshot.progress)
            || snapshot.events.len() > 80
            || serde_json::to_string(&snapshot).is_err()
        {
            ep.fail(
                "snapshot out of bounds",
                format!(
                    "progress {}, {} events",
                    snapshot.progress,
                    snapshot.events.len()
                ),
            );
        }
        all.merge(ep.v);
    }
    let rep = all.report(
        &format!("{title} / {net:?}"),
        total_steps,
        episodes,
        &format!("- done {done}, failed {failed}, canceled {canceled}"),
    );
    (all, total_steps, rep)
}

fn run_twap(net: Net, episodes: u64, seed0: u64) -> (Violations, u64, String) {
    let title = "Passive TWAP";
    let mut all = Violations::default();
    let (mut total_steps, mut done, mut other) = (0u64, 0u64, 0u64);
    for e in first_episode()..first_episode() + episodes {
        let seed = seed0.wrapping_add(e.wrapping_mul(0x9E37_79B9));
        let (mut ep, defs, quoting) = Episode::new(seed, net, title);
        ep.p_cancel = 0.0001;
        let mut rng = Rng(seed ^ 0x7A9);
        let venues = ep.venues(&defs, &mut rng);
        let duration_ms = rng.pick(&[60_000u64, 90_000, 120_000]);
        let cfg = TwapConfig {
            leave_rest: false,
            total_sz: ep.total,
            duration_ms,
            slice_interval_ms: rng
                .chance(0.7)
                .then(|| rng.pick(&[5_000u64, 10_000, 20_000])),
            randomize: rng.chance(0.7),
            mode: rng.pick(&[
                SliceMode::Carry,
                SliceMode::CatchUp,
                SliceMode::StrictPassive,
            ]),
            seed: rng.next(),
            taker_fee: 0.00045,
            maker_fee: 0.00015,
            fee: FeeStamp::published(FeeTier::Standard),
            adaptive: rng.chance(0.5).then(|| crate::passive_twap::AdaptiveSlice {
                depth_share: rng.pick(&[0.05, 0.25, 0.6]),
                depth_bps: rng.pick(&[2.0, 10.0, 50.0]),
                max_slice_usd: rng.chance(0.3).then_some(25.0),
                ..crate::passive_twap::AdaptiveSlice::default()
            }),
        };
        let first = venues[0].coin().to_string();
        let ref_px = to_f64(
            ep.desk
                .markets
                .iter()
                .find(|m| m.def.coin == first)
                .unwrap()
                .bid,
        );
        let szd = defs.iter().find(|d| d.coin == first).unwrap().szd;
        // the size is on the first venue's lot grid
        ep.total = px::round_sz(ep.total, szd);
        let cfg = TwapConfig {
            leave_rest: false,
            total_sz: ep.total,
            ..cfg
        };
        let Ok(mut twap) = PassiveTwap::new(7, cfg, quoting, venues, szd, ref_px, ep.desk.now)
        else {
            continue; // below $10 after the rounding
        };
        let chaos_steps = duration_ms / 50 * 3 / 4;
        for step in 0..(duration_ms / 50 + 6_000) {
            if twap.is_terminal() && ep.desk.idle() {
                break;
            }
            if step == chaos_steps {
                ep.heal(&mut twap);
            }
            let ended = twap.is_terminal();
            ep.churn(&mut twap, step >= chaos_steps, ended);
            ep.desk.tick(&mut twap);
            ep.check_commands(ended);
            if twap.released() > ep.total {
                ep.fail(
                    "released more than the size",
                    format!("{} of {}", twap.released(), ep.total),
                );
            }
            ep.check_state(twap.released(), twap.filled());
            total_steps += 1;
        }
        let snapshot = twap.snapshot();
        if ep.trace {
            println!(
                "TWAP phase {} ({:?}) released {} filled {}",
                snapshot.phase, snapshot.pause_reason, snapshot.released_sz, snapshot.filled_sz
            );
            for event in snapshot.events.iter().rev() {
                println!("  twap {:>7} {} {}", event.t_ms, event.kind, event.text);
            }
            print_events(&ep, &snapshot.router);
        }
        match twap.outcome() {
            None => ep.fail(
                "not finished after its time on a healthy network",
                format!(
                    "phase {} ({:?}), elapsed {} of {}",
                    snapshot.phase,
                    snapshot.pause_reason,
                    snapshot.elapsed_ms,
                    snapshot.duration_ms
                ),
            ),
            Some(ChaseOutcome::Done) => done += 1,
            Some(_) => other += 1,
        }
        if twap.is_terminal() {
            if !ep.desk.resting_total().is_zero() {
                ep.fail(
                    "orders left on the books after the end",
                    format!("{}", ep.desk.resting_total()),
                );
            }
            if twap.filled() != ep.desk.filled_total() && ep.exact {
                ep.fail(
                    "fills not all counted at the end",
                    format!("{} vs {}", twap.filled(), ep.desk.filled_total()),
                );
            }
        }
        let savings = twap.savings();
        let finite = [
            savings.saved_usd,
            savings.saved_bps,
            savings.benchmark_usd,
            savings.filled_usd,
            snapshot.progress,
        ]
        .iter()
        .all(|v| v.is_finite());
        if !finite
            || snapshot.events.len() > 80
            || snapshot.router.events.len() > 80
            || serde_json::to_string(&snapshot).is_err()
        {
            ep.fail("snapshot out of bounds", format!("{savings:?}"));
        }
        all.merge(ep.v);
    }
    let rep = all.report(
        &format!("{title} / {net:?}"),
        total_steps,
        episodes,
        &format!("- done {done}, ended otherwise {other}"),
    );
    (all, total_steps, rep)
}

fn print_events(ep: &Episode, router: &crate::smart_router::RouterSnapshot) {
    println!(
        "{}
ROUTER phase {} reason {:?} total {} filled {} (exchange: {} filled, {} resting)",
        ep.tag,
        router.phase,
        router.reason,
        router.total_sz,
        router.filled_sz,
        ep.desk.filled_total(),
        ep.desk.resting_total()
    );
    for event in router.events.iter().rev() {
        println!("  router {:>7} {} {}", event.t_ms, event.kind, event.text);
    }
    for leg in &router.legs {
        println!(
            "  {} share {} filled {} state {} chase {} resting {:?} x {:?}",
            leg.coin,
            leg.share_sz,
            leg.filled_sz,
            leg.state,
            leg.chase.phase,
            leg.chase.resting_px,
            leg.chase.resting_sz
        );
        for event in leg.chase.events.iter().take(40).rev() {
            println!("    {:>7} {} {}", event.t_ms, event.kind, event.text);
        }
    }
}

/// `FUZZ_REPLAY=<hex seed> ROUTED=router|twap ROUTED_NET=atomic|live|loose`: one episode with
/// every command, every violation and the engines' logs printed.
#[test]
fn fuzz_replay_routed() {
    let Some(seed) = trace_seed() else { return };
    let net = match std::env::var("ROUTED_NET").as_deref() {
        Ok("atomic") => Net::Atomic,
        Ok("loose") => Net::Loose,
        _ => Net::Live,
    };
    let (_, steps, rep) = if std::env::var("ROUTED").as_deref() == Ok("twap") {
        run_twap(net, 1, seed)
    } else {
        run_router(net, 1, 500, seed)
    };
    println!(
        "{rep}
{steps} steps"
    );
}

fn assert_clean(v: &Violations, rep: &str) {
    assert!(v.by_kind.keys().all(|k| k.starts_with("info:")), "{rep}");
}

#[test]
fn fuzz_router_atomic() {
    let (v, steps, rep) = run_router(Net::Atomic, 40 * scale(), 500, 0xA70);
    println!("{rep}");
    assert!(steps >= 1_500 * scale(), "{steps}");
    assert_clean(&v, &rep);
}

#[test]
fn fuzz_router_live() {
    let (v, steps, rep) = run_router(Net::Live, 40 * scale(), 500, 0x11FE);
    println!("{rep}");
    assert!(steps >= 1_500 * scale(), "{steps}");
    assert_clean(&v, &rep);
}

#[test]
fn fuzz_router_without_final_statuses() {
    let (v, steps, rep) = run_router(Net::Loose, 30 * scale(), 500, 0x100E);
    println!("{rep}");
    assert!(steps >= 1_000 * scale(), "{steps}");
    assert_clean(&v, &rep);
}

#[test]
fn fuzz_twap_atomic() {
    let (v, steps, rep) = run_twap(Net::Atomic, 10 * scale(), 0x7A70);
    println!("{rep}");
    assert!(steps >= 6_000 * scale(), "{steps}");
    assert_clean(&v, &rep);
}

#[test]
fn fuzz_twap_live() {
    let (v, steps, rep) = run_twap(Net::Live, 10 * scale(), 0x71FE);
    println!("{rep}");
    assert!(steps >= 6_000 * scale(), "{steps}");
    assert_clean(&v, &rep);
}

#[test]
fn fuzz_twap_without_final_statuses() {
    let (v, steps, rep) = run_twap(Net::Loose, 6 * scale(), 0x700E);
    println!("{rep}");
    assert!(steps >= 3_000 * scale(), "{steps}");
    assert_clean(&v, &rep);
}
