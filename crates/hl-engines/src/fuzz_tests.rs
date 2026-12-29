// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Randomized invariant harness: Smart Maker, Ladder and Exchange Bracket against a simulated
//! exchange with random books, partial fills, delayed acks and fills, lost answers, rate limits,
//! local refusals, refused cancels, external cancels, re-sync "order gone" notices, user
//! cancels / pauses / pulls / CANCEL ALL / stop moves and triggered stops.
//!
//! Three timing modes:
//! * `Atomic`: the exchange applies every command the instant it is sent and fills reach the
//!   engine the instant they happen (acks may still be late). The engine always decides with
//!   complete information, so any over-fill is the engine's fault.
//! * `Paper`: the desk's paper exchange. As `Atomic` (it applies a command when it is sent and
//!   hands each fill to the engines as it makes it), with the final statuses a command produced
//!   delivered right after its answer, as the desk's one channel orders them.
//! * `Racy`: commands are applied after a random delay and fills are delivered late (up to
//!   0.5 s, in order), so the modify / settle races of a real network exist. Over-fills there
//!   are only reported (`info:` entries), not failures, except where final statuses leave no
//!   race (an over-fill without `batchModify`) and in Strict Zero-Overfill mode. Final statuses
//!   (<= 0.3 s) and public trade prints (<= 0.3 s; every fill is one, plus other trades at the
//!   touch) arrive with delays of their own. A stalled stream (one profile) holds fills, final
//!   statuses and prints for 3-6 s now and then.
//!
//! Every engine call is followed by command checks (post-only on tick and on the passive side,
//! lot sizes, no order after finish / cancel / pause / CANCEL ALL, one request in flight, ...);
//! every simulated step by state checks (every live order claimed, at most one live order per
//! chase, take-profits within the position, fill accounting, no NaN); every episode ends with a
//! liveness check on a healthy network.
//!
//! `cargo test -p hl-engines fuzz -- --nocapture` prints a summary per profile. The default size
//! keeps the normal suite fast; `FUZZ_SCALE=10` (best with `--release`) runs 10x the episodes.
//! `FUZZ_REPLAY=<hex seed> FUZZ_MODE=<profile>` replays one episode with a full trace (see
//! `fuzz_replay`).

use crate::bracket::{Bracket, BracketConfig};
use crate::ladder::{Ladder, LadderConfig, OrderState, Profile};
use crate::maker_chase::{ChaseConfig, MakerChase, RepriceMode};
use crate::*;
use hl_core::book::{L2Book, Level};
use hl_core::px;
use hl_core::ws::Trade;
use std::collections::{BTreeMap, HashSet};
use std::str::FromStr;

pub(crate) struct Rng(pub(crate) u64);

impl Rng {
    pub(crate) fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    pub(crate) fn unit(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }
    pub(crate) fn below(&mut self, n: u64) -> u64 {
        if n == 0 {
            0
        } else {
            self.next() % n
        }
    }
    pub(crate) fn range(&mut self, lo: i64, hi: i64) -> i64 {
        lo + self.below((hi - lo + 1) as u64) as i64
    }
    pub(crate) fn chance(&mut self, p: f64) -> bool {
        self.unit() < p
    }
    pub(crate) fn pick<T: Copy>(&mut self, xs: &[T]) -> T {
        xs[self.below(xs.len() as u64) as usize]
    }
}

pub(crate) fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

pub(crate) fn scale() -> u64 {
    std::env::var("FUZZ_SCALE")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1)
        .max(1)
}

/// The episode a run of the bracket, chase, router, TWAP and breakout fuzzers starts at
/// (`FUZZ_FIRST_EPISODE`): the seeds are a bijection of the episode number, so `FUZZ_SCALE=200
/// FUZZ_FIRST_EPISODE=6000` is the second fifth of a `FUZZ_SCALE=1000` run and the five can run
/// side by side.
pub(crate) fn first_episode() -> u64 {
    std::env::var("FUZZ_FIRST_EPISODE")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0)
}

/// The episode to trace (`FUZZ_REPLAY`, hex seed), if any.
pub(crate) fn trace_seed() -> Option<u64> {
    std::env::var("FUZZ_REPLAY")
        .ok()
        .and_then(|s| u64::from_str_radix(s.trim_start_matches("0x"), 16).ok())
}

#[derive(Clone, Copy)]
pub(crate) struct MarketDef {
    pub(crate) coin: &'static str,
    pub(crate) szd: u32,
    pub(crate) start: &'static str,
}

pub(crate) const MARKETS: [MarketDef; 4] = [
    MarketDef {
        coin: "xyz:NVDA",
        szd: 3,
        start: "141.64",
    },
    MarketDef {
        coin: "BTC",
        szd: 5,
        start: "61709",
    },
    MarketDef {
        coin: "MEME",
        szd: 0,
        start: "0.012345",
    },
    // straddles a power of ten: tick 0.01 above 100, 0.001 below
    MarketDef {
        coin: "xyz:TEN",
        szd: 2,
        start: "100.03",
    },
];

pub(crate) fn on_lot(sz: Decimal, szd: u32) -> bool {
    sz.normalize().scale() <= szd
}

/// Violations by kind: count and the first example.
#[derive(Default)]
pub(crate) struct Violations {
    pub(crate) by_kind: BTreeMap<&'static str, (u64, String)>,
}

impl Violations {
    pub(crate) fn add(&mut self, kind: &'static str, text: String) {
        let entry = self.by_kind.entry(kind).or_insert((0, text));
        entry.0 += 1;
    }
    pub(crate) fn merge(&mut self, other: Violations) {
        for (k, (n, t)) in other.by_kind {
            let e = self.by_kind.entry(k).or_insert((0, t));
            e.0 += n;
        }
    }
    pub(crate) fn report(&self, title: &str, steps: u64, episodes: u64, extra: &str) -> String {
        let mut s = format!("\n=== {title}: {episodes} episodes, {steps} steps {extra}\n");
        if self.by_kind.is_empty() {
            s.push_str("    no invariant violations\n");
        }
        for (k, (n, t)) in &self.by_kind {
            s.push_str(&format!("    [{k}] x{n}\n        first: {t}\n"));
        }
        s
    }
}

#[derive(Clone, Copy, PartialEq)]
enum StreamTiming {
    Atomic,
    Paper,
    Racy,
}

#[derive(Clone, Copy)]
pub(crate) struct Faults {
    pub(crate) transport: f64,
    pub(crate) rate: f64,
    pub(crate) blocked: f64,
    /// cancels refused for an unclassified reason (e.g. a nonce error); the order stays
    pub(crate) other_cancel: f64,
    pub(crate) hard_reject: f64,
    pub(crate) dup_result: f64,
    pub(crate) ext_cancel: f64,
}

pub(crate) const NO_FAULTS: Faults = Faults {
    transport: 0.0,
    rate: 0.0,
    blocked: 0.0,
    other_cancel: 0.0,
    hard_reject: 0.0,
    dup_result: 0.0,
    ext_cancel: 0.0,
};

#[derive(Clone, Debug)]
pub(crate) struct SimOrder {
    pub(crate) oid: u64,
    pub(crate) cloid: Cloid,
    pub(crate) is_buy: bool,
    pub(crate) px: Decimal,
    pub(crate) sz: Decimal,
    pub(crate) filled: Decimal,
    pub(crate) reduce_only: bool,
    pub(crate) trigger: Option<(Decimal, Tpsl)>,
}

impl SimOrder {
    pub(crate) fn remaining(&self) -> Decimal {
        self.sz - self.filled
    }
}

enum Ev {
    Process(ExecCmd),
    Result(u64, ExecResult),
    Fill(Fill),
    /// the order stream's final status of an order: (client id, filled = original - remaining)
    Final(Cloid, Decimal),
    /// a public trade print, and whether it is one of the chase's own fills
    Print(Trade, bool),
}

pub(crate) struct Exchange {
    pub(crate) def: MarketDef,
    pub(crate) spec: MarketSpec,
    pub(crate) anchor: Decimal,
    pub(crate) bid: Decimal,
    pub(crate) spread: i32,
    pub(crate) ext_bids: Vec<Level>,
    pub(crate) ext_asks: Vec<Level>,
    pub(crate) orders: BTreeMap<u64, SimOrder>,
    pub(crate) next_oid: u64,
    pub(crate) next_tid: u64,
    /// reduce-only orders check the position: + long, - short (the bracket / ladder sims keep it)
    pub(crate) position: Decimal,
    /// orders that left the book (canceled, replaced, filled in full), with what they filled: the
    /// order stream's final statuses, drained by the simulation
    pub(crate) ended: Vec<(Cloid, Decimal)>,
    /// what each order filled in all, for `orderStatus`
    pub(crate) filled_by: std::collections::HashMap<Cloid, Decimal>,
}

impl Exchange {
    pub(crate) fn new(def: MarketDef, rng: &mut Rng) -> Self {
        let spec = MarketSpec {
            coin: def.coin.into(),
            asset_id: 7,
            sz_decimals: def.szd,
            taker_fee: 0.00045,
            maker_fee: 0.00015,
            spot: false,
        };
        let mut ex = Exchange {
            def,
            spec,
            anchor: d(def.start),
            bid: d(def.start),
            spread: 2,
            ext_bids: Vec::new(),
            ext_asks: Vec::new(),
            orders: BTreeMap::new(),
            next_oid: 1_000,
            next_tid: 1,
            position: Decimal::ZERO,
            ended: Vec::new(),
            filled_by: Default::default(),
        };
        ex.regen_depth(rng);
        ex
    }

    pub(crate) fn tick(&self, n: i32, from: Decimal) -> Decimal {
        px::step_px(from, n, self.def.szd)
    }

    pub(crate) fn ask(&self) -> Decimal {
        self.tick(self.spread, self.bid)
    }

    pub(crate) fn rand_sz(&self, rng: &mut Rng) -> Decimal {
        let usd = 10f64.powf(1.0 + 3.5 * rng.unit());
        let sz = px::round_sz(px::from_f64(usd / px::to_f64(self.bid)), self.def.szd);
        sz.max(px::lot(self.def.szd))
    }

    pub(crate) fn regen_depth(&mut self, rng: &mut Rng) {
        let (bid, ask) = (self.bid, self.ask());
        self.ext_bids = (0..4)
            .map(|i| Level {
                px: self.tick(-i, bid),
                sz: self.rand_sz(rng),
                n: 1,
            })
            .filter(|l| l.px > Decimal::ZERO)
            .collect();
        self.ext_asks = (0..4)
            .map(|i| Level {
                px: self.tick(i, ask),
                sz: self.rand_sz(rng),
                n: 1,
            })
            .collect();
        self.ext_bids.dedup_by(|a, b| a.px == b.px);
    }

    /// Random walk with occasional wicks and a pull back to the anchor.
    pub(crate) fn move_market(&mut self, rng: &mut Rng, wick_bps: f64) {
        self.move_market_p(rng, wick_bps, 0.01)
    }

    pub(crate) fn move_market_p(&mut self, rng: &mut Rng, wick_bps: f64, p_wick: f64) {
        if rng.chance(0.35) {
            let k = rng.range(-3, 3) as i32;
            let nb = self.tick(k, self.bid);
            if nb > Decimal::ZERO {
                self.bid = nb;
            }
        }
        if rng.chance(p_wick) && wick_bps > 0.0 {
            let bps = (rng.unit() * 2.0 - 1.0) * wick_bps;
            let target = px::to_f64(self.bid) * (1.0 + bps / 10_000.0);
            let p = px::round_px(
                px::from_f64(target).round_dp(9),
                self.def.szd,
                px::Round::Nearest,
            );
            if p > Decimal::ZERO {
                self.bid = p;
            }
        }
        if rng.chance(0.05) {
            // drift back toward the anchor
            let a = px::to_f64(self.anchor);
            let b = px::to_f64(self.bid);
            let p = px::round_px(
                px::from_f64(b + (a - b) * 0.3).round_dp(9),
                self.def.szd,
                px::Round::Nearest,
            );
            if p > Decimal::ZERO {
                self.bid = p;
            }
        }
        if rng.chance(0.1) {
            self.spread = rng.range(1, 4) as i32;
        }
        self.regen_depth(rng);
    }

    /// The book an engine sees: the external book plus our resting orders (unless `stale`).
    pub(crate) fn l2(&self, include_ours: bool) -> L2Book {
        let mut bids = self.ext_bids.clone();
        let mut asks = self.ext_asks.clone();
        if include_ours {
            for o in self.orders.values().filter(|o| o.trigger.is_none()) {
                let side = if o.is_buy { &mut bids } else { &mut asks };
                match side.iter_mut().find(|l| l.px == o.px) {
                    Some(l) => l.sz += o.remaining(),
                    None => side.push(Level {
                        px: o.px,
                        sz: o.remaining(),
                        n: 1,
                    }),
                }
            }
        }
        bids.sort_by_key(|l| std::cmp::Reverse(l.px));
        asks.sort_by_key(|l| l.px);
        L2Book {
            coin: self.def.coin.into(),
            time_ms: 0,
            bids,
            asks,
        }
    }

    pub(crate) fn crosses(&self, is_buy: bool, p: Decimal) -> bool {
        if is_buy {
            p >= self.ext_asks[0].px
        } else {
            self.ext_bids.first().is_some_and(|b| p <= b.px)
        }
    }

    /// `orderStatus` by client id: `None` while it rests, else what it filled (zero: never placed).
    pub(crate) fn status_of(&self, cloid: &Cloid) -> Option<Decimal> {
        let rests = self.orders.values().any(|o| o.cloid == *cloid);
        (!rests).then(|| self.filled_by.get(cloid).copied().unwrap_or_default())
    }

    pub(crate) fn fill_of(
        &mut self,
        oid: u64,
        sz: Decimal,
        at: Decimal,
        now: u64,
        crossed: bool,
    ) -> Fill {
        let o = self.orders.get_mut(&oid).unwrap();
        o.filled += sz;
        *self.filled_by.entry(o.cloid).or_default() += sz;
        let fill = Fill {
            coin: self.def.coin.into(),
            oid,
            cloid: Some(o.cloid),
            tid: self.next_tid,
            px: at,
            sz,
            is_buy: o.is_buy,
            fee: None,
            builder_fee: None,
            fee_base: None,
            crossed,
            time_ms: now,
        };
        self.next_tid += 1;
        if o.is_buy {
            self.position += sz;
        } else {
            self.position -= sz;
        }
        if o.remaining() <= Decimal::ZERO {
            self.take_order(oid);
        }
        fill
    }

    /// Removes an order from the book and records its final status.
    pub(crate) fn take_order(&mut self, oid: u64) -> Option<SimOrder> {
        let order = self.orders.remove(&oid)?;
        self.ended.push((order.cloid, order.filled));
        Some(order)
    }

    /// Passive fills of resting (non-trigger) orders: swept when the market crossed them, a random
    /// part when they sit at the touch.
    pub(crate) fn market_fills(&mut self, rng: &mut Rng, now: u64, p_hit: f64) -> Vec<Fill> {
        let mut out = Vec::new();
        let best_bid = self.ext_bids.first().map(|l| l.px).unwrap_or_default();
        let best_ask = self.ext_asks[0].px;
        let ids: Vec<u64> = self.orders.keys().copied().collect();
        for oid in ids {
            let Some(o) = self.orders.get(&oid).cloned() else {
                continue;
            };
            if o.trigger.is_some() {
                continue;
            }
            if o.reduce_only {
                // never reduce more than the position
                let cap = if o.is_buy {
                    (-self.position).max(Decimal::ZERO)
                } else {
                    self.position.max(Decimal::ZERO)
                };
                if cap <= Decimal::ZERO {
                    continue;
                }
            }
            let swept = if o.is_buy {
                o.px >= best_ask
            } else {
                o.px <= best_bid
            };
            let touch = if o.is_buy {
                o.px >= best_bid
            } else {
                o.px <= best_ask
            };
            let mut sz = if swept {
                o.remaining()
            } else if touch && rng.chance(p_hit) {
                // mostly small partial fills, sometimes the whole order
                let lots = (o.remaining() / px::lot(self.def.szd))
                    .trunc()
                    .to_string()
                    .parse::<u64>()
                    .unwrap_or(1)
                    .max(1);
                let cap = if rng.chance(0.15) {
                    lots
                } else {
                    (lots / 6).max(1)
                };
                let k = Decimal::from(1 + rng.below(cap));
                (k * px::lot(self.def.szd)).min(o.remaining())
            } else {
                Decimal::ZERO
            };
            if o.reduce_only {
                let cap = if o.is_buy {
                    (-self.position).max(Decimal::ZERO)
                } else {
                    self.position.max(Decimal::ZERO)
                };
                sz = sz.min(cap);
            }
            if sz > Decimal::ZERO {
                out.push(self.fill_of(oid, sz, o.px, now, false));
            }
        }
        out
    }

    /// Applies one command (no fault injection). Returns the result and any immediate fills.
    pub(crate) fn apply(
        &mut self,
        cmd: &ExecCmd,
        rng: &mut Rng,
        faults: &Faults,
        now: u64,
    ) -> (ExecResult, Vec<Fill>) {
        let missing =
            || ExecResult::rejected("Order was never placed, already canceled, or filled.");
        match cmd {
            ExecCmd::Place {
                is_buy,
                px: p,
                sz,
                tif,
                reduce_only,
                cloid,
                ..
            } => self.place_one(
                *is_buy,
                *p,
                *sz,
                *tif,
                *reduce_only,
                *cloid,
                rng,
                faults,
                now,
            ),
            ExecCmd::PlaceBatch { orders, .. } => {
                let mut fills = Vec::new();
                let mut results = Vec::new();
                for o in orders {
                    let (r, f) = self.place_one(
                        o.is_buy,
                        o.px,
                        o.sz,
                        o.tif,
                        o.reduce_only,
                        o.cloid,
                        rng,
                        faults,
                        now,
                    );
                    results.push(r);
                    fills.extend(f);
                }
                (ExecResult::Batch(results), fills)
            }
            // no engine sends an entry with its stop and target as one group (a bot's action)
            ExecCmd::PlaceTpsl { .. } => (
                ExecResult::rejected("no engine sends a normalTpsl group"),
                Vec::new(),
            ),
            // no engine changes a trigger order (the desk's own change of a bot's stop that is too large)
            ExecCmd::ModifyTrigger { .. } => (
                ExecResult::rejected("no engine modifies a trigger order"),
                Vec::new(),
            ),
            ExecCmd::Modify {
                oid,
                is_buy,
                px: p,
                sz,
                reduce_only,
                cloid,
                ..
            } => {
                if !self.orders.contains_key(oid) {
                    return (
                        ExecResult::rejected("Cannot modify canceled or filled order"),
                        Vec::new(),
                    );
                }
                if self.crosses(*is_buy, *p) {
                    if rng.chance(0.5) {
                        self.take_order(*oid);
                    }
                    return (
                        ExecResult::rejected(
                            "Post only order would have immediately matched, bbo was 1@2.",
                        ),
                        Vec::new(),
                    );
                }
                if px::to_f64(*sz) * px::to_f64(*p) < MIN_ORDER_NOTIONAL && !reduce_only {
                    return (
                        ExecResult::rejected("Order must have minimum value of $10."),
                        Vec::new(),
                    );
                }
                // the replaced order leaves the book with what it filled so far
                self.take_order(*oid);
                let new_oid = self.next_oid;
                self.next_oid += 1;
                // Hyperliquid replaces the order: the new size is what the modify asked for.
                self.orders.insert(
                    new_oid,
                    SimOrder {
                        oid: new_oid,
                        cloid: *cloid,
                        is_buy: *is_buy,
                        px: *p,
                        sz: *sz,
                        filled: Decimal::ZERO,
                        reduce_only: *reduce_only,
                        trigger: None,
                    },
                );
                (ExecResult::Resting { oid: new_oid }, Vec::new())
            }
            ExecCmd::Cancel { oid, .. } => {
                if self.take_order(*oid).is_some() {
                    (ExecResult::Canceled, Vec::new())
                } else {
                    (missing(), Vec::new())
                }
            }
            ExecCmd::CancelByCloid { cloid, .. } => (self.cancel_cloid(cloid), Vec::new()),
            ExecCmd::CancelBatch { cancels, .. } => {
                let r = cancels
                    .iter()
                    .map(|(_, oid)| {
                        if self.take_order(*oid).is_some() {
                            ExecResult::Canceled
                        } else {
                            missing()
                        }
                    })
                    .collect();
                (ExecResult::Batch(r), Vec::new())
            }
            ExecCmd::CancelByCloidBatch { cloids, .. } => (
                ExecResult::Batch(cloids.iter().map(|c| self.cancel_cloid(c)).collect()),
                Vec::new(),
            ),
            ExecCmd::PlaceTrigger {
                is_buy,
                trigger_px,
                sz,
                tpsl,
                cloid,
                ..
            } => {
                let oid = self.next_oid;
                self.next_oid += 1;
                self.orders.insert(
                    oid,
                    SimOrder {
                        oid,
                        cloid: *cloid,
                        is_buy: *is_buy,
                        px: *trigger_px,
                        sz: *sz,
                        filled: Decimal::ZERO,
                        reduce_only: true,
                        trigger: Some((*trigger_px, *tpsl)),
                    },
                );
                (ExecResult::Resting { oid }, Vec::new())
            }
        }
    }

    pub(crate) fn cancel_cloid(&mut self, cloid: &Cloid) -> ExecResult {
        let oid = self
            .orders
            .values()
            .find(|o| o.cloid == *cloid)
            .map(|o| o.oid);
        match oid {
            Some(oid) => {
                self.take_order(oid);
                ExecResult::Canceled
            }
            None => ExecResult::rejected("Order was never placed, already canceled, or filled."),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn place_one(
        &mut self,
        is_buy: bool,
        p: Decimal,
        sz: Decimal,
        tif: Tif,
        reduce_only: bool,
        cloid: Cloid,
        rng: &mut Rng,
        faults: &Faults,
        now: u64,
    ) -> (ExecResult, Vec<Fill>) {
        if p <= Decimal::ZERO || sz <= Decimal::ZERO {
            return (
                ExecResult::rejected("Order has invalid price or size."),
                Vec::new(),
            );
        }
        if self.orders.values().any(|o| o.cloid == cloid) {
            return (ExecResult::rejected("Duplicate cloid."), Vec::new());
        }
        if tif == Tif::Alo && self.crosses(is_buy, p) {
            return (
                ExecResult::rejected(
                    "Post only order would have immediately matched, bbo was 1@2.",
                ),
                Vec::new(),
            );
        }
        if tif == Tif::Ioc && !self.crosses(is_buy, p) {
            return (
                ExecResult::rejected(
                    "Order could not immediately match against any resting orders.",
                ),
                Vec::new(),
            );
        }
        if !reduce_only && px::to_f64(sz) * px::to_f64(p) < MIN_ORDER_NOTIONAL {
            return (
                ExecResult::rejected("Order must have minimum value of $10."),
                Vec::new(),
            );
        }
        if reduce_only {
            let cap = if is_buy {
                (-self.position).max(Decimal::ZERO)
            } else {
                self.position.max(Decimal::ZERO)
            };
            if cap <= Decimal::ZERO {
                return (
                    ExecResult::rejected("Reduce only order would increase position."),
                    Vec::new(),
                );
            }
        }
        if rng.chance(faults.hard_reject) {
            return (
                ExecResult::rejected("Insufficient margin to place order."),
                Vec::new(),
            );
        }
        let oid = self.next_oid;
        self.next_oid += 1;
        self.orders.insert(
            oid,
            SimOrder {
                oid,
                cloid,
                is_buy,
                px: p,
                sz,
                filled: Decimal::ZERO,
                reduce_only,
                trigger: None,
            },
        );
        if tif != Tif::Alo && self.crosses(is_buy, p) {
            // marketable limit: fills at the opposite best (capped by the position if reduce-only)
            let at = if is_buy {
                self.ext_asks[0].px
            } else {
                self.ext_bids[0].px
            };
            let mut take = sz;
            if reduce_only {
                let cap = if is_buy {
                    (-self.position).max(Decimal::ZERO)
                } else {
                    self.position.max(Decimal::ZERO)
                };
                take = take.min(cap);
            }
            let fill = self.fill_of(oid, take, at, now, true);
            self.take_order(oid); // the rest of a marketable reduce-only order is canceled
            return (
                ExecResult::Filled {
                    oid,
                    total_sz: take,
                    avg_px: at,
                },
                vec![fill],
            );
        }
        (ExecResult::Resting { oid }, Vec::new())
    }

    /// Fault injection around `apply`.
    pub(crate) fn process(
        &mut self,
        cmd: &ExecCmd,
        rng: &mut Rng,
        faults: &Faults,
        now: u64,
    ) -> (ExecResult, Vec<Fill>) {
        if rng.chance(faults.rate) {
            return (
                ExecResult::Rejected {
                    kind: RejectKind::RateLimited,
                    message: "HTTP 429: rate limited".into(),
                },
                Vec::new(),
            );
        }
        if rng.chance(faults.blocked) {
            return (
                ExecResult::blocked("KERF rate guard: optional actions paused"),
                Vec::new(),
            );
        }
        if cmd.is_cancel() && rng.chance(faults.other_cancel) {
            return (
                ExecResult::rejected("Invalid nonce: duplicate nonce"),
                Vec::new(),
            );
        }
        let transport = rng.chance(faults.transport);
        if transport && rng.chance(0.5) {
            return (
                ExecResult::transport("timeout waiting for the exchange"),
                Vec::new(),
            );
        }
        let (r, fills) = self.apply(cmd, rng, faults, now);
        if transport {
            return (ExecResult::transport("connection reset"), fills);
        }
        (r, fills)
    }
}

struct ChaseSim {
    rng: Rng,
    ex: Exchange,
    chase: MakerChase,
    cfg: ChaseConfig,
    timing: StreamTiming,
    faults: Faults,
    now: u64,
    queue: Vec<(u64, u64, Ev)>,
    qseq: u64,
    inflight: HashSet<u64>,
    used_cloids: HashSet<Cloid>,
    own_cloids: HashSet<Cloid>,
    last_book: Option<L2Book>,
    user_canceled: bool,
    paused: bool,
    truth_filled: Decimal,
    delivered: Decimal,
    max_overfill: Decimal,
    overfill_events: u64,
    /// the largest order the chase sent (placed or re-priced): with final statuses an over-fill
    /// stays below one order's unfilled size (see maker_chase docs)
    max_order_sz: Decimal,
    /// the order stream's final statuses reach the chase, which waits for them
    /// (`await_order_final`): at once in atomic timing, after their own delay in racy timing
    finals: bool,
    /// the chase re-priced with `batchModify` at least once (its one inherent over-fill race)
    modified: bool,
    /// which public trade prints reach the chase (it uses them only with final statuses)
    prints: Prints,
    /// `batchModify` re-prices sent (what the hybrid's cancel + replace share is counted against)
    modifies: u64,
    /// when the last fill sent on its way is delivered: the fill stream keeps the exchange's order
    last_fill_due: u64,
    /// Strict Zero-Overfill: any over-fill is a failure
    strict: bool,
    /// chance per step that the streams (fills, final statuses, prints) stall, and until when
    stall_p: f64,
    stall_until: u64,
    /// the streams stall in this episode (kept when the network heals at the end)
    stalls: bool,
    v: Violations,
    tag: String,
    trace: bool,
}

impl ChaseSim {
    /// The live setting: final order statuses are delivered and awaited.
    fn with_finals(mut self) -> Self {
        self.finals = true;
        self.cfg.await_order_final = true;
        self.chase.set_await_order_final(true);
        self.tag.push_str(" +finals");
        self
    }

    /// Strict Zero-Overfill: the chase is built again with it, before the first step.
    fn with_strict(mut self) -> Self {
        self.strict = true;
        self.cfg.zero_overfill = true;
        self.cfg.await_order_final = true;
        self.chase = MakerChase::new(7, self.cfg.clone(), self.ex.spec.clone(), 0);
        self.tag.push_str(" +strict");
        self
    }

    /// The streams the chase listens to stall for 3-6 s now and then (racy timing).
    fn with_stalls(mut self) -> Self {
        self.stall_p = 0.002;
        self.stalls = true;
        self.tag.push_str(" +stalls");
        self
    }

    /// Commands applied and fills delivered the instant they happen (atomic and paper timing).
    fn at_once(&self) -> bool {
        self.timing != StreamTiming::Racy
    }

    /// A delay of `steps`, or until a stall of the streams ends if that is later.
    fn stalled(&self, steps: u64) -> u64 {
        steps.max(self.stall_until.saturating_sub(self.now).div_ceil(50))
    }

    fn with_prints(mut self, prints: Prints) -> Self {
        self.prints = prints;
        self.tag.push_str(match prints {
            Prints::Off => "",
            Prints::Own => " +own prints",
            Prints::Market => " +prints",
        });
        self
    }

    /// Sends a public trade print on its way: at once in atomic timing, after a delay of its own
    /// (0-300 ms, independent of the fill's) in racy timing.
    fn route_print(&mut self, print: Trade, own: bool) {
        if self.at_once() {
            self.deliver_print(print, own);
        } else {
            let dl = self.delay(6);
            let dl = self.stalled(dl);
            self.push(dl, Ev::Print(print, own));
        }
    }

    fn deliver_print(&mut self, print: Trade, own: bool) {
        if self.prints == Prints::Off || (self.prints == Prints::Own && !own) {
            return;
        }
        if self.trace {
            println!(
                "{:>6} PRINT tid {} {} @ {} (own fill: {own})",
                self.now, print.tid, print.sz, print.px
            );
        }
        self.chase.on_trade(&print, self.now);
    }

    /// A trade between other participants at the touch: a seller hitting the external best bid or
    /// a buyer lifting the external best ask - never at a level behind a better resting order of
    /// ours, which it would have had to fill first.
    fn market_print(&mut self) {
        let seller = self.rng.chance(0.5);
        let at = if seller {
            self.ex.ext_bids.first().map(|l| l.px)
        } else {
            Some(self.ex.ext_asks[0].px)
        };
        let Some(at) = at else { return };
        let behind_ours = self.ex.orders.values().any(|o| {
            o.trigger.is_none()
                && self.own_cloids.contains(&o.cloid)
                && o.is_buy == seller
                && if seller { o.px > at } else { o.px < at }
        });
        let tid = self.ex.next_tid;
        self.ex.next_tid += 1;
        if !behind_ours {
            let print = Trade {
                coin: self.ex.def.coin.into(),
                side: if seller { "A" } else { "B" }.into(),
                px: at,
                sz: px::lot(self.ex.def.szd),
                time: self.now,
                tid,
                users: None,
            };
            self.route_print(print, false);
        }
    }

    /// Delivers (or schedules) the final statuses of the chase's orders that left the book.
    fn route_finals(&mut self) {
        self.route_finals_after(None);
    }

    /// The same for the orders a command ended; `answer` is the delay of its answer, which they
    /// follow in paper timing (one channel carries both there).
    fn route_finals_after(&mut self, answer: Option<u64>) {
        for (cloid, filled) in std::mem::take(&mut self.ex.ended) {
            if !self.finals || !self.own_cloids.contains(&cloid) {
                continue;
            }
            match (self.timing, answer) {
                (StreamTiming::Paper, Some(dl)) => self.push(dl, Ev::Final(cloid, filled)),
                (StreamTiming::Atomic | StreamTiming::Paper, _) => {
                    self.deliver_final(cloid, filled)
                }
                (StreamTiming::Racy, _) => {
                    let dl = self.delay(6);
                    let dl = self.stalled(dl);
                    self.push(dl, Ev::Final(cloid, filled));
                }
            }
        }
    }

    /// The host asks what became of the orders whose answer was lost, and gets a word now and then.
    fn answer_unknown(&mut self) {
        for cloid in self.chase.unknown_orders() {
            if !self.rng.chance(0.2) {
                continue;
            }
            match self.ex.status_of(&cloid) {
                Some(filled) => self.deliver_final(cloid, filled),
                None => {
                    let was = self.chase.is_terminal();
                    let cmds = self.chase.on_order_open(&cloid, self.now);
                    self.handle(cmds, was, "open");
                }
            }
        }
    }

    fn deliver_final(&mut self, cloid: Cloid, filled: Decimal) {
        let was = self.chase.is_terminal();
        let cmds = self.chase.on_order_final(&cloid, filled, self.now);
        if self.trace {
            println!(
                "{:>6} FINAL {cloid:?} filled {filled} -> phase {} cmds {cmds:?}",
                self.now,
                self.chase.snapshot().phase
            );
        }
        self.handle(cmds, was, "final");
    }
    fn new(seed: u64, timing: StreamTiming, faults: Faults) -> Self {
        let mut rng = Rng(seed);
        let def = MARKETS[rng.below(MARKETS.len() as u64) as usize];
        let ex = Exchange::new(def, &mut rng);
        let is_buy = rng.chance(0.5);
        let usd = rng.pick(&[8.0, 10.0, 12.0, 25.0, 60.0, 150.0, 400.0, 1_500.0, 6_000.0]);
        let mid = px::to_f64(ex.bid);
        let total = size_for_usd(usd, mid, def.szd).max(px::lot(def.szd));
        let mut cfg = ChaseConfig::new(def.coin, is_buy, total);
        cfg.offset_ticks = rng.range(-3, 4) as i32;
        cfg.max_chase_bps = rng.pick(&[0.0, 2.0, 10.0, 50.0, 500.0, 10_000.0]);
        if rng.chance(0.5) {
            let frac = rng.pick(&[0.05, 0.2, 0.33, 0.5, 0.9]);
            let s = px::round_sz(total * px::from_f64(frac), def.szd);
            if s > Decimal::ZERO && s < total {
                cfg.slice_sz = Some(s);
            }
        }
        cfg.stealth = cfg.slice_sz.is_some() && rng.chance(0.5);
        cfg.seed = rng.next();
        cfg.reprice_mode = if rng.chance(0.5) {
            RepriceMode::Modify
        } else {
            RepriceMode::CancelReplace
        };
        cfg.min_requote_ms = rng.pick(&[0, 50, 200, 1_000]);
        cfg.max_requote_ms = rng.pick(&[0, 400, 3_000]);
        cfg.shield.enabled = rng.chance(0.7);
        cfg.reduce_only = rng.chance(0.1);
        cfg.fee = hl_core::builder::FeeStamp::published(if rng.chance(0.5) {
            FeeTier::Growth
        } else {
            FeeTier::Standard
        });
        let chase = MakerChase::new(7, cfg.clone(), ex.spec.clone(), 0);
        let mut ex = ex;
        // a reduce-only chase reduces an existing position
        ex.position = if is_buy {
            -total * Decimal::from(100)
        } else {
            total * Decimal::from(100)
        };
        let tag = format!(
            "seed {seed:#x} {} {} total {} slice {:?} off {} chase {} {:?}",
            def.coin,
            if is_buy { "BUY" } else { "SELL" },
            total,
            cfg.slice_sz,
            cfg.offset_ticks,
            cfg.max_chase_bps,
            cfg.reprice_mode
        );
        ChaseSim {
            rng,
            ex,
            chase,
            cfg,
            timing,
            faults,
            now: 0,
            queue: Vec::new(),
            qseq: 0,
            inflight: HashSet::new(),
            used_cloids: HashSet::new(),
            own_cloids: HashSet::new(),
            last_book: None,
            user_canceled: false,
            paused: false,
            truth_filled: Decimal::ZERO,
            delivered: Decimal::ZERO,
            max_overfill: Decimal::ZERO,
            overfill_events: 0,
            max_order_sz: Decimal::ZERO,
            finals: false,
            modified: false,
            prints: Prints::Off,
            modifies: 0,
            last_fill_due: 0,
            strict: false,
            stall_p: 0.0,
            stall_until: 0,
            stalls: false,
            v: Violations::default(),
            tag,
            trace: trace_seed() == Some(seed),
        }
    }

    fn push(&mut self, delay_steps: u64, ev: Ev) {
        self.qseq += 1;
        self.queue
            .push((self.now + delay_steps * 50, self.qseq, ev));
    }

    fn delay(&mut self, max: u64) -> u64 {
        self.rng.below(max + 1)
    }

    /// Checks and routes the commands an engine call produced.
    fn handle(&mut self, cmds: Vec<ExecCmd>, was_terminal: bool, what: &str) {
        if self.trace
            && (!cmds.is_empty() || !matches!(what, "book" | "tick" | "ctx" | "result" | "fill"))
        {
            let bbo = self
                .last_book
                .as_ref()
                .map(|b| (b.bids.first().map(|l| l.px), b.asks.first().map(|l| l.px)));
            println!(
                "{:>6} ENGINE[{what}] bbo {bbo:?} phase {} -> {cmds:?}",
                self.now,
                self.chase.snapshot().phase
            );
        }
        if was_terminal && !cmds.is_empty() {
            self.v.add(
                "chase: command after finish",
                format!("{} at {} ({what}): {cmds:?}", self.tag, self.now),
            );
        }
        let szd = self.ex.def.szd;
        let remaining = self.cfg.total_sz - self.chase.filled();
        let limit = self
            .chase
            .snapshot()
            .limit_px
            .and_then(|s| Decimal::from_str(&s).ok());
        for cmd in cmds {
            if !self.inflight.is_empty() {
                self.v.add(
                    "chase: two requests in flight",
                    format!(
                        "{} at {} ({what}): {cmd:?} while {:?} unanswered",
                        self.tag, self.now, self.inflight
                    ),
                );
            }
            self.inflight.insert(cmd.req_id());
            if matches!(cmd, ExecCmd::Modify { .. }) {
                self.modified = true;
                self.modifies += 1;
            }
            let (place_like, p, sz, is_buy, reduce_only, cloid, tif) = match &cmd {
                ExecCmd::Place {
                    px: p,
                    sz,
                    tif,
                    is_buy,
                    reduce_only,
                    cloid,
                    ..
                } => (true, *p, *sz, *is_buy, *reduce_only, *cloid, *tif),
                ExecCmd::Modify {
                    px: p,
                    sz,
                    is_buy,
                    reduce_only,
                    cloid,
                    ..
                } => (true, *p, *sz, *is_buy, *reduce_only, *cloid, Tif::Alo),
                _ => (
                    false,
                    Decimal::ZERO,
                    Decimal::ZERO,
                    false,
                    false,
                    Cloid([0; 16]),
                    Tif::Alo,
                ),
            };
            if place_like {
                if self.user_canceled {
                    self.v.add(
                        "chase: order after user cancel",
                        format!("{} at {} ({what}): {cmd:?}", self.tag, self.now),
                    );
                }
                if self.paused {
                    self.v.add(
                        "chase: order while paused",
                        format!("{} at {} ({what}): {cmd:?}", self.tag, self.now),
                    );
                }
                if tif != Tif::Alo {
                    self.v
                        .add("chase: not post-only", format!("{} {cmd:?}", self.tag));
                }
                if is_buy != self.cfg.is_buy || reduce_only != self.cfg.reduce_only {
                    self.v.add(
                        "chase: wrong side / reduce-only flag",
                        format!("{} {cmd:?}", self.tag),
                    );
                }
                if !px::is_valid_px(p, szd) {
                    self.v.add(
                        "chase: price off the tick grid",
                        format!("{} at {}: {cmd:?}", self.tag, self.now),
                    );
                }
                if !(sz > Decimal::ZERO) || !on_lot(sz, szd) {
                    self.v.add(
                        "chase: size not a positive lot multiple",
                        format!("{} at {}: {cmd:?}", self.tag, self.now),
                    );
                }
                if sz > remaining {
                    self.v.add(
                        "chase: order larger than the remaining size",
                        format!(
                            "{} at {} ({what}): sz {sz} > remaining {remaining}: {cmd:?}",
                            self.tag, self.now
                        ),
                    );
                }
                self.max_order_sz = self.max_order_sz.max(sz);
                if let Some(book) = &self.last_book {
                    let crosses = if is_buy {
                        book.asks.first().is_some_and(|a| p >= a.px)
                    } else {
                        book.bids.first().is_some_and(|b| p <= b.px)
                    };
                    if crosses {
                        self.v.add(
                            "chase: post-only price on the aggressive side of its own book",
                            format!(
                                "{} at {}: {cmd:?} vs bbo {:?}/{:?}",
                                self.tag,
                                self.now,
                                book.bids.first().map(|l| l.px),
                                book.asks.first().map(|l| l.px)
                            ),
                        );
                    }
                }
                if let Some(limit) = limit {
                    if (is_buy && p > limit) || (!is_buy && p < limit) {
                        self.v.add(
                            "chase: price beyond the max-chase limit",
                            format!("{} at {}: {cmd:?} limit {limit}", self.tag, self.now),
                        );
                    }
                }
                if !self.used_cloids.insert(cloid) {
                    self.v.add(
                        "chase: client order id reused",
                        format!("{} {cmd:?}", self.tag),
                    );
                }
                self.own_cloids.insert(cloid);
            }
            if let ExecCmd::CancelByCloid { cloid, .. } = &cmd {
                if !self.own_cloids.contains(cloid) {
                    self.v.add(
                        "chase: cancel of an unknown cloid",
                        format!("{} {cmd:?}", self.tag),
                    );
                }
            }
            if self.at_once() {
                self.process_now(cmd);
            } else {
                let dl = self.delay(4);
                self.push(dl, Ev::Process(cmd));
            }
        }
    }

    fn process_now(&mut self, cmd: ExecCmd) {
        let req = cmd.req_id();
        let faults = self.faults;
        let (result, fills) = self.ex.process(&cmd, &mut self.rng, &faults, self.now);
        if self.trace {
            println!(
                "{:>6} EXCHANGE {cmd:?}\n         -> {result:?}; live now {:?}",
                self.now,
                self.ex
                    .orders
                    .values()
                    .map(|o| (o.oid, o.px, o.remaining()))
                    .collect::<Vec<_>>()
            );
        }
        for f in fills {
            self.truth_filled += f.sz;
            self.route_fill(f);
        }
        let dl = self.delay(3);
        if self.rng.chance(faults.dup_result) {
            self.push(dl + 2, Ev::Result(req, result.clone()));
        }
        self.push(dl, Ev::Result(req, result));
        self.route_finals_after(Some(dl));
    }

    /// Fills are late by up to 0.5 s in racy timing, but one stream (`userFills`) never reorders
    /// them.
    fn route_fill(&mut self, f: Fill) {
        if self.at_once() {
            self.deliver_fill(f);
        } else {
            let dl = self
                .delay(10)
                .max(self.last_fill_due.saturating_sub(self.now) / 50);
            let dl = self.stalled(dl);
            self.last_fill_due = self.now + dl * 50;
            self.push(dl, Ev::Fill(f));
        }
    }

    fn deliver_fill(&mut self, f: Fill) {
        let was = self.chase.is_terminal();
        let before = self.chase.filled();
        let cmds = self.chase.on_fill(&f, self.now);
        if self.trace {
            println!(
                "{:>6} FILL oid {} {} @ {} -> engine filled {} phase {} cmds {cmds:?}",
                self.now,
                f.oid,
                f.sz,
                f.px,
                self.chase.filled(),
                self.chase.snapshot().phase
            );
        }
        let counted = self.chase.filled() - before;
        if counted != f.sz {
            self.v.add(
                "chase: own fill not counted exactly once",
                format!(
                    "{} at {}: fill {} counted {counted}",
                    self.tag, self.now, f.sz
                ),
            );
        }
        self.delivered += f.sz;
        // a replayed duplicate must not count
        if self.rng.chance(0.02) {
            let before = self.chase.filled();
            let c2 = self.chase.on_fill(&f, self.now);
            if self.chase.filled() != before || !c2.is_empty() {
                self.v.add(
                    "chase: duplicate fill counted",
                    format!("{} at {}", self.tag, self.now),
                );
            }
        }
        self.handle(cmds, was, "fill");
    }

    fn deliver_due(&mut self) {
        loop {
            let now = self.now;
            let Some(i) = self
                .queue
                .iter()
                .enumerate()
                .filter(|(_, (t, _, _))| *t <= now)
                .min_by_key(|(_, (t, s, _))| (*t, *s))
                .map(|(i, _)| i)
            else {
                break;
            };
            let (_, _, ev) = self.queue.swap_remove(i);
            match ev {
                Ev::Process(cmd) => self.process_now(cmd),
                Ev::Result(req, result) => {
                    self.inflight.remove(&req);
                    let was = self.chase.is_terminal();
                    let shown = if self.trace {
                        format!("{result:?}")
                    } else {
                        String::new()
                    };
                    let cmds = self
                        .chase
                        .on_exec_result(req, result, Timing::default(), self.now);
                    if self.trace {
                        println!(
                            "{:>6} RESULT req {req} {shown} -> phase {} cmds {cmds:?}",
                            self.now,
                            self.chase.snapshot().phase
                        );
                    }
                    self.handle(cmds, was, "result");
                }
                Ev::Fill(f) => self.deliver_fill(f),
                Ev::Final(cloid, filled) => self.deliver_final(cloid, filled),
                Ev::Print(print, own) => self.deliver_print(print, own),
            }
        }
    }

    fn check_state(&mut self) {
        let ours: Vec<SimOrder> = self
            .ex
            .orders
            .values()
            .filter(|o| self.own_cloids.contains(&o.cloid))
            .cloned()
            .collect();
        if ours.len() > 1 {
            self.v.add(
                "chase: more than one live order on the exchange",
                format!(
                    "{} at {}: {:?}",
                    self.tag,
                    self.now,
                    ours.iter()
                        .map(|o| (o.oid, o.px, o.remaining()))
                        .collect::<Vec<_>>()
                ),
            );
        }
        let terminal = self.chase.is_terminal();
        let claimed = self.chase.claimed_cloids();
        for o in &ours {
            if terminal {
                self.v.add(
                    "chase: live order left behind by a finished task",
                    format!(
                        "{} at {}: oid {} {} @ {} ({:?})",
                        self.tag,
                        self.now,
                        o.oid,
                        o.remaining(),
                        o.px,
                        self.chase.outcome()
                    ),
                );
            } else if !claimed.contains(&o.cloid) {
                self.v.add(
                    "chase: live order not claimed (orphan)",
                    format!(
                        "{} at {}: oid {} {} @ {}",
                        self.tag,
                        self.now,
                        o.oid,
                        o.remaining(),
                        o.px
                    ),
                );
            }
        }
        if self.truth_filled > self.cfg.total_sz {
            let over = self.truth_filled - self.cfg.total_sz;
            if over > self.max_overfill {
                self.max_overfill = over;
                self.overfill_events += 1;
                let text = format!(
                    "{} at {}: filled {} of {}",
                    self.tag, self.now, self.truth_filled, self.cfg.total_sz
                );
                if self.strict {
                    self.v
                        .add("chase: over-fill in Strict Zero-Overfill mode", text);
                } else if self.at_once() {
                    self.v
                        .add("chase: over-fill with complete information", text);
                } else if self.stalls {
                    // by design: after 2 s without a final status the fast mode trusts the fills seen
                    self.v.add("info: over-fill with the streams stalled past the 2 s final-status wait (fast mode)", text);
                } else if self.finals && !self.modified {
                    // with final statuses only `batchModify` keeps a race (see maker_chase docs)
                    self.v.add(
                        "chase: over-fill despite final statuses, without batchModify",
                        text,
                    );
                } else if self.finals && over >= self.max_order_sz {
                    // that race is bounded: less than the unfilled size of the one order replaced
                    self.v.add(
                        "chase: over-fill of a whole order or more despite final statuses",
                        format!("{text} (largest order {})", self.max_order_sz),
                    );
                } else if self.finals {
                    self.v.add("info: over-fill under racy timing (batchModify: the replacement is sized on the fills seen at the decision; one of the old order still in transit is not in it)", text);
                } else {
                    self.v.add("info: over-fill under racy timing, no final statuses (late fills / stale modify)", text);
                }
            }
        }
        if self.at_once() && self.chase.filled() != self.truth_filled {
            self.v.add(
                "chase: filled differs from the exchange",
                format!(
                    "{} at {}: engine {} exchange {}",
                    self.tag,
                    self.now,
                    self.chase.filled(),
                    self.truth_filled
                ),
            );
        }
    }

    fn check_snapshot(&mut self) {
        let s = self.chase.snapshot();
        let sv = &s.savings;
        let nums = [
            s.progress,
            sv.saved_usd,
            sv.saved_bps,
            sv.price_saved_usd,
            sv.fee_saved_usd,
            sv.filled_sz,
            sv.fees_paid_usd,
            s.shield.stats.adverse_bps_sum,
            s.shield.stats.saved_usd_est,
        ];
        if nums.iter().any(|x| !x.is_finite()) || !(0.0..=1.0).contains(&s.progress) {
            self.v.add(
                "chase: NaN / infinite / out-of-range number in the snapshot",
                format!("{} at {}: {nums:?}", self.tag, self.now),
            );
        }
        if Decimal::from_str(&s.filled_sz)
            .map(|f| f < Decimal::ZERO)
            .unwrap_or(true)
        {
            self.v.add(
                "chase: negative filled size",
                format!("{} {}", self.tag, s.filled_sz),
            );
        }
        if let Some(r) = s
            .resting_sz
            .as_deref()
            .and_then(|r| Decimal::from_str(r).ok())
        {
            if r < Decimal::ZERO {
                self.v
                    .add("chase: negative resting size", format!("{} {r}", self.tag));
            }
        }
    }

    fn step(&mut self, p: &ChaseParams) {
        self.now += 50;
        if self.stall_p > 0.0 && self.now >= self.stall_until && self.rng.chance(self.stall_p) {
            // the socket goes quiet: nothing it carries arrives for 3-6 s (acks still do)
            self.stall_until = self.now + 3_000 + 50 * self.rng.below(61);
        }
        self.ex.move_market(&mut self.rng, 60.0);
        let fills = self.ex.market_fills(&mut self.rng, self.now, p.p_hit);
        for f in fills {
            if self.own_cloids.contains(&f.cloid.unwrap()) {
                self.truth_filled += f.sz;
                if self.trace {
                    println!(
                        "{:>6} EXCHANGE FILL oid {} {} @ {} (tid {}) -> exchange filled {} of {}",
                        self.now, f.oid, f.sz, f.px, f.tid, self.truth_filled, self.cfg.total_sz
                    );
                }
            }
            // every fill is also a public print (same trade id), on its own way
            let print = Trade {
                coin: f.coin.clone(),
                side: if f.is_buy { "A" } else { "B" }.into(),
                px: f.px,
                sz: f.sz,
                time: f.time_ms,
                tid: f.tid,
                users: None,
            };
            self.route_fill(f);
            self.route_print(print, true);
        }
        if self.rng.chance(p.p_print) {
            self.market_print();
        }
        if self.rng.chance(self.faults.ext_cancel) {
            // canceled from another app / by the exchange (only the order stream tells)
            if let Some(oid) = self.ex.orders.keys().next().copied() {
                self.ex.take_order(oid);
            }
        }
        self.route_finals();
        self.deliver_due();
        let n = self.now;
        if self.rng.chance(p.p_book) {
            let include = !self.rng.chance(0.15);
            let book = self.ex.l2(include);
            self.last_book = Some(book.clone());
            let was = self.chase.is_terminal();
            let c = self.chase.on_book(&book, n);
            self.handle(c, was, "book");
        }
        if self.rng.chance(0.08) {
            let mid = px::to_f64(self.ex.bid);
            let oracle = mid
                * (1.0
                    + (self.rng.unit() - 0.5) * if self.rng.chance(0.1) { 0.004 } else { 0.0002 });
            let was = self.chase.is_terminal();
            let c = self.chase.on_ctx(oracle, n);
            self.handle(c, was, "ctx");
        }
        if self.rng.chance(p.p_pause) {
            let to = !self.paused;
            let was = self.chase.is_terminal();
            if to {
                self.paused = true;
            }
            let c = self.chase.set_paused(to, n);
            if !to {
                self.paused = false;
            }
            self.handle(c, was, "pause");
        }
        if self.rng.chance(p.p_gone) {
            // re-sync finds a resting order gone (canceled by the dead man's switch)
            if let Some(cloid) = self.chase.resting_cloids().first().copied() {
                let oid = self
                    .ex
                    .orders
                    .values()
                    .find(|o| o.cloid == cloid)
                    .map(|o| o.oid);
                if let Some(oid) = oid {
                    self.ex.take_order(oid);
                    self.route_finals();
                    let was = self.chase.is_terminal();
                    let c = self.chase.on_order_gone(cloid, n);
                    self.handle(c, was, "gone");
                }
            }
        }
        if self.rng.chance(p.p_cancel) && !self.user_canceled {
            self.user_canceled = true;
            let was = self.chase.is_terminal();
            let c = self.chase.cancel(n);
            self.handle(c, was, "cancel");
        }
        self.answer_unknown();
        let was = self.chase.is_terminal();
        let c = self.chase.on_tick(n);
        self.handle(c, was, "tick");
        self.check_state();
        if self.now.is_multiple_of(500) {
            self.check_snapshot();
        }
    }

    /// End of an episode: the user cancels, the network heals; the task must finish and leave
    /// nothing on the book.
    fn finish(&mut self) {
        self.faults = NO_FAULTS;
        self.stall_p = 0.0;
        if self.paused {
            let was = self.chase.is_terminal();
            self.paused = false;
            let c = self.chase.set_paused(false, self.now);
            self.handle(c, was, "resume");
        }
        if !self.user_canceled {
            self.user_canceled = true;
            let was = self.chase.is_terminal();
            let c = self.chase.cancel(self.now);
            self.handle(c, was, "final cancel");
        }
        for _ in 0..400 {
            self.now += 50;
            self.deliver_due();
            self.answer_unknown();
            let was = self.chase.is_terminal();
            let c = self.chase.on_tick(self.now);
            self.handle(c, was, "final tick");
            if self.chase.is_terminal() && self.queue.is_empty() {
                break;
            }
        }
        // deliver what is still in flight
        self.now += 10_000;
        self.deliver_due();
        self.check_state();
        if !self.chase.is_terminal() {
            self.v.add(
                "chase: stuck - not finished 20 s after cancel with a healthy network",
                format!(
                    "{} phase {} reason {:?}",
                    self.tag,
                    self.chase.snapshot().phase,
                    self.chase.snapshot().reason
                ),
            );
        }
        if self.chase.filled() != self.delivered {
            self.v.add(
                "chase: filled differs from the fills delivered",
                format!(
                    "{} engine {} delivered {}",
                    self.tag,
                    self.chase.filled(),
                    self.delivered
                ),
            );
        }
        // Without final statuses and in cancel + replace mode the prints change nothing (strict
        // mode cancels whatever they say).
        let hybrid = self.chase.snapshot().stats.cancel_reprices;
        if hybrid > 0
            && !self.strict
            && (!self.finals || self.cfg.reprice_mode == RepriceMode::CancelReplace)
        {
            self.v.add("chase: trade prints changed a re-price without final statuses / in cancel + replace mode", format!("{} ({hybrid} re-prices)", self.tag));
        }
    }
}

struct ChaseParams {
    p_hit: f64,
    p_book: f64,
    p_pause: f64,
    p_gone: f64,
    p_cancel: f64,
    /// a trade between other participants at the touch, per step
    p_print: f64,
}

const CHASE_PARAMS: ChaseParams = ChaseParams {
    p_hit: 0.04,
    p_book: 0.4,
    p_pause: 0.004,
    p_gone: 0.002,
    p_cancel: 0.0008,
    p_print: 0.1,
};

/// Which public trade prints reach the chase (`on_trade`; it uses them only with final statuses).
#[derive(Clone, Copy, PartialEq)]
enum Prints {
    /// none (the chase decides on its book and the final statuses alone)
    Off,
    /// the prints of its own fills only
    Own,
    /// those and other trades at the touch (2 a second): most prints at its price are then
    /// someone else's fill
    Market,
}

/// Whether the order stream's final statuses reach the chase (live and paper) or not.
#[derive(Clone, Copy, PartialEq)]
enum Finals {
    Off,
    On,
    /// half of the episodes each way (by seed)
    Mixed,
}

/// How the chase re-prices in a profile.
#[derive(Clone, Copy, PartialEq)]
enum Mode {
    /// the default: `batchModify` where no fill is likely on its way
    Fast,
    /// the fast mode with the streams stalling now and then (its over-fills are only reported)
    FastStalls,
    /// Strict Zero-Overfill
    Strict,
    /// Strict Zero-Overfill, with the streams stalling now and then
    StrictStalls,
}

fn chase_sim(
    seed: u64,
    timing: StreamTiming,
    faults: Faults,
    finals: Finals,
    prints: Prints,
    mode: Mode,
) -> ChaseSim {
    let sim = ChaseSim::new(seed, timing, faults).with_prints(prints);
    let sim = match finals {
        Finals::On => sim.with_finals(),
        Finals::Mixed if seed & 1 == 1 => sim.with_finals(),
        _ => sim,
    };
    match mode {
        Mode::Fast => sim,
        Mode::FastStalls => sim.with_stalls(),
        Mode::Strict => sim.with_strict(),
        Mode::StrictStalls => sim.with_strict().with_stalls(),
    }
}

#[allow(clippy::too_many_arguments)]
fn run_chase(
    title: &str,
    timing: StreamTiming,
    faults: Faults,
    finals: Finals,
    prints: Prints,
    mode: Mode,
    episodes: u64,
    steps: u64,
    seed0: u64,
) -> (Violations, u64, String) {
    let mut all = Violations::default();
    let mut total_steps = 0;
    let (mut overfills, mut max_over_rel, mut done, mut canceled, mut failed) =
        (0u64, 0.0f64, 0u64, 0u64, 0u64);
    let (mut over_modify, mut over_cancel_replace) = (0u64, 0u64);
    // the over-filled episodes, to replay them (`FUZZ_REPLAY`), and the worst over-fill against
    // the largest order of its episode (the bound with final statuses is below one order); the
    // ones that never used `batchModify` apart (late fills after a fixed settle window)
    let mut over_seeds: Vec<(f64, u64)> = Vec::new();
    let mut plain_seeds: Vec<u64> = Vec::new();
    let mut max_over_order = 0.0f64;
    // re-prices of live chases in modify mode: by `batchModify`, and by cancel + replace because
    // a fill of the order may be in flight
    let (mut by_modify, mut by_cancel) = (0u64, 0u64);
    let mut reasons: BTreeMap<String, u64> = BTreeMap::new();
    let first = first_episode();
    for e in first..first + episodes {
        let seed = seed0 ^ (e.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let mut sim = chase_sim(seed, timing, faults, finals, prints, mode);
        for _ in 0..steps {
            sim.step(&CHASE_PARAMS);
            total_steps += 1;
            if sim.chase.is_terminal() && sim.queue.is_empty() {
                break;
            }
        }
        sim.finish();
        if sim.finals && sim.cfg.reprice_mode == RepriceMode::Modify {
            by_modify += sim.modifies;
            by_cancel += u64::from(sim.chase.snapshot().stats.cancel_reprices);
        }
        if sim.overfill_events > 0 {
            overfills += 1;
            let rel = px::to_f64(sim.max_overfill) / px::to_f64(sim.cfg.total_sz);
            max_over_rel = max_over_rel.max(rel);
            max_over_order =
                max_over_order.max(px::to_f64(sim.max_overfill) / px::to_f64(sim.max_order_sz));
            over_seeds.push((rel, seed));
            if sim.modified {
                over_modify += 1;
            } else {
                over_cancel_replace += 1;
                plain_seeds.push(seed);
            }
        }
        match sim.chase.outcome() {
            Some(maker_chase::ChaseOutcome::Done) => done += 1,
            Some(maker_chase::ChaseOutcome::Canceled) => canceled += 1,
            Some(maker_chase::ChaseOutcome::Failed) => {
                failed += 1;
                let reason = sim.chase.snapshot().reason;
                let key: String = reason.chars().take(40).collect();
                *reasons.entry(key).or_insert(0u64) += 1;
            }
            None => {}
        }
        all.merge(std::mem::take(&mut sim.v));
    }
    let hybrid = if by_cancel > 0 || prints != Prints::Off {
        let share = by_cancel as f64 / (by_modify + by_cancel).max(1) as f64 * 100.0;
        format!("; live re-prices in modify mode: {} - {by_cancel} ({share:.1}%) as cancel + replace (a fill may be in flight)", by_modify + by_cancel)
    } else {
        String::new()
    };
    over_seeds.sort_by(|a, b| b.0.total_cmp(&a.0));
    let seeds = if over_seeds.is_empty() {
        String::new()
    } else {
        let worst: Vec<String> = over_seeds
            .iter()
            .take(12)
            .map(|(rel, seed)| format!("{seed:#x} {:.1}%", rel * 100.0))
            .collect();
        let plain: Vec<String> = plain_seeds
            .iter()
            .take(6)
            .map(|seed| format!("{seed:#x}"))
            .collect();
        let plain = if plain.is_empty() {
            String::new()
        } else {
            format!(" (without batchModify: {})", plain.join(", "))
        };
        format!(
            "; over-filled seeds, worst first: {}{plain}",
            worst.join(", ")
        )
    };
    let extra = format!(
        "(done {done}, canceled {canceled}, failed {failed} {reasons:?}; episodes with an over-fill: {overfills} [that used batchModify {over_modify}, that never did {over_cancel_replace}], worst {:.1}% of the size, {:.1}% of its largest order{hybrid}{seeds})",
        max_over_rel * 100.0,
        max_over_order * 100.0
    );
    let rep = all.report(title, total_steps, episodes, &extra);
    (all, total_steps, rep)
}

/// A chase profile by its replay name (`FUZZ_MODE`).
fn chase_profile(name: &str) -> (StreamTiming, Faults, Finals, Prints, Mode) {
    let refused = Faults {
        other_cancel: 0.05,
        ..CHASE_FAULTS
    };
    match name {
        "chase-atomic" => (
            StreamTiming::Atomic,
            CHASE_FAULTS,
            Finals::Mixed,
            Prints::Market,
            Mode::Fast,
        ),
        "chase-racy" => (
            StreamTiming::Racy,
            CHASE_FAULTS,
            Finals::On,
            Prints::Market,
            Mode::Fast,
        ),
        "chase-racy-own-prints" => (
            StreamTiming::Racy,
            CHASE_FAULTS,
            Finals::On,
            Prints::Own,
            Mode::Fast,
        ),
        "chase-racy-no-prints" => (
            StreamTiming::Racy,
            CHASE_FAULTS,
            Finals::On,
            Prints::Off,
            Mode::Fast,
        ),
        "chase-racy-plain" => (
            StreamTiming::Racy,
            CHASE_FAULTS,
            Finals::Off,
            Prints::Market,
            Mode::Fast,
        ),
        "chase-paper" => (
            StreamTiming::Paper,
            CHASE_FAULTS,
            Finals::On,
            Prints::Off,
            Mode::Fast,
        ),
        "chase-racy-stalls" => (
            StreamTiming::Racy,
            CHASE_FAULTS,
            Finals::On,
            Prints::Market,
            Mode::FastStalls,
        ),
        "chase-strict-atomic" => (
            StreamTiming::Atomic,
            CHASE_FAULTS,
            Finals::On,
            Prints::Market,
            Mode::Strict,
        ),
        "chase-strict-paper" => (
            StreamTiming::Paper,
            CHASE_FAULTS,
            Finals::On,
            Prints::Off,
            Mode::Strict,
        ),
        "chase-strict-racy" => (
            StreamTiming::Racy,
            CHASE_FAULTS,
            Finals::On,
            Prints::Market,
            Mode::Strict,
        ),
        "chase-strict-stalls" => (
            StreamTiming::Racy,
            CHASE_FAULTS,
            Finals::On,
            Prints::Market,
            Mode::StrictStalls,
        ),
        "chase-strict-refused" => (
            StreamTiming::Atomic,
            refused,
            Finals::On,
            Prints::Market,
            Mode::Strict,
        ),
        _ => (
            StreamTiming::Atomic,
            refused,
            Finals::Mixed,
            Prints::Market,
            Mode::Fast,
        ),
    }
}

/// Replays one episode with a trace (a no-op unless `FUZZ_REPLAY` is set): `FUZZ_REPLAY=<hex
/// seed> FUZZ_MODE=chase-atomic|chase-racy|chase-racy-own-prints|chase-racy-no-prints|
/// chase-racy-plain|chase-racy-stalls|chase-paper|chase-refused|chase-strict-atomic|chase-strict-paper|
/// chase-strict-racy|chase-strict-stalls|chase-strict-refused|ladder-atomic|ladder-racy|
/// ladder-heavy|ladder-clean|bracket-faults|bracket-clean`, e.g. with the seed a failing profile
/// printed.
#[test]
fn fuzz_replay() {
    let Some(seed) = trace_seed() else { return };
    let mode = std::env::var("FUZZ_MODE").unwrap_or_default();
    let rep = match mode.as_str() {
        m if m.starts_with("chase") => {
            let (timing, faults, finals, prints, mode) = chase_profile(m);
            let mut sim = chase_sim(seed, timing, faults, finals, prints, mode);
            for _ in 0..1_200 {
                sim.step(&CHASE_PARAMS);
                if sim.chase.is_terminal() && sim.queue.is_empty() {
                    break;
                }
            }
            sim.finish();
            sim.v.report(&sim.tag, 0, 1, "")
        }
        m if m.starts_with("ladder") => {
            let (timing, faults) = match m {
                "ladder-atomic" => (StreamTiming::Atomic, LADDER_FAULTS),
                "ladder-racy" => (StreamTiming::Racy, LADDER_FAULTS),
                "ladder-heavy" => (StreamTiming::Racy, HEAVY_FAULTS),
                _ => (StreamTiming::Racy, NO_FAULTS),
            };
            let mut sim = LadderSim::new(seed, timing, faults).expect("config refused");
            sim.trace = true;
            for _ in 0..1_000 {
                sim.step(0.08);
            }
            sim.finish();
            sim.v.report(&sim.tag, 0, 1, "")
        }
        m => {
            let faults = if m == "bracket-faults" {
                BRACKET_FAULTS
            } else {
                NO_FAULTS
            };
            let mut sim = BracketSim::new(seed, StreamTiming::Racy, faults);
            for i in 0..1_000 {
                sim.step();
                if i % 500 == 499 {
                    sim.settle_and_check();
                }
            }
            sim.settle_and_check();
            sim.v.report(&sim.tag, 0, 1, "")
        }
    };
    println!("{rep}");
}

/// Fails the test on any violation; `info:` entries (racy over-fills) are only reported.
fn assert_clean(v: &Violations, rep: &str) {
    assert!(v.by_kind.keys().all(|k| k.starts_with("info:")), "{rep}");
}

const CHASE_FAULTS: Faults = Faults {
    transport: 0.03,
    rate: 0.03,
    blocked: 0.01,
    other_cancel: 0.0,
    hard_reject: 0.001,
    dup_result: 0.02,
    ext_cancel: 0.001,
};

/// Runs the chase profile `name` (see `chase_profile`) and checks it.
fn chase_profile_run(title: &str, name: &str, episodes: u64, min_steps: u64, seed0: u64) {
    let (timing, faults, finals, prints, mode) = chase_profile(name);
    let (v, steps, rep) = run_chase(
        title,
        timing,
        faults,
        finals,
        prints,
        mode,
        episodes * scale(),
        1_200,
        seed0,
    );
    println!("{rep}");
    assert!(steps >= min_steps * scale(), "{steps}");
    assert_clean(&v, &rep);
}

#[test]
fn fuzz_chase_atomic() {
    chase_profile_run("Smart Maker / atomic exchange / transport+429+blocked faults / final statuses in half / trade prints", "chase-atomic", 200, 25_000, 0xC4A5E);
}

/// More was sold than asked in Strict Zero-Overfill mode (found at `FUZZ_SCALE=100`): the order a `batchModify` had
/// put in place filled whole before the exchange said what the one it replaced had filled, and the next slice was sized
/// without that word.
#[test]
fn chase_seed_a3ff3de184fa4ca6_waits_for_the_word_on_a_replaced_order() {
    let (timing, faults, finals, prints, mode) = chase_profile("chase-strict-racy");
    let mut sim = chase_sim(0xa3ff_3de1_84fa_4ca6, timing, faults, finals, prints, mode);
    for _ in 0..1_200 {
        sim.step(&CHASE_PARAMS);
        if sim.chase.is_terminal() && sim.queue.is_empty() {
            break;
        }
    }
    sim.finish();
    assert_eq!(
        sim.chase.outcome(),
        Some(maker_chase::ChaseOutcome::Done),
        "{}",
        sim.chase.reason()
    );
    let rep = sim.v.report(&sim.tag, 0, 1, "");
    assert_clean(&sim.v, &rep);
}

/// Live: late acks, late fills, the order stream's final statuses and the public trade prints
/// (of our fills and of other trades at the touch), each with a delay of its own.
#[test]
fn fuzz_chase_racy() {
    chase_profile_run(
        "Smart Maker / racy exchange / final statuses + trade prints (live)",
        "chase-racy",
        200,
        20_000,
        0x5ACE,
    );
}

/// Live with only the prints of our own fills: what the hybrid re-price costs when no one else
/// trades at our price.
#[test]
fn fuzz_chase_racy_own_prints_only() {
    chase_profile_run(
        "Smart Maker / racy exchange / final statuses + prints of our fills only",
        "chase-racy-own-prints",
        200,
        20_000,
        0x5ACE,
    );
}

/// Live without trade prints: the chase tells a fill in flight from its book and the final
/// statuses alone; the over-fills it reports as `info:` beyond the other live profiles are what
/// the prints remove.
#[test]
fn fuzz_chase_racy_without_trade_prints() {
    chase_profile_run(
        "Smart Maker / racy exchange / final statuses, no trade prints",
        "chase-racy-no-prints",
        200,
        20_000,
        0x5ACE,
    );
}

/// The same racy exchange without final statuses: the over-fills this reports as `info:` are
/// what the final statuses remove (a `batchModify` sized on fills in transit, a re-post after the
/// fixed settle window ahead of a late fill). The desk runs no chase this way: live and paper
/// both deliver final statuses. The trade prints reach the chase and must change nothing.
#[test]
fn fuzz_chase_racy_without_final_statuses() {
    chase_profile_run(
        "Smart Maker / racy exchange / no final statuses (prints ignored)",
        "chase-racy-plain",
        200,
        20_000,
        0x5ACE,
    );
}

/// Live with the streams the chase listens to (fills, final statuses, prints) stalling for 3-6 s
/// now and then. The fast mode waits 2 s for a final status and then goes on with the fills it
/// has seen, by design: the over-fills this reports as `info:` are what Strict Zero-Overfill's
/// hold removes (`fuzz_chase_strict_racy_with_stalled_streams`, the same seeds).
#[test]
fn fuzz_chase_racy_with_stalled_streams() {
    chase_profile_run(
        "Smart Maker / racy exchange / streams stall 3-6 s (fast mode)",
        "chase-racy-stalls",
        200,
        20_000,
        0x57A1,
    );
}

/// Paper as the desk runs it: commands applied when sent, each fill handed over as it is made,
/// final statuses right after the answer of the command that ended the order, no trade prints
/// for the engines. Any over-fill fails.
#[test]
fn fuzz_chase_paper() {
    chase_profile_run("Smart Maker / paper exchange (applied at once, fills as made, final statuses after the answer)", "chase-paper", 200, 25_000, 0x9A9E);
}

#[test]
fn fuzz_chase_with_refused_cancels() {
    chase_profile_run("Smart Maker / atomic / cancels refused with an unclassified error (5%) / final statuses in half / trade prints", "chase-refused", 100, 10_000, 0x0DD);
}

/// Strict Zero-Overfill on the live profiles (the same seeds as the fast mode): any over-fill
/// fails.
#[test]
fn fuzz_chase_strict_atomic() {
    chase_profile_run("Smart Maker / Strict Zero-Overfill / atomic exchange / faults / final statuses / trade prints", "chase-strict-atomic", 200, 25_000, 0xC4A5E);
}

#[test]
fn fuzz_chase_strict_paper() {
    chase_profile_run(
        "Smart Maker / Strict Zero-Overfill / paper exchange",
        "chase-strict-paper",
        200,
        25_000,
        0x9A9E,
    );
}

/// No strict decision reads a trade print, so the own-prints and no-prints variants of this
/// profile replay exactly these episodes.
#[test]
fn fuzz_chase_strict_racy() {
    chase_profile_run(
        "Smart Maker / Strict Zero-Overfill / racy exchange / final statuses + trade prints (live)",
        "chase-strict-racy",
        200,
        20_000,
        0x5ACE,
    );
}

/// Strict mode with the streams (fills, final statuses, prints) stalling for 3-6 s now and then:
/// a final status later than `FINAL_WAIT_MS` must not let the next order go up on fills that
/// are still on their way.
#[test]
fn fuzz_chase_strict_racy_with_stalled_streams() {
    chase_profile_run(
        "Smart Maker / Strict Zero-Overfill / racy exchange / streams stall 3-6 s",
        "chase-strict-stalls",
        200,
        20_000,
        0x57A1,
    );
}

#[test]
fn fuzz_chase_strict_with_refused_cancels() {
    chase_profile_run("Smart Maker / Strict Zero-Overfill / atomic / cancels refused with an unclassified error (5%)", "chase-strict-refused", 100, 10_000, 0x0DD);
}

struct LadderSim {
    rng: Rng,
    ex: Exchange,
    ladder: Ladder,
    cfg: LadderConfig,
    timing: StreamTiming,
    faults: Faults,
    now: u64,
    queue: Vec<(u64, u64, Ev)>,
    qseq: u64,
    entry_cloids: HashSet<Cloid>,
    tp_cloids: HashSet<Cloid>,
    pulled: bool,
    canceled_all: bool,
    /// entry fills and take-profit fills as the exchange made them
    truth_entry: Decimal,
    truth_tp: Decimal,
    delivered_entry: Decimal,
    stats: LadderStats,
    req_kind: std::collections::HashMap<u64, &'static str>,
    trace: bool,
    v: Violations,
    tag: String,
}

#[derive(Default, Debug, Clone, Copy)]
struct LadderStats {
    entry_fills: u64,
    small_fills: u64,
    tp_places: u64,
    tp_fills: u64,
    pulls: u64,
    cancel_alls: u64,
    gone: u64,
    cancel_failures: u64,
    tp_transport: u64,
    batch_transport: u64,
}

impl LadderStats {
    fn add(&mut self, o: &LadderStats) {
        self.entry_fills += o.entry_fills;
        self.small_fills += o.small_fills;
        self.tp_places += o.tp_places;
        self.tp_fills += o.tp_fills;
        self.pulls += o.pulls;
        self.cancel_alls += o.cancel_alls;
        self.gone += o.gone;
        self.cancel_failures += o.cancel_failures;
        self.tp_transport += o.tp_transport;
        self.batch_transport += o.batch_transport;
    }
}

impl LadderSim {
    fn new(seed: u64, timing: StreamTiming, faults: Faults) -> Option<Self> {
        let mut rng = Rng(seed);
        let def = MARKETS[rng.below(MARKETS.len() as u64) as usize];
        let ex = Exchange::new(def, &mut rng);
        let is_buy = rng.chance(0.5);
        let start = rng.pick(&[0.0, 2.0, 5.0, 10.0, 20.0]);
        let cfg = LadderConfig {
            tif: Tif::Alo,
            coin: def.coin.into(),
            is_buy,
            total_usd: rng.pick(&[40.0, 60.0, 150.0, 500.0, 2_000.0, 20_000.0]),
            orders: rng.range(3, 12) as u32,
            start_bps: start,
            end_bps: start + rng.pick(&[10.0, 30.0, 80.0, 200.0]),
            start_px: None,
            end_px: None,
            profile: rng.pick(&[Profile::Flat, Profile::Exponential, Profile::FrontLoaded]),
            skew: rng.pick(&[1.0, 2.0, 3.0, 6.0]),
            tp_bps: if rng.chance(0.8) {
                Some(rng.pick(&[3.0, 10.0, 30.0, 80.0]))
            } else {
                None
            },
            fee: hl_core::builder::FeeStamp::published(FeeTier::Growth),
        };
        let book = ex.l2(true);
        let (ladder, cmds) = Ladder::new(42, cfg.clone(), ex.spec.clone(), &book, 0).ok()?;
        let tag = format!(
            "seed {seed:#x} {} {} ${} x{} {}..{} bps tp {:?}",
            def.coin,
            if is_buy { "BUY" } else { "SELL" },
            cfg.total_usd,
            cfg.orders,
            cfg.start_bps,
            cfg.end_bps,
            cfg.tp_bps
        );
        let mut sim = LadderSim {
            rng,
            ex,
            ladder,
            cfg,
            timing,
            faults,
            now: 0,
            queue: Vec::new(),
            qseq: 0,
            entry_cloids: HashSet::new(),
            tp_cloids: HashSet::new(),
            pulled: false,
            canceled_all: false,
            truth_entry: Decimal::ZERO,
            truth_tp: Decimal::ZERO,
            delivered_entry: Decimal::ZERO,
            stats: LadderStats::default(),
            req_kind: std::collections::HashMap::new(),
            trace: false,
            v: Violations::default(),
            tag,
        };
        sim.handle(cmds, "start");
        Some(sim)
    }

    fn push(&mut self, delay_steps: u64, ev: Ev) {
        self.qseq += 1;
        self.queue
            .push((self.now + delay_steps * 50, self.qseq, ev));
    }

    fn handle(&mut self, cmds: Vec<ExecCmd>, what: &str) {
        let szd = self.ex.def.szd;
        if self.trace
            && (!cmds.is_empty()
                || matches!(
                    what,
                    "pull" | "cancel_all" | "gone" | "cancel_order" | "final pull"
                ))
        {
            println!("{:>6} ENGINE[{what}] -> {cmds:?}", self.now);
        }
        for cmd in cmds {
            let kind = match &cmd {
                ExecCmd::PlaceBatch { .. } => "batch",
                ExecCmd::Place { .. } => "tp",
                ExecCmd::CancelBatch { .. } => "cancels",
                _ => "other",
            };
            if kind == "tp" {
                self.stats.tp_places += 1;
            }
            self.req_kind.insert(cmd.req_id(), kind);
            match &cmd {
                ExecCmd::PlaceBatch { orders, .. } => {
                    for o in orders {
                        if o.tif != Tif::Alo || o.reduce_only || o.is_buy != self.cfg.is_buy {
                            self.v.add(
                                "ladder: entry not a post-only order on the ladder's side",
                                format!("{} {o:?}", self.tag),
                            );
                        }
                        if !px::is_valid_px(o.px, szd)
                            || !(o.sz > Decimal::ZERO)
                            || !on_lot(o.sz, szd)
                        {
                            self.v.add(
                                "ladder: entry off the price / lot grid",
                                format!("{} {o:?}", self.tag),
                            );
                        }
                        if px::to_f64(o.sz) * px::to_f64(o.px) < MIN_ORDER_NOTIONAL {
                            self.v
                                .add("ladder: entry below $10", format!("{} {o:?}", self.tag));
                        }
                        self.entry_cloids.insert(o.cloid);
                    }
                    if self.pulled || self.canceled_all {
                        self.v.add(
                            "ladder: entries placed after pull",
                            format!("{} at {} ({what})", self.tag, self.now),
                        );
                    }
                }
                ExecCmd::Place {
                    is_buy,
                    px: p,
                    sz,
                    reduce_only,
                    cloid,
                    tif,
                    ..
                } => {
                    if self.canceled_all {
                        self.v.add(
                            "ladder: order placed after CANCEL ALL",
                            format!("{} at {} ({what}): {tif:?} {sz} @ {p}", self.tag, self.now),
                        );
                    }
                    if !reduce_only || *is_buy == self.cfg.is_buy {
                        self.v.add(
                            "ladder: take-profit not reduce-only on the closing side",
                            format!("{} {cmd:?}", self.tag),
                        );
                    }
                    if !(*p > Decimal::ZERO) || !px::is_valid_px(*p, szd) {
                        self.v.add(
                            "ladder: take-profit price invalid (<= 0 or off the grid)",
                            format!("{} {cmd:?}", self.tag),
                        );
                    }
                    if !(*sz > Decimal::ZERO) || !on_lot(*sz, szd) {
                        self.v.add(
                            "ladder: take-profit size not a positive lot multiple",
                            format!("{} {cmd:?}", self.tag),
                        );
                    }
                    self.tp_cloids.insert(*cloid);
                }
                _ => {}
            }
            if self.timing == StreamTiming::Atomic {
                self.process_now(cmd);
            } else {
                let dl = self.rng.below(5);
                self.push(dl, Ev::Process(cmd));
            }
        }
    }

    fn process_now(&mut self, cmd: ExecCmd) {
        let req = cmd.req_id();
        let faults = self.faults;
        let (result, fills) = self.ex.process(&cmd, &mut self.rng, &faults, self.now);
        if self.trace {
            println!(
                "{:>6} EXCHANGE {cmd:?}\n         -> {result:?} | pos {}",
                self.now, self.ex.position
            );
        }
        for f in fills {
            self.on_truth_fill(&f);
            self.route_fill(f);
        }
        // a reduce-only take-profit never covers more than the position
        let tp_open: Decimal = self
            .ex
            .orders
            .values()
            .filter(|o| self.tp_cloids.contains(&o.cloid))
            .map(|o| o.remaining())
            .sum();
        let position = self.truth_entry - self.truth_tp;
        if tp_open > position {
            self.v.add(
                "ladder: open take-profits exceed the position",
                format!(
                    "{} at {}: take-profits {tp_open} > position {position}",
                    self.tag, self.now
                ),
            );
        }
        let dl = self.rng.below(4);
        if self.rng.chance(faults.dup_result) {
            self.push(dl + 2, Ev::Result(req, result.clone()));
        }
        self.push(dl, Ev::Result(req, result));
    }

    fn on_truth_fill(&mut self, f: &Fill) {
        let c = f.cloid.unwrap();
        if self.entry_cloids.contains(&c) {
            self.truth_entry += f.sz;
            self.stats.entry_fills += 1;
            if px::to_f64(f.sz) * px::to_f64(f.px) < MIN_ORDER_NOTIONAL {
                self.stats.small_fills += 1;
            }
        } else if self.tp_cloids.contains(&c) {
            self.truth_tp += f.sz;
            self.stats.tp_fills += 1;
        }
    }

    fn route_fill(&mut self, f: Fill) {
        if self.timing == StreamTiming::Atomic {
            self.deliver_fill(f);
        } else {
            let dl = self.rng.below(11);
            self.push(dl, Ev::Fill(f));
        }
    }

    fn deliver_fill(&mut self, f: Fill) {
        if self.entry_cloids.contains(&f.cloid.unwrap()) {
            self.delivered_entry += f.sz;
        }
        let cmds = self.ladder.on_fill(&f, self.now);
        if self.trace {
            println!(
                "{:>6} FILL {:?} oid {} {} @ {} -> {cmds:?}",
                self.now,
                f.cloid.map(|c| c.to_hex()),
                f.oid,
                f.sz,
                f.px
            );
        }
        self.handle(cmds, "fill");
    }

    fn deliver_due(&mut self) {
        loop {
            let now = self.now;
            let Some(i) = self
                .queue
                .iter()
                .enumerate()
                .filter(|(_, (t, _, _))| *t <= now)
                .min_by_key(|(_, (t, s, _))| (*t, *s))
                .map(|(i, _)| i)
            else {
                break;
            };
            let (_, _, ev) = self.queue.swap_remove(i);
            match ev {
                Ev::Process(cmd) => self.process_now(cmd),
                Ev::Result(req, result) => {
                    match self.req_kind.get(&req).copied() {
                        Some("cancels")
                            if !matches!(result, ExecResult::Batch(_))
                                && !matches!(result, ExecResult::Canceled) =>
                        {
                            self.stats.cancel_failures += 1
                        }
                        Some("tp") if result.is_transport() => self.stats.tp_transport += 1,
                        Some("batch") if result.is_transport() => self.stats.batch_transport += 1,
                        _ => {}
                    }
                    let shown = if self.trace {
                        format!("{result:?}")
                    } else {
                        String::new()
                    };
                    let cmds = self
                        .ladder
                        .on_exec_result(req, result, Timing::default(), self.now);
                    if self.trace {
                        println!("{:>6} RESULT req {req} {shown} -> {cmds:?}", self.now);
                    }
                    self.handle(cmds, "result");
                }
                Ev::Fill(f) => self.deliver_fill(f),
                Ev::Final(..) | Ev::Print(..) => {}
            }
        }
    }

    fn check_state(&mut self) {
        let claimed = self.ladder.claimed_cloids();
        let ours: Vec<SimOrder> = self
            .ex
            .orders
            .values()
            .filter(|o| self.entry_cloids.contains(&o.cloid) || self.tp_cloids.contains(&o.cloid))
            .cloned()
            .collect();
        for o in &ours {
            if !claimed.contains(&o.cloid) {
                let what = if o.reduce_only {
                    "take-profit"
                } else {
                    "entry"
                };
                self.v.add(
                    "ladder: live order not claimed (orphan)",
                    format!(
                        "{} at {}: {what} oid {} {} @ {}",
                        self.tag,
                        self.now,
                        o.oid,
                        o.remaining(),
                        o.px
                    ),
                );
            }
        }
        let s = self.ladder.snapshot();
        let filled: Decimal = s
            .levels
            .iter()
            .map(|l| Decimal::from_str(&l.filled).unwrap_or_default())
            .sum();
        if self.timing == StreamTiming::Atomic && filled != self.truth_entry {
            self.v.add(
                "ladder: entry fills differ from the exchange",
                format!(
                    "{} at {}: engine {filled} exchange {}",
                    self.tag, self.now, self.truth_entry
                ),
            );
        }
        let nums = [
            s.filled_usd,
            s.realized_usd,
            s.fees_usd,
            s.total_usd,
            s.avg_fill_px.unwrap_or(0.0),
        ];
        if nums.iter().any(|x| !x.is_finite()) {
            self.v.add(
                "ladder: NaN in the snapshot",
                format!("{} {nums:?}", self.tag),
            );
        }
        for t in &s.tps {
            let (sz, f) = (
                Decimal::from_str(&t.sz).unwrap_or_default(),
                Decimal::from_str(&t.filled).unwrap_or_default(),
            );
            if sz < Decimal::ZERO || f < Decimal::ZERO || f > sz {
                self.v.add(
                    "ladder: take-profit with a negative / over-filled size",
                    format!("{} {t:?}", self.tag),
                );
            }
        }
    }

    fn step(&mut self, p_hit: f64) {
        self.now += 50;
        self.ex.ended.clear(); // the ladder has no use for final statuses
        let wick = self.cfg.end_bps * 1.5;
        self.ex.move_market_p(&mut self.rng, wick, 0.04);
        let fills = self.ex.market_fills(&mut self.rng, self.now, p_hit);
        for f in fills {
            self.on_truth_fill(&f);
            self.route_fill(f);
        }
        self.deliver_due();
        let n = self.now;
        if self.rng.chance(0.3) {
            let b = self.ex.l2(true);
            let c = self.ladder.on_book(&b, n);
            self.handle(c, "book");
        }
        if self.rng.chance(0.002) && !self.pulled {
            self.pulled = true;
            self.stats.pulls += 1;
            let c = self.ladder.pull(n);
            self.handle(c, "pull");
        }
        if self.rng.chance(0.0008) && !self.canceled_all {
            self.canceled_all = true;
            self.pulled = true;
            self.stats.cancel_alls += 1;
            let c = self.ladder.cancel_all(n);
            self.handle(c, "cancel_all");
        }
        if self.rng.chance(0.003) {
            let oids: Vec<u64> = self
                .ladder
                .snapshot()
                .levels
                .iter()
                .filter(|l| l.state == OrderState::Resting)
                .filter_map(|l| l.oid)
                .collect();
            if !oids.is_empty() {
                let oid = self.rng.pick(&oids);
                let c = self.ladder.cancel_order(oid, None, n);
                self.handle(c, "cancel_order");
            }
        }
        if self.rng.chance(0.002) {
            let rest = self.ladder.resting_cloids();
            if !rest.is_empty() {
                let cloid = self.rng.pick(&rest);
                let oid = self
                    .ex
                    .orders
                    .values()
                    .find(|o| o.cloid == cloid)
                    .map(|o| o.oid);
                if let Some(oid) = oid {
                    self.ex.take_order(oid);
                    self.stats.gone += 1;
                    let c = self.ladder.on_order_gone(cloid, n);
                    self.handle(c, "gone");
                }
            }
        }
        let c = self.ladder.on_tick(n);
        self.handle(c, "tick");
        self.check_state();
    }

    /// End: the network heals, the entries are pulled (or everything canceled); take-profits
    /// that remain are filled by the market. The ladder must finish and leave nothing behind.
    fn finish(&mut self) {
        self.faults = NO_FAULTS;
        // what a pull requested earlier must have happened by now (a minute of healthy network)
        let pulled_before = self.pulled;
        for _ in 0..1_200 {
            self.now += 50;
            self.deliver_due();
            let c = self.ladder.on_tick(self.now);
            self.handle(c, "final tick");
        }
        if pulled_before {
            let entries_live: Vec<u64> = self
                .ex
                .orders
                .values()
                .filter(|o| self.entry_cloids.contains(&o.cloid))
                .map(|o| o.oid)
                .collect();
            if !entries_live.is_empty() {
                self.v.add(
                    "ladder: entries still resting a minute after PULL (never retried)",
                    format!("{} oids {entries_live:?}", self.tag),
                );
            }
        }
        let use_cancel_all = self.canceled_all || self.rng.chance(0.3);
        let c = if use_cancel_all {
            self.ladder.cancel_all(self.now)
        } else {
            self.ladder.pull(self.now)
        };
        self.pulled = true;
        if use_cancel_all {
            self.canceled_all = true;
        }
        self.handle(c, "final pull");
        for round in 0..400 {
            self.now += 50;
            self.deliver_due();
            if round % 20 == 10 {
                // the market trades through every remaining take-profit
                let ids: Vec<u64> = self
                    .ex
                    .orders
                    .values()
                    .filter(|o| self.tp_cloids.contains(&o.cloid))
                    .map(|o| o.oid)
                    .collect();
                for oid in ids {
                    let Some(o) = self.ex.orders.get(&oid).cloned() else {
                        continue;
                    };
                    let cap = if o.is_buy {
                        (-self.ex.position).max(Decimal::ZERO)
                    } else {
                        self.ex.position.max(Decimal::ZERO)
                    };
                    let take = o.remaining().min(cap);
                    if take > Decimal::ZERO {
                        let f = self.ex.fill_of(oid, take, o.px, self.now, false);
                        self.on_truth_fill(&f);
                        self.route_fill(f);
                    }
                }
            }
            let c = self.ladder.on_tick(self.now);
            self.handle(c, "final tick");
        }
        self.now += 10_000;
        self.deliver_due();
        let c = self.ladder.on_tick(self.now);
        self.handle(c, "final tick");
        self.check_state();
        if !self.ladder.is_terminal() {
            let s = self.ladder.snapshot();
            self.v.add(
                "ladder: stuck - never finishes",
                format!(
                    "{} phase {} after {}; levels {:?}",
                    self.tag,
                    s.phase,
                    if use_cancel_all { "cancel_all" } else { "pull" },
                    s.levels
                        .iter()
                        .map(|l| (l.state, l.filled.clone()))
                        .collect::<Vec<_>>()
                ),
            );
        }
        let filled: Decimal = self
            .ladder
            .snapshot()
            .levels
            .iter()
            .map(|l| Decimal::from_str(&l.filled).unwrap_or_default())
            .sum();
        if filled != self.delivered_entry {
            self.v.add(
                "ladder: entry fills differ from those delivered",
                format!(
                    "{} engine {filled} delivered {}",
                    self.tag, self.delivered_entry
                ),
            );
        }
    }
}

fn run_ladder(
    title: &str,
    timing: StreamTiming,
    faults: Faults,
    episodes: u64,
    steps: u64,
    seed0: u64,
) -> (Violations, u64, String) {
    let mut all = Violations::default();
    let (mut total_steps, mut skipped, mut ran) = (0u64, 0u64, 0u64);
    let mut stats = LadderStats::default();
    let mut e = 0u64;
    while ran < episodes {
        let seed = seed0 ^ (e.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        e += 1;
        let Some(mut sim) = LadderSim::new(seed, timing, faults) else {
            skipped += 1;
            continue;
        };
        ran += 1;
        for _ in 0..steps {
            sim.step(0.08);
            total_steps += 1;
        }
        sim.finish();
        stats.add(&sim.stats);
        all.merge(std::mem::take(&mut sim.v));
    }
    let rep = all.report(
        title,
        total_steps,
        ran,
        &format!("({skipped} configs refused by build_grid)\n    coverage {stats:?}"),
    );
    (all, total_steps, rep)
}

const LADDER_FAULTS: Faults = Faults {
    transport: 0.03,
    rate: 0.03,
    blocked: 0.01,
    other_cancel: 0.0,
    hard_reject: 0.0,
    dup_result: 0.02,
    ext_cancel: 0.0,
};
const HEAVY_FAULTS: Faults = Faults {
    transport: 0.12,
    rate: 0.12,
    blocked: 0.03,
    other_cancel: 0.0,
    hard_reject: 0.0,
    dup_result: 0.03,
    ext_cancel: 0.0,
};

#[test]
fn fuzz_ladder_atomic() {
    let (v, steps, rep) = run_ladder(
        "Ladder / atomic exchange / faults",
        StreamTiming::Atomic,
        LADDER_FAULTS,
        30 * scale(),
        1_000,
        0x1ADD,
    );
    println!("{rep}");
    assert!(steps >= 30_000 * scale(), "{steps}");
    assert_clean(&v, &rep);
}

#[test]
fn fuzz_ladder_racy() {
    let (v, steps, rep) = run_ladder(
        "Ladder / racy exchange (late acks + late fills)",
        StreamTiming::Racy,
        LADDER_FAULTS,
        30 * scale(),
        1_000,
        0x2ADD,
    );
    println!("{rep}");
    assert!(steps >= 30_000 * scale(), "{steps}");
    assert_clean(&v, &rep);
}

#[test]
fn fuzz_ladder_heavy_faults() {
    let (v, steps, rep) = run_ladder(
        "Ladder / racy exchange / heavy faults (12% lost answers, 12% 429)",
        StreamTiming::Racy,
        HEAVY_FAULTS,
        30 * scale(),
        1_000,
        0x4ADD,
    );
    println!("{rep}");
    assert!(steps >= 30_000 * scale(), "{steps}");
    assert_clean(&v, &rep);
}

#[test]
fn fuzz_ladder_clean_network() {
    let (v, steps, rep) = run_ladder(
        "Ladder / racy timing, no faults",
        StreamTiming::Racy,
        NO_FAULTS,
        30 * scale(),
        1_000,
        0x3ADD,
    );
    println!("{rep}");
    assert!(steps >= 30_000 * scale(), "{steps}");
    assert_clean(&v, &rep);
}

struct BracketSim {
    rng: Rng,
    ex: Exchange,
    b: Bracket,
    is_long: bool,
    timing: StreamTiming,
    faults: Faults,
    now: u64,
    queue: Vec<(u64, u64, Ev)>,
    qseq: u64,
    leg_cloids: HashSet<Cloid>,
    v: Violations,
    tag: String,
    disarmed: bool,
    trace: bool,
}

impl BracketSim {
    fn new(seed: u64, timing: StreamTiming, faults: Faults) -> Self {
        let mut rng = Rng(seed);
        let def = MARKETS[rng.below(MARKETS.len() as u64) as usize];
        let ex = Exchange::new(def, &mut rng);
        let is_long = rng.chance(0.5);
        let cfg = BracketConfig {
            stop_pct: Some(rng.pick(&[0.5, 1.0, 2.0, 5.0])),
            stop_px: None,
            tp_pct: if rng.chance(0.5) {
                Some(rng.pick(&[0.5, 1.0, 3.0]))
            } else {
                None
            },
            tp_px: None,
            tp_ladder: Vec::new(),
        };
        let b = Bracket::new(9, ex.spec.clone(), is_long, cfg.clone());
        let tag = format!(
            "seed {seed:#x} {} {} {cfg:?}",
            def.coin,
            if is_long { "LONG" } else { "SHORT" }
        );
        let trace = trace_seed() == Some(seed);
        BracketSim {
            rng,
            ex,
            b,
            is_long,
            timing,
            faults,
            now: 0,
            queue: Vec::new(),
            qseq: 0,
            leg_cloids: HashSet::new(),
            v: Violations::default(),
            tag,
            disarmed: false,
            trace,
        }
    }

    fn push(&mut self, delay_steps: u64, ev: Ev) {
        self.qseq += 1;
        self.queue
            .push((self.now + delay_steps * 50, self.qseq, ev));
    }

    fn handle(&mut self, cmds: Vec<ExecCmd>) {
        let szd = self.ex.def.szd;
        for cmd in cmds {
            if let ExecCmd::PlaceTrigger {
                is_buy,
                trigger_px,
                limit_px,
                sz,
                cloid,
                ..
            } = &cmd
            {
                if *is_buy == self.is_long {
                    self.v.add(
                        "bracket: trigger on the wrong side",
                        format!("{} {cmd:?}", self.tag),
                    );
                }
                if !(*trigger_px > Decimal::ZERO)
                    || !px::is_valid_px(*trigger_px, szd)
                    || !px::is_valid_px(*limit_px, szd)
                {
                    self.v.add(
                        "bracket: trigger / limit price invalid",
                        format!("{} {cmd:?}", self.tag),
                    );
                }
                if !(*sz > Decimal::ZERO) || !on_lot(*sz, szd) {
                    self.v.add(
                        "bracket: trigger size not a positive lot multiple",
                        format!("{} {cmd:?}", self.tag),
                    );
                }
                let pos = self.ex.position.abs();
                if *sz > px::round_sz(self.b.position(), szd).max(pos) {
                    self.v.add(
                        "bracket: stop larger than the position",
                        format!(
                            "{} {sz} vs task {} / exchange {pos}",
                            self.tag,
                            self.b.position()
                        ),
                    );
                }
                self.leg_cloids.insert(*cloid);
                if self.disarmed {
                    self.v.add(
                        "bracket: stop placed after disarm",
                        format!("{} {cmd:?}", self.tag),
                    );
                }
            }
            if self.timing == StreamTiming::Atomic {
                self.process_now(cmd);
            } else {
                let dl = self.rng.below(5);
                self.push(dl, Ev::Process(cmd));
            }
        }
    }

    fn process_now(&mut self, cmd: ExecCmd) {
        let req = cmd.req_id();
        let faults = self.faults;
        let (result, _) = self.ex.process(&cmd, &mut self.rng, &faults, self.now);
        if self.trace {
            let live: Vec<_> = self
                .live_legs()
                .iter()
                .map(|o| (o.trigger.map(|t| t.0), o.sz))
                .collect();
            println!(
                "{:>7} {cmd:?}\n        -> {result:?} | position {} | live legs {live:?}",
                self.now, self.ex.position
            );
        }
        let dl = self.rng.below(4);
        self.push(dl, Ev::Result(req, result));
    }

    fn deliver_due(&mut self) {
        loop {
            let now = self.now;
            let Some(i) = self
                .queue
                .iter()
                .enumerate()
                .filter(|(_, (t, _, _))| *t <= now)
                .min_by_key(|(_, (t, s, _))| (*t, *s))
                .map(|(i, _)| i)
            else {
                break;
            };
            let (_, _, ev) = self.queue.swap_remove(i);
            match ev {
                Ev::Process(cmd) => self.process_now(cmd),
                Ev::Result(req, result) => {
                    let shown = format!("{result:?}");
                    let c = self
                        .b
                        .on_exec_result(req, result, Timing::default(), self.now);
                    if self.tracing() {
                        println!(
                            "{:>7} RESULT req {req} {shown} -> {c:?} | claimed {:?}",
                            self.now,
                            self.b
                                .claimed_cloids()
                                .iter()
                                .map(|c| c.0[15])
                                .collect::<Vec<_>>()
                        );
                    }
                    self.handle(c);
                }
                Ev::Fill(f) => {
                    let c = self.b.on_trigger_fill(&f, self.now);
                    if self.tracing() {
                        println!(
                            "{:>7} TRIGGER FILL cloid#{} {} -> {c:?}",
                            self.now,
                            f.cloid.unwrap().0[15],
                            f.sz
                        );
                    }
                    self.handle(c);
                }
                Ev::Final(..) | Ev::Print(..) => {}
            }
        }
    }

    fn tracing(&self) -> bool {
        self.trace
    }

    fn live_legs(&self) -> Vec<SimOrder> {
        self.ex
            .orders
            .values()
            .filter(|o| self.leg_cloids.contains(&o.cloid))
            .cloned()
            .collect()
    }

    fn step(&mut self) {
        self.now += 50;
        self.ex.ended.clear(); // the bracket has no use for final statuses
        self.ex.move_market(&mut self.rng, 300.0);
        let n = self.now;
        // the task fills (entries mostly, sometimes a take-profit of the task)
        if self.rng.chance(0.03) && !self.disarmed {
            let sz = self.ex.rand_sz(&mut self.rng);
            let entry = self.rng.chance(0.8);
            let is_buy = if entry { self.is_long } else { !self.is_long };
            let held = self.ex.position.abs();
            let sz = if entry { sz } else { sz.min(held) };
            if sz > Decimal::ZERO {
                if is_buy {
                    self.ex.position += sz;
                } else {
                    self.ex.position -= sz;
                }
                let c = self.b.on_task_fill(is_buy, sz, self.ex.bid, n);
                if self.tracing() {
                    println!(
                        "{:>7} TASK FILL {} {sz} @ {} -> {c:?} | position {}",
                        n,
                        if is_buy { "buy" } else { "sell" },
                        self.ex.bid,
                        self.ex.position
                    );
                }
                self.handle(c);
            }
        }
        // the stop or take-profit triggers when the price crosses it
        let mid = self.ex.bid;
        let legs = self.live_legs();
        for leg in legs {
            let Some((trigger, tpsl)) = leg.trigger else {
                continue;
            };
            let fires = match (self.is_long, tpsl) {
                (true, Tpsl::Sl) => mid <= trigger,
                (true, Tpsl::Tp) => mid >= trigger,
                (false, Tpsl::Sl) => mid >= trigger,
                (false, Tpsl::Tp) => mid <= trigger,
            };
            if fires {
                let cap = self.ex.position.abs();
                self.ex.take_order(leg.oid);
                let take = leg.sz.min(cap);
                if take > Decimal::ZERO {
                    if self.is_long {
                        self.ex.position -= take;
                    } else {
                        self.ex.position += take;
                    }
                    let f = Fill {
                        coin: self.ex.def.coin.into(),
                        oid: leg.oid,
                        cloid: Some(leg.cloid),
                        tid: 0,
                        px: mid,
                        sz: take,
                        is_buy: !self.is_long,
                        fee: None,
                        builder_fee: None,
                        fee_base: None,
                        crossed: true,
                        time_ms: n,
                    };
                    if self.timing == StreamTiming::Atomic {
                        let c = self.b.on_trigger_fill(&f, n);
                        self.handle(c);
                    } else {
                        let dl = self.rng.below(6);
                        self.push(dl, Ev::Fill(f));
                    }
                }
            }
        }
        self.deliver_due();
        if self.rng.chance(0.01) {
            let signed = self.ex.position;
            let c = self
                .b
                .on_account_position(signed, px::to_f64(self.ex.bid), n);
            self.handle(c);
        }
        if self.rng.chance(0.004) {
            let cfg = BracketConfig {
                stop_pct: Some(self.rng.pick(&[0.5, 1.0, 2.0, 5.0])),
                stop_px: None,
                tp_pct: if self.rng.chance(0.5) {
                    Some(1.0)
                } else {
                    None
                },
                tp_px: None,
                tp_ladder: Vec::new(),
            };
            self.disarmed = false;
            let shown = format!("{cfg:?}");
            let c = self.b.set_config(cfg, n);
            if self.tracing() {
                println!("{:>7} SET CONFIG {shown} -> {c:?}", n);
            }
            self.handle(c);
        }
        if self.rng.chance(0.002) {
            let rest = self.b.resting_cloids();
            if let Some(cloid) = rest.first().copied() {
                if let Some(oid) = self
                    .ex
                    .orders
                    .values()
                    .find(|o| o.cloid == cloid)
                    .map(|o| o.oid)
                {
                    self.ex.take_order(oid);
                    let c = self.b.on_order_gone(cloid, n);
                    self.handle(c);
                }
            }
        }
        let c = self.b.on_tick(n);
        self.handle(c);
        // always: every live leg is claimed
        let claimed = self.b.claimed_cloids();
        for o in self.live_legs() {
            if !claimed.contains(&o.cloid) {
                if self.tracing() {
                    println!(
                        "{:>7} ORPHAN cloid#{} {:?} {}",
                        self.now, o.cloid.0[15], o.trigger, o.sz
                    );
                }
                self.v.add(
                    "bracket: live trigger order not claimed (orphan)",
                    format!(
                        "{} at {}: {:?}",
                        self.tag,
                        self.now,
                        (o.oid, o.trigger, o.sz)
                    ),
                );
            }
        }
    }

    /// Quiet period with a healthy network: the stops on the exchange must match the position.
    fn settle_and_check(&mut self) {
        let saved = self.faults;
        self.faults = NO_FAULTS;
        for _ in 0..200 {
            self.now += 50;
            self.deliver_due();
            let c = self.b.on_tick(self.now);
            self.handle(c);
        }
        self.now += 10_000;
        self.deliver_due();
        let c = self.b.on_tick(self.now);
        self.handle(c);
        for _ in 0..100 {
            self.now += 50;
            self.deliver_due();
            let c = self.b.on_tick(self.now);
            self.handle(c);
        }
        let szd = self.ex.def.szd;
        let protected = px::round_sz(
            px::to_f64(self.b.position())
                .max(0.0)
                .to_string()
                .parse::<Decimal>()
                .unwrap_or_default(),
            szd,
        );
        let sls: Vec<SimOrder> = self
            .live_legs()
            .into_iter()
            .filter(|o| matches!(o.trigger, Some((_, Tpsl::Sl))))
            .collect();
        let snapshot = self.b.snapshot();
        let protected_now = Decimal::from_str(&snapshot.position).unwrap_or_default();
        if protected_now > Decimal::ZERO && snapshot.status != "disarmed" {
            if sls.len() != 1 {
                self.v.add(
                    "bracket: not exactly one stop on the exchange after a quiet period",
                    format!("{} protected {protected_now} ({protected}), live stops {:?}, engine status {}", self.tag, sls.iter().map(|o| (o.trigger.map(|t| t.0), o.sz)).collect::<Vec<_>>(), snapshot.status),
                );
            } else if sls[0].sz != px::round_sz(protected_now, szd) {
                self.v.add(
                    "bracket: stop size differs from the position after a quiet period",
                    format!("{} stop {} position {protected_now}", self.tag, sls[0].sz),
                );
            }
        }
        if self.b.sl_armed() && sls.is_empty() {
            self.v.add(
                "bracket: engine reports an armed stop that is not on the exchange",
                format!("{} status {}", self.tag, snapshot.status),
            );
        }
        if protected_now.is_zero() && !self.live_legs().is_empty() {
            self.v.add(
                "bracket: legs left on the exchange with nothing to protect",
                format!(
                    "{} {:?}",
                    self.tag,
                    self.live_legs()
                        .iter()
                        .map(|o| o.trigger)
                        .collect::<Vec<_>>()
                ),
            );
        }
        self.faults = saved;
    }
}

fn run_bracket(
    title: &str,
    timing: StreamTiming,
    faults: Faults,
    episodes: u64,
    steps: u64,
    seed0: u64,
) -> (Violations, u64, String) {
    let mut all = Violations::default();
    let mut total = 0;
    let first = first_episode();
    for e in first..first + episodes {
        let seed = seed0 ^ (e.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let mut sim = BracketSim::new(seed, timing, faults);
        for i in 0..steps {
            sim.step();
            total += 1;
            if i % 500 == 499 {
                sim.settle_and_check();
            }
        }
        sim.settle_and_check();
        all.merge(std::mem::take(&mut sim.v));
    }
    let rep = all.report(title, total, episodes, "");
    (all, total, rep)
}

const BRACKET_FAULTS: Faults = Faults {
    transport: 0.03,
    rate: 0.04,
    blocked: 0.01,
    other_cancel: 0.0,
    hard_reject: 0.0,
    dup_result: 0.0,
    ext_cancel: 0.0,
};

#[test]
fn fuzz_bracket_faults() {
    let (v, steps, rep) = run_bracket(
        "Bracket / racy / faults",
        StreamTiming::Racy,
        BRACKET_FAULTS,
        30 * scale(),
        1_000,
        0xB2AC,
    );
    println!("{rep}");
    assert!(steps >= 30_000 * scale(), "{steps}");
    assert_clean(&v, &rep);
}

/// One episode of `fuzz_bracket_faults` by its seed, as a plain test: any violation fails it.
fn replay_bracket_faults(seed: u64) {
    let mut sim = BracketSim::new(seed, StreamTiming::Racy, BRACKET_FAULTS);
    for i in 0..1_000 {
        sim.step();
        if i % 500 == 499 {
            sim.settle_and_check();
        }
    }
    sim.settle_and_check();
    let rep = sim.v.report(&sim.tag, 1_000, 1, "");
    assert_clean(&sim.v, &rep);
}

/// A take-profit left on the exchange after the position was gone (found at `FUZZ_SCALE=1000`):
/// a cancel that overtook its placement said "never placed" after the second cancel got no answer.
#[test]
fn bracket_seed_1c23f74e2fb15321_leaves_no_take_profit_behind() {
    replay_bracket_faults(0x1c23_f74e_2fb1_5321);
}

/// A second stop, 100 times the position, left next to the real one: the placement's answer was
/// lost, and the cancel that had overtaken it said "never placed" (found at `FUZZ_SCALE=1000`).
#[test]
fn bracket_seed_2fb926614bbf9db8_leaves_one_stop_of_the_position_size() {
    replay_bracket_faults(0x2fb9_2661_4bbf_9db8);
}

#[test]
fn fuzz_bracket_clean_network() {
    let (v, steps, rep) = run_bracket(
        "Bracket / racy timing, no faults",
        StreamTiming::Racy,
        NO_FAULTS,
        30 * scale(),
        1_000,
        0xB3AC,
    );
    println!("{rep}");
    assert!(steps >= 30_000 * scale(), "{steps}");
    assert_clean(&v, &rep);
}
