// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A market with informed flow, to measure what the Toxicity Guard is worth: the same Smart Maker
//! buy, worked over and over, with the guard off (a plain chaser at the best bid) and on, its
//! fills marked out at +5 s and +30 s.
//!
//! The market: a book of ten levels a side around a mid near 100.00 (tick 0.01), refilling toward
//! its usual depth; uninformed market orders of both sides at random; and now and then an
//! informed episode: for three seconds sellers (or buyers) hit the book hard while the makers on
//! the side about to be run over pull their quotes, then the price walks 8-15 ticks that way. A
//! resting order is filled when the market orders at its price have gone through the size queued
//! ahead of it.

use crate::maker_chase::{ChaseConfig, MakerChase, ToxicityConfig};
use crate::microstructure::Microstructure;
use crate::{ExecCmd, ExecResult, Fill, MarketSpec, Timing};
use hl_core::book::{L2Book, Level};
use hl_core::px;
use hl_core::ws::Trade;
use rust_decimal::Decimal;

const TICK: f64 = 0.01;
const LEVELS: usize = 10;
const BASE_DEPTH: f64 = 40.0;
const STEP_MS: u64 = 100;
/// The size of the buy worked, more than a run fills.
const TOTAL: f64 = 100_000.0;

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn unit(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }
    fn range(&mut self, lo: f64, hi: f64) -> f64 {
        lo + (hi - lo) * self.unit()
    }
}

struct Ours {
    oid: u64,
    cloid: crate::Cloid,
    px: f64,
    left: f64,
    /// size queued ahead of it at its price
    ahead: f64,
}

/// One informed episode: `dir` -1 down / +1 up, its start, move and end in ms of the run.
struct Episode {
    dir: f64,
    starts: u64,
    moves: u64,
    ends: u64,
    ticks: i32,
    moved: i32,
}

pub(crate) struct Outcome {
    pub fills: usize,
    pub filled: f64,
    pub markout_5s_bps: f64,
    pub markout_30s_bps: f64,
    pub retreats: u32,
    pub readings: [u32; 4],
    pub by_state: [(f64, f64); 3],
    pub seconds: [(f64, f64); 8],
}

struct Market {
    rng: Rng,
    now: u64,
    best_bid: f64,
    bids: [f64; LEVELS],
    asks: [f64; LEVELS],
    episode: Option<Episode>,
    next_episode: u64,
    tid: u64,
    mids: Vec<(u64, f64)>,
}

impl Market {
    fn new(seed: u64) -> Self {
        Market {
            rng: Rng(seed | 1),
            now: 1_000,
            best_bid: 99.99,
            bids: [BASE_DEPTH; LEVELS],
            asks: [BASE_DEPTH; LEVELS],
            episode: None,
            next_episode: 20_000,
            tid: 0,
            mids: Vec::new(),
        }
    }

    fn best_ask(&self) -> f64 {
        self.best_bid + 2.0 * TICK
    }

    fn mid(&self) -> f64 {
        self.best_bid + TICK
    }

    fn book(&self, ours: Option<&Ours>) -> L2Book {
        let level = |px: f64, sz: f64| Level {
            px: px::round_px(
                px::from_f64(px),
                hl_core::px::Grid::perp(2),
                hl_core::px::Round::Nearest,
            ),
            sz: px::from_f64((sz * 100.0).round() / 100.0),
            n: 1,
        };
        let mut bids: Vec<Level> = (0..LEVELS)
            .map(|i| {
                let px = self.best_bid - i as f64 * TICK;
                // the book shows our order inside its level
                let own = ours
                    .filter(|o| (o.px - px).abs() < TICK / 2.0)
                    .map_or(0.0, |o| o.left);
                level(px, self.bids[i] + own)
            })
            .collect();
        // an order of ours above the best bid makes a level of its own
        if let Some(o) = ours.filter(|o| o.px > self.best_bid + TICK / 2.0) {
            bids.insert(0, level(o.px, o.left));
        }
        let asks = (0..LEVELS)
            .map(|i| level(self.best_ask() + i as f64 * TICK, self.asks[i]))
            .collect();
        L2Book {
            coin: "SIM".into(),
            time_ms: self.now,
            bids,
            asks,
        }
    }

    /// The book drifts back to its usual depth, and the informed episode does its work.
    fn evolve(&mut self) {
        for side in [&mut self.bids, &mut self.asks] {
            for depth in side.iter_mut() {
                *depth += (BASE_DEPTH - *depth) * 0.08;
            }
        }
        if self.episode.is_none() && self.now >= self.next_episode {
            let dir = if self.rng.unit() < 0.5 { -1.0 } else { 1.0 };
            let ticks = 8 + (self.rng.next() % 8) as i32;
            self.episode = Some(Episode {
                dir,
                starts: self.now,
                moves: self.now + 3_000,
                ends: self.now + 3_000 + ticks as u64 * 200,
                ticks,
                moved: 0,
            });
        }
        let mut over = false;
        if let Some(ep) = &mut self.episode {
            // the makers on the side about to be run over pull their quotes, the others lean in
            let (thin, thick) = if ep.dir < 0.0 {
                (&mut self.bids, &mut self.asks)
            } else {
                (&mut self.asks, &mut self.bids)
            };
            for (i, depth) in thin.iter_mut().enumerate().take(4) {
                *depth *= 0.9 + 0.02 * i as f64;
            }
            for depth in thick.iter_mut().take(4) {
                *depth = (*depth * 1.15).min(4.0 * BASE_DEPTH);
            }
            over = self.now >= ep.ends && self.now > ep.starts;
        }
        if over {
            self.episode = None;
            self.next_episode = self.now + 15_000 + (self.rng.next() % 25_000);
        }
    }

    /// Market orders of this step: `(buy, size)`. The walk of an episode is market orders too,
    /// each sweeping the best level (and whatever of ours rests there), so the price never moves
    /// past a resting order without trading through it.
    fn orders(&mut self, ours: Option<&Ours>) -> Vec<(bool, f64)> {
        let mut out = Vec::new();
        if self.rng.unit() < 0.35 {
            out.push((self.rng.unit() < 0.5, self.rng.range(1.0, 15.0)));
        }
        let informed = self.rng.unit() < 0.8;
        let size = self.rng.range(3.0, 10.0);
        if let Some(ep) = &mut self.episode {
            if self.now < ep.moves && informed {
                out.push((ep.dir > 0.0, size));
            }
            let due = (self.now.saturating_sub(ep.moves) / 200) as i32;
            if self.now >= ep.moves && ep.moved < ep.ticks && ep.moved <= due {
                ep.moved += 1;
                let sweep = if ep.dir < 0.0 {
                    let mine = ours
                        .filter(|o| o.px > self.best_bid - TICK / 2.0)
                        .map_or(0.0, |o| o.left);
                    self.bids[0] + mine + 0.01
                } else {
                    self.asks[0] + 0.01
                };
                out.push((ep.dir > 0.0, sweep));
            }
        }
        out
    }

    /// A market order against the book (and our resting buy, in its queue). Returns its prints
    /// and our fill.
    fn take(
        &mut self,
        buy: bool,
        mut size: f64,
        ours: &mut Option<Ours>,
    ) -> (Vec<Trade>, f64, f64) {
        let mut prints = Vec::new();
        let (mut our_sz, mut our_px) = (0.0, 0.0);
        let mut guard = 0;
        while size > 1e-9 && guard < 50 {
            guard += 1;
            if buy {
                let take = size.min(self.asks[0]);
                size -= take;
                self.asks[0] -= take;
                prints.push(self.print(true, self.best_ask(), take));
                if self.asks[0] <= 1e-9 {
                    // the ask moved up a tick: the book shifts with it
                    self.best_bid += TICK;
                    self.bids.rotate_right(1);
                    self.bids[0] = BASE_DEPTH;
                    self.asks.rotate_left(1);
                    self.asks[LEVELS - 1] = BASE_DEPTH;
                }
                continue;
            }
            // a sell: our order stands in the queue of its level
            if let Some(o) = ours.as_mut().filter(|o| o.left > 1e-9) {
                if o.px > self.best_bid + TICK / 2.0 {
                    let take = lot(size.min(o.left));
                    if take <= 0.0 {
                        // less than a lot left of the market order: nothing more trades
                        break;
                    }
                    o.left -= take;
                    size -= take;
                    our_sz += take;
                    our_px = o.px;
                    prints.push(self.print(false, o.px, take));
                    continue;
                }
                if (o.px - self.best_bid).abs() < TICK / 2.0 {
                    let ahead = size.min(o.ahead);
                    o.ahead -= ahead;
                    self.bids[0] = (self.bids[0] - ahead).max(0.0);
                    size -= ahead;
                    if ahead > 0.0 {
                        prints.push(self.print(false, o.px, ahead));
                    }
                    if size > 1e-9 && o.ahead <= 1e-9 {
                        let take = lot(size.min(o.left));
                        if take > 0.0 {
                            o.left -= take;
                            size -= take;
                            our_sz += take;
                            our_px = o.px;
                            prints.push(self.print(false, o.px, take));
                        }
                    }
                    if size <= 1e-9 {
                        break;
                    }
                }
            }
            let take = size.min(self.bids[0]);
            size -= take;
            self.bids[0] -= take;
            if take > 0.0 {
                prints.push(self.print(false, self.best_bid, take));
            }
            if self.bids[0] <= 1e-9 {
                self.best_bid -= TICK;
                self.bids.rotate_left(1);
                self.bids[LEVELS - 1] = BASE_DEPTH;
                self.asks.rotate_right(1);
                self.asks[0] = BASE_DEPTH;
                if let Some(o) = ours.as_mut() {
                    if (o.px - self.best_bid).abs() < TICK / 2.0 {
                        // the level we wait at became the touch: what rests there is ahead of us
                        o.ahead = o.ahead.min(self.bids[0]);
                    }
                }
            }
        }
        if ours.as_ref().is_some_and(|o| o.left <= 1e-9) {
            *ours = None;
        }
        (prints, our_sz, our_px)
    }

    fn print(&mut self, buy: bool, px: f64, sz: f64) -> Trade {
        self.tid += 1;
        Trade {
            coin: "SIM".into(),
            side: if buy { "B" } else { "A" }.into(),
            px: px::from_f64((px * 100.0).round() / 100.0),
            sz: px::from_f64((sz * 1000.0).round() / 1000.0),
            time: self.now,
            tid: self.tid,
            users: None,
        }
    }

    fn mid_at(&self, t: u64) -> f64 {
        let i = self.mids.partition_point(|(at, _)| *at <= t);
        self.mids[i.saturating_sub(1)].1
    }
}

/// A size on the lot grid of the simulated market (0.01), rounded down.
fn lot(sz: f64) -> f64 {
    ((sz + 1e-9) * 100.0).floor() / 100.0
}

fn spec() -> MarketSpec {
    MarketSpec {
        coin: "SIM".into(),
        asset_id: 0,
        sz_decimals: 2,
        taker_fee: 0.00045,
        maker_fee: 0.00015,
        spot: false,
    }
}

/// Works one large buy (100,000, shown 20 at a time) for `run_ms` with the guard as given;
/// markouts of every fill.
pub(crate) fn run(seed: u64, toxicity: Option<ToxicityConfig>, run_ms: u64) -> Outcome {
    let mut market = Market::new(seed);
    // about $2,800 a second of ordinary flow: $240M a day
    let mut micro = Microstructure::new(240_000_000.0);
    let mut ours: Option<Ours> = None;
    let mut next_oid = 1u64;
    let mut fills: Vec<(u64, f64, f64)> = Vec::new();
    let mut fill_state: Vec<u8> = Vec::new();
    let mut fill_second: Vec<usize> = Vec::new();
    let mut chase_id = 1u32;
    let make = |id: u32, now: u64| {
        let mut cfg = ChaseConfig::new("SIM", true, Decimal::from(TOTAL as u64));
        cfg.slice_sz = Some(Decimal::from(20));
        cfg.min_requote_ms = 100;
        cfg.max_chase_bps = 5_000.0;
        cfg.shield.enabled = false;
        cfg.toxicity = toxicity.clone().unwrap_or(ToxicityConfig {
            enabled: false,
            ..ToxicityConfig::default()
        });
        MakerChase::new(id, cfg, spec(), now)
    };
    let mut chase = make(chase_id, market.now);
    let mut retreats = 0u32;
    // steps by reading: [neither, VPIN high, book against, both]
    let mut readings = [0u32; 4];
    let end = market.now + run_ms;
    while market.now < end {
        market.now += STEP_MS;
        market.evolve();
        let mut our_fills = Vec::new();
        let orders = market.orders(ours.as_ref());
        for (buy, size) in orders {
            let (prints, sz, at) = market.take(buy, size, &mut ours);
            for print in &prints {
                micro.on_trade(print, market.now);
            }
            if sz > 0.0 {
                our_fills.push((sz, at));
            }
        }
        let book = market.book(ours.as_ref());
        micro.on_book(&book, TICK, market.now);
        market.mids.push((market.now, market.mid()));
        // the fills first (as the user stream brings them), then the flow and the book
        let mut commands = Vec::new();
        for (sz, at) in our_fills {
            fills.push((market.now, at, sz));
            fill_state.push(match &market.episode {
                Some(ep) if ep.dir < 0.0 => 1u8,
                Some(_) => 2,
                None => 0,
            });
            fill_second.push(match &market.episode {
                Some(ep) if ep.dir < 0.0 => ((market.now - ep.starts) / 1_000).min(7) as usize,
                _ => 8,
            });
            let o = ours.as_ref();
            let fill = Fill {
                coin: "SIM".into(),
                oid: o.map_or(next_oid - 1, |o| o.oid),
                cloid: o.map(|o| o.cloid).or(Some(last_cloid(&chase))),
                tid: market.tid,
                px: px::from_f64(at),
                sz: px::from_f64((sz * 100.0).round() / 100.0),
                is_buy: true,
                fee: None,
                builder_fee: None,
                fee_base: None,
                crossed: false,
                time_ms: market.now,
            };
            commands.extend(chase.on_fill(&fill, market.now));
        }
        let signals = micro.signals(market.now);
        let high = signals.vpin.is_some_and(|v| v >= 0.6);
        let against = signals.obi.is_some_and(|o| -o >= 0.3);
        readings[usize::from(high) + 2 * usize::from(against)] += 1;
        chase.on_flow(&signals, market.now);
        commands.extend(chase.on_book(&book, market.now));
        commands.extend(chase.on_tick(market.now));
        // the exchange answers every command at once
        let mut guard = 0;
        while let Some(cmd) = commands.pop() {
            guard += 1;
            assert!(guard < 100, "a loop of commands");
            let (req, result) = exchange(&mut market, &mut ours, &mut next_oid, &cmd);
            commands.extend(chase.on_exec_result(req, result, Timing::default(), market.now));
        }
        // never more than one order, never through the ask
        if let Some(o) = &ours {
            assert!(
                o.px < market.best_ask() - TICK / 2.0,
                "a post-only buy at the ask"
            );
        }
        if chase.is_terminal() {
            let snapshot = chase.snapshot();
            retreats += snapshot.toxicity.stats.retreats + snapshot.toxicity.stats.pauses;
            let filled: f64 = snapshot.filled_sz.parse().unwrap();
            assert!(filled <= TOTAL + 1e-9, "over-filled: {filled}");
            chase_id += 1;
            chase = make(chase_id, market.now);
            ours = None;
        }
    }
    let snapshot = chase.snapshot();
    retreats += snapshot.toxicity.stats.retreats + snapshot.toxicity.stats.pauses;
    // markouts of the fills that have their horizons inside the run
    let (mut m5, mut m30, mut w5, mut w30) = (0.0, 0.0, 0.0, 0.0);
    // by the market's state at the fill: [calm, down episode, up episode] as (size, 5 s markout sum)
    let mut by_state = [(0.0f64, 0.0f64); 3];
    // fills of the down episodes by their second from its start (the move starts at 3 s)
    let mut seconds = [(0.0f64, 0.0f64); 8];
    for (i, (t, px, sz)) in fills.iter().enumerate() {
        if t + 5_000 <= end {
            let mark = (market.mid_at(t + 5_000) - px) / px * 10_000.0 * sz;
            m5 += mark;
            w5 += sz;
            let state = &mut by_state[usize::from(fill_state[i])];
            state.0 += sz;
            state.1 += mark;
            if fill_second[i] < 8 {
                seconds[fill_second[i]].0 += sz;
                seconds[fill_second[i]].1 += mark;
            }
        }
        if t + 30_000 <= end {
            m30 += (market.mid_at(t + 30_000) - px) / px * 10_000.0 * sz;
            w30 += sz;
        }
    }
    Outcome {
        fills: fills.len(),
        filled: fills.iter().map(|f| f.2).sum(),
        markout_5s_bps: m5 / w5.max(1e-9),
        markout_30s_bps: m30 / w30.max(1e-9),
        retreats,
        readings,
        by_state,
        seconds,
    }
}

fn last_cloid(chase: &MakerChase) -> crate::Cloid {
    chase
        .claimed_cloids()
        .last()
        .copied()
        .unwrap_or_else(|| crate::Cloid::from_hex("0x00000000000000000000000000000001").unwrap())
}

/// The simulated exchange's answer to one command.
fn exchange(
    market: &mut Market,
    ours: &mut Option<Ours>,
    next_oid: &mut u64,
    cmd: &ExecCmd,
) -> (u64, ExecResult) {
    let rest = |market: &mut Market,
                ours: &mut Option<Ours>,
                next_oid: &mut u64,
                px: Decimal,
                sz: Decimal,
                cloid: crate::Cloid| {
        let px = px::to_f64(px);
        if px >= market.best_ask() - TICK / 2.0 {
            return ExecResult::rejected("Post only order would have immediately matched");
        }
        let at = ((market.best_bid - px) / TICK).round();
        let ahead = if at >= 0.0 && (at as usize) < LEVELS {
            market.bids[at as usize]
        } else {
            0.0
        };
        let oid = *next_oid;
        *next_oid += 1;
        *ours = Some(Ours {
            oid,
            cloid,
            px,
            left: px::to_f64(sz),
            ahead,
        });
        ExecResult::Resting { oid }
    };
    match cmd {
        ExecCmd::Place {
            req_id,
            px,
            sz,
            cloid,
            ..
        } => {
            assert!(ours.is_none(), "a second order while one rests");
            (*req_id, rest(market, ours, next_oid, *px, *sz, *cloid))
        }
        ExecCmd::Modify {
            req_id,
            oid,
            px,
            sz,
            cloid,
            ..
        } => {
            if ours.as_ref().is_none_or(|o| o.oid != *oid) {
                return (
                    *req_id,
                    ExecResult::rejected("Cannot modify canceled or filled order"),
                );
            }
            *ours = None;
            (*req_id, rest(market, ours, next_oid, *px, *sz, *cloid))
        }
        ExecCmd::Cancel { req_id, oid, .. } => {
            if ours.as_ref().is_some_and(|o| o.oid == *oid) {
                *ours = None;
                (*req_id, ExecResult::Canceled)
            } else {
                (
                    *req_id,
                    ExecResult::rejected("Order was never placed, already canceled, or filled."),
                )
            }
        }
        other => (other.req_id(), ExecResult::rejected("not simulated")),
    }
}

/// The guard against the plain chaser on the same informed market, seed by seed, the markouts
/// printed (`cargo test toxicity -- --nocapture`). What holds every time: the guard acts on the
/// informed episodes and takes less of the adverse moves, both work the order without over-filling
/// or crossing, and the guard still trades. What it does not do here is improve the markout: the
/// first second of an episode is its most adverse (about -11 bps at 5 s) and VPIN and the
/// imbalance only reach their levels after it, so the fills the guard gives up are the milder
/// ones late in the move; over four seeds its 5 s markout came out about 0.2 bps worse (-1.46
/// against -1.28 bps), and that is why it is off by default.
#[test]
fn toxicity_guard_against_the_plain_chaser_on_informed_flow() {
    let scale: u64 = std::env::var("FUZZ_SCALE")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(1);
    let run_ms = 30 * 60_000 * scale;
    let (mut naive5, mut guard5, mut naive30, mut guard30) = (0.0, 0.0, 0.0, 0.0);
    let (mut naive_fills, mut guard_fills) = (0.0, 0.0);
    let seeds = [3u64, 11, 29, 47];
    for seed in seeds {
        let naive = run(seed, None, run_ms);
        let on = ToxicityConfig {
            enabled: true,
            ..ToxicityConfig::default()
        };
        let guard = run(seed, Some(on), run_ms);
        println!(
            "seed {seed:>3}: naive {:>4} fills {:>7.1} filled  5s {:+6.2} bps  30s {:+6.2} bps | guard {:>4} fills {:>7.1} filled  5s {:+6.2} bps  30s {:+6.2} bps  ({} steps back)",
            naive.fills, naive.filled, naive.markout_5s_bps, naive.markout_30s_bps,
            guard.fills, guard.filled, guard.markout_5s_bps, guard.markout_30s_bps, guard.retreats
        );
        println!(
            "  readings (neither, VPIN high, book against, both): {:?}",
            guard.readings
        );
        let show =
            |p: &[(f64, f64); 3]| p.map(|(sz, m)| format!("{sz:.0} @ {:+.2}", m / sz.max(1e-9)));
        println!(
            "  by market state [calm, down, up]: naive {:?} | guard {:?}",
            show(&naive.by_state),
            show(&guard.by_state)
        );
        let by_second =
            |p: &[(f64, f64); 8]| p.map(|(sz, m)| format!("{sz:.0}@{:+.1}", m / sz.max(1e-9)));
        println!(
            "  down episodes by second: naive {:?}\n                          guard {:?}",
            by_second(&naive.seconds),
            by_second(&guard.seconds)
        );
        assert!(
            guard.retreats > 0,
            "the guard stepped back on the informed episodes"
        );
        // it takes less of the adverse moves
        assert!(
            guard.by_state[1].0 < naive.by_state[1].0,
            "seed {seed}: down-move fills {} vs {}",
            guard.by_state[1].0,
            naive.by_state[1].0
        );
        naive5 += naive.markout_5s_bps;
        guard5 += guard.markout_5s_bps;
        naive30 += naive.markout_30s_bps;
        guard30 += guard.markout_30s_bps;
        naive_fills += naive.filled;
        guard_fills += guard.filled;
    }
    let n = seeds.len() as f64;
    println!(
        "mean: naive 5s {:+.2} / 30s {:+.2} bps, guard 5s {:+.2} / 30s {:+.2} bps, filled {:.0} vs {:.0}",
        naive5 / n, naive30 / n, guard5 / n, guard30 / n, naive_fills, guard_fills
    );
    // the measured difference stays small either way: the guard is not a cure here, nor a harm
    // beyond a fraction of a bp
    assert!(
        (guard5 / n - naive5 / n).abs() < 1.0,
        "5 s markout: guard {} vs naive {}",
        guard5 / n,
        naive5 / n
    );
    assert!(
        guard_fills > naive_fills * 0.8,
        "the guard still trades: {guard_fills} vs {naive_fills}"
    );
}

/// The plain chaser and the guard on many seeds and the long run (`FUZZ_SCALE`): never over the
/// size, never through the ask, never a second order (the run's own asserts), the guard acting.
#[test]
fn fuzz_toxicity_guard_keeps_the_invariants() {
    let scale: u64 = std::env::var("FUZZ_SCALE")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(1);
    for seed in 100..100 + 4 * scale {
        let on = ToxicityConfig {
            enabled: true,
            vpin_high: 0.4 + (seed % 5) as f64 * 0.1,
            obi_against: 0.1 + (seed % 3) as f64 * 0.1,
            ..ToxicityConfig::default()
        };
        let guard = run(seed, Some(on), 10 * 60_000);
        let naive = run(seed, None, 10 * 60_000);
        assert!(guard.filled > 0.0 && naive.filled > 0.0);
    }
}
