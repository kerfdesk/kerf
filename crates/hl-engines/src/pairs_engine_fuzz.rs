// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Randomized invariant test: the pairs engine against a simulated exchange that drives both legs.
//!
//! The exchange rests post-only orders, re-prices them, picks them off when the book moves
//! through them and fills them passively in random pieces. IOCs sweep the book with partial fills
//! or find no liquidity. Reduce-only is enforced (resting reduce-only orders are silently
//! canceled once they can no longer reduce) and so is the $10 minimum. Answers may be rate limits,
//! local refusals or lost (executed or not, 1.5-15 s late). Fills arrive before or after the
//! order's answer. User-stream outages hold books and fills, and the host pauses the pair after
//! 5 s like its stale-data guard. In a fifth of the spreads the person closes a leg, or a part of one, by hand; the pair
//! must count it, and not open it again. Random user actions: close (default, taker, maker), pause /
//! resume, funding and oracle readings. Every episode ends with a close and a drain.
//!
//! Environment: FUZZ_STEPS (default 25,000), FUZZ_SEED, FUZZ_LATE_FILLS_ONLY (fills of an order
//! whose answer is lost arrive only after that answer), FUZZ_STRICT (leg-A overfills by the maker
//! chase fail the test too), FUZZ_HANDS (the person trades by hand in every spread), FUZZ_REPLAY=<seed>
//! (one episode with a full trace).
//!
//! The exchange also knows spot legs (no reduce-only, sells within the balance, a buy's fee kept
//! in the token) and refused hedges (hard refusals, no liquidity for them, a book without a bid,
//! hedges held back locally, spot sales refused): the Cash & Carry episodes, in `carry_fuzz.rs`,
//! turn those on.

use super::*;
use std::collections::BTreeMap;

#[path = "carry_fuzz.rs"]
mod carry;

struct FzRng(u64);

impl FzRng {
    fn u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn f(&mut self) -> f64 {
        (self.u64() >> 11) as f64 / (1u64 << 53) as f64
    }
    fn chance(&mut self, p: f64) -> bool {
        self.f() < p
    }
    fn range(&mut self, lo: u64, hi: u64) -> u64 {
        if hi <= lo {
            lo
        } else {
            lo + self.u64() % (hi - lo + 1)
        }
    }
    fn uni(&mut self, lo: f64, hi: f64) -> f64 {
        lo + (hi - lo) * self.f()
    }
}

#[derive(Clone, Copy, Default)]
struct FzEnv {
    late_fills_only: bool,
    strict: bool,
    replay: bool,
}

#[derive(Default)]
struct FzStats {
    steps: u64,
    calls: u64,
    episodes: u64,
    refused: u64,
    closed: u64,
    failed: u64,
    stuck: u64,
    transports: u64,
    iocs: u64,
    alos: u64,
    hedges: u64,
    recloses: u64,
    late_fills_after_close: u64,
    chase_overfills: u64,
    /// trades of the person's own, by the state the pair was in; how many of them took from it; orders of the pair
    /// that closed something of the person's before the pair could know
    by_hand: [u64; 6],
    told: u64,
    raced: u64,
    /// carry: episodes that ended with FLATTEN ALL keeping the spot
    kept_spot: u64,
    /// carry: spot sells the exchange refused for want of balance
    balance_refusals: u64,
    /// carry: episodes that ended Reverted, unwinds that failed, hedges refused for good by the
    /// exchange, windows without a bid (perp or spot), windows with hedges held back
    reverted: u64,
    unwind_failures: u64,
    hedge_refusals: u64,
    no_bid_windows: u64,
    blocked_windows: u64,
    violations: BTreeMap<&'static str, (u64, String)>,
    seeds: BTreeMap<&'static str, Vec<u64>>,
}

impl FzStats {
    fn bad(&mut self, kind: &'static str, detail: String) {
        let entry = self.violations.entry(kind).or_insert((0, detail));
        entry.0 += 1;
    }
    /// Per-episode statistics: each kind counts once per episode.
    fn once(&mut self, kind: &'static str, detail: String) {
        self.violations.entry(kind).or_insert((1, detail));
    }
}

#[derive(Clone, Debug)]
struct FzOrder {
    leg: usize,
    cloid: crate::Cloid,
    oid: u64,
    is_buy: bool,
    px: Decimal,
    rem: Decimal,
    reduce_only: bool,
}

enum FzMsg {
    Result(u64, ExecResult),
    Fill(Fill),
    /// a trade of the person's own, and what the account held after it
    Hand(Fill, Decimal),
}

impl FzMsg {
    /// Something the fill stream brings.
    fn streamed(&self) -> Option<&Fill> {
        match self {
            FzMsg::Fill(fill) | FzMsg::Hand(fill, _) => Some(fill),
            FzMsg::Result(..) => None,
        }
    }
}

struct FzEx {
    rng: FzRng,
    env: FzEnv,
    now: u64,
    coin: [String; 2],
    szd: [u32; 2],
    grid: [px::Grid; 2],
    /// Spot legs: no reduce-only orders, a sell only within the free balance, and a buy pays its
    /// fee in the token bought (at the `fee_rates` of the leg: maker, taker).
    spot: [bool; 2],
    fee_rates: [(f64, f64); 2],
    mid: [f64; 2],
    half_bps: [f64; 2],
    book: [L2Book; 2],
    /// the account's position; a spot leg's is its balance, net of fees paid in the token
    pos: [Decimal; 2],
    /// everything bought on each leg, before fees
    bought: [Decimal; 2],
    /// what the fees of spot buys took out of the tokens bought
    fee_kept: [Decimal; 2],
    balance_refusals: u64,
    /// Refused hedges (carry episodes; all off otherwise). A hedge is the only perp order that is
    /// not reduce-only: refused for good with `p_hedge_refuse`, no liquidity for it with
    /// `p_hedge_dry`, held back by a local refusal until `hedge_blocked_until`; the book of leg
    /// `no_bid_leg` (mostly the perp, now and then the spot) has no bid until `no_bid_until`.
    /// Windows of both start in the episode at the `p_*_window` rate per step. IOC spot sells are
    /// refused with `p_spot_sell_refuse`.
    p_hedge_refuse: f64,
    p_hedge_dry: f64,
    p_blocked_window: f64,
    hedge_blocked_until: u64,
    p_no_bid_window: f64,
    no_bid_until: u64,
    no_bid_leg: usize,
    p_spot_sell_refuse: f64,
    hedge_refusals: u64,
    no_bid_windows: u64,
    blocked_windows: u64,
    resting: Vec<FzOrder>,
    queue: Vec<(u64, u64, FzMsg)>,
    seq: u64,
    next_oid: u64,
    next_tid: u64,
    outage_until: u64,
    wm: u64,
    p_transport: f64,
    p_noliq: f64,
    /// The person trades the pair's markets too (spread episodes, see `Fz::trade_by_hand`). `own`: what is the pair's of
    /// the account, by the exchange's order of the trades; `opens`: whether a leg opens with a buy; the stream then
    /// keeps that order (`stream_at`), as the exchange's does. `hand_told`: when the pair last heard of such a trade.
    /// `raced`: the pair closed something of the person's before it could know; `stole`: when it could.
    hands: bool,
    own: [Decimal; 2],
    /// what the pair opened of a leg in all, and what the person's trades took of it, by the exchange's order
    opened: [Decimal; 2],
    took: [Decimal; 2],
    opens: [bool; 2],
    stream_at: u64,
    hand_told: [u64; 2],
    /// fills of a leg that are due and not handed to the pair yet
    coming: [u32; 2],
    raced: u64,
    stole: Option<String>,
    /// what a leg was worth at its best price when the pair left it as dust
    dust_usd: [Option<f64>; 2],
    /// what each order filled in all, for `orderStatus`
    filled_by: std::collections::HashMap<crate::Cloid, Decimal>,
    transports: u64,
    iocs: u64,
    alos: u64,
}

impl FzEx {
    fn leg(&self, coin: &str) -> usize {
        if coin == self.coin[0] {
            0
        } else {
            1
        }
    }

    fn make_book(&mut self, leg: usize, one_sided: bool) -> L2Book {
        let (szd, grid) = (self.szd[leg], self.grid[leg]);
        let mid = px::from_f64(self.mid[leg]);
        let half = px::from_f64(self.mid[leg] * self.half_bps[leg] / 10_000.0);
        let mut bid = px::round_px(mid - half, grid, Round::Down);
        let mut ask = px::round_px(mid + half, grid, Round::Up);
        if bid <= Decimal::ZERO {
            bid = px::tick_at(mid, grid);
        }
        if ask <= bid {
            ask = px::step_px(bid, 1, grid);
        }
        let mut bids = Vec::new();
        let mut asks = Vec::new();
        for (i, usd) in [800.0, 4_000.0, 20_000.0].iter().enumerate() {
            let size = |rng: &mut FzRng| {
                px::round_sz(px::from_f64(usd * rng.uni(0.2, 1.8) / to_f64(mid)), szd)
                    .max(px::lot(szd))
            };
            bids.push(hl_core::book::Level {
                px: bid,
                sz: size(&mut self.rng),
                n: 1,
            });
            asks.push(hl_core::book::Level {
                px: ask,
                sz: size(&mut self.rng),
                n: 1,
            });
            bid = px::step_px(bid, -(1 + i as i32), grid);
            ask = px::step_px(ask, 1 + i as i32, grid);
            if bid <= Decimal::ZERO {
                break;
            }
        }
        if one_sided {
            if self.rng.chance(0.5) {
                bids.clear();
            } else {
                asks.clear();
            }
        }
        if leg == self.no_bid_leg && self.now < self.no_bid_until {
            bids.clear();
        }
        let book = L2Book {
            coin: self.coin[leg].clone(),
            time_ms: self.now,
            bids,
            asks,
        };
        self.book[leg] = book.clone();
        book
    }

    fn walk(&mut self, leg: usize) {
        let step = if self.rng.chance(0.03) {
            self.rng.uni(-0.012, 0.012)
        } else {
            self.rng.uni(-0.0015, 0.0015)
        };
        self.mid[leg] *= 1.0 + step;
        self.half_bps[leg] = (self.half_bps[leg] * self.rng.uni(0.8, 1.25)).clamp(0.5, 40.0);
    }

    fn push(&mut self, at: u64, msg: FzMsg) {
        self.seq += 1;
        self.queue.push((at, self.seq, msg));
    }

    fn answer(&mut self, req_id: u64, result: ExecResult) {
        let at = self.now + self.rng.range(5, 250);
        self.push(at, FzMsg::Result(req_id, result));
    }

    fn lost_answer(&mut self, req_id: u64) -> u64 {
        self.transports += 1;
        let at = self.now + self.rng.range(1_500, 15_000);
        self.push(
            at,
            FzMsg::Result(req_id, ExecResult::transport("operation timed out")),
        );
        at
    }

    /// Streams a fill that just happened. A spot buy pays its fee in the token bought, at the
    /// schedule's rate: it leaves the balance now, and the fill reports it in the token and in
    /// dollars, in dollars only, or not at all (the engine then assumes that same rate).
    #[allow(clippy::too_many_arguments)]
    fn stream_fill(
        &mut self,
        leg: usize,
        oid: u64,
        cloid: crate::Cloid,
        at_px: Decimal,
        sz: Decimal,
        is_buy: bool,
        crossed: bool,
    ) {
        self.next_tid += 1;
        *self.filled_by.entry(cloid).or_default() += sz;
        let notional = to_f64(at_px) * to_f64(sz);
        let (fee, fee_base) = if self.spot[leg] && is_buy {
            let (maker, taker) = self.fee_rates[leg];
            let in_kind = (sz * px::from_f64(if crossed { taker } else { maker })).round_dp(FEE_DP);
            self.pos[leg] -= in_kind;
            self.fee_kept[leg] += in_kind;
            let usd = to_f64(in_kind) * to_f64(at_px);
            match self.rng.range(0, 2) {
                0 => (Some(usd), Some(in_kind)),
                1 => (Some(usd), None),
                _ => (None, None),
            }
        } else {
            (
                if self.rng.chance(0.5) {
                    Some(notional * 0.0003)
                } else {
                    None
                },
                None,
            )
        };
        let fill = Fill {
            coin: self.coin[leg].clone(),
            oid,
            cloid: Some(cloid),
            tid: self.next_tid,
            px: at_px,
            sz,
            is_buy,
            fee,
            builder_fee: None,
            fee_base,
            crossed,
            time_ms: self.now,
        };
        self.stream(FzMsg::Fill(fill));
    }

    fn stream(&mut self, msg: FzMsg) {
        let mut at = self.now.max(self.outage_until) + self.rng.range(3, 120);
        if self.hands {
            at = at.max(self.stream_at);
            self.stream_at = at;
        }
        self.push(at, msg);
    }

    /// What is the pair's on a leg.
    fn held(&self, leg: usize) -> Decimal {
        if self.hands {
            self.own[leg]
        } else {
            self.pos[leg]
        }
    }

    /// A trade of the person's own. What it leaves on the account is all the pair can still have there.
    fn hand(&mut self, leg: usize, is_buy: bool, sz: Decimal) {
        self.pos[leg] += if is_buy { sz } else { -sz };
        let after = self.pos[leg];
        let had = self.own[leg];
        self.own[leg] = if self.opens[leg] {
            self.own[leg].min(after.max(Decimal::ZERO))
        } else {
            self.own[leg].max(after.min(Decimal::ZERO))
        };
        self.took[leg] += (had - self.own[leg]).abs();
        self.drop_unreducing(leg);
        self.next_tid += 1;
        let fill = Fill {
            coin: self.coin[leg].clone(),
            oid: 0,
            cloid: None,
            tid: self.next_tid,
            px: px::round_px(px::from_f64(self.mid[leg]), self.grid[leg], Round::Down),
            sz,
            is_buy,
            fee: None,
            builder_fee: None,
            fee_base: None,
            crossed: true,
            time_ms: self.now,
        };
        self.stream(FzMsg::Hand(fill, after));
    }

    /// Books a trade of the pair on its own part, and says so when it closed more than that: something of the
    /// person's. An order sent before the pair could know may do that, one sent after may not.
    fn trade_own(&mut self, leg: usize, is_buy: bool, sz: Decimal, passive: bool) {
        if !self.hands {
            return;
        }
        let had = self.own[leg].abs();
        self.own[leg] += if is_buy { sz } else { -sz };
        if is_buy == self.opens[leg] {
            self.opened[leg] += sz;
            return;
        }
        if sz <= had {
            return;
        }
        self.own[leg] = Decimal::ZERO;
        let untold = self.coming[leg] > 0
            || self
                .queue
                .iter()
                .any(|(_, _, m)| m.streamed().is_some_and(|f| f.coin == self.coin[leg]));
        // the cancel of a passive order may be lost on its way, and asked for again
        if untold || (passive && self.now < self.hand_told[leg] + 40_000) {
            self.raced += 1;
        } else if self.stole.is_none() {
            self.stole = Some(format!(
                "leg {leg}: closed {sz}, of its own there was {had}"
            ));
        }
    }

    fn reducible(&self, leg: usize, is_buy: bool) -> Decimal {
        let pos = self.pos[leg];
        if (is_buy && pos < Decimal::ZERO) || (!is_buy && pos > Decimal::ZERO) {
            pos.abs()
        } else {
            Decimal::ZERO
        }
    }

    /// What a spot leg can still sell: its balance less what its resting sells hold (`except` an
    /// order being replaced).
    fn spot_free(&self, leg: usize, except: Option<u64>) -> Decimal {
        let held: Decimal = self
            .resting
            .iter()
            .filter(|o| o.leg == leg && !o.is_buy && Some(o.oid) != except)
            .map(|o| o.rem)
            .sum();
        self.pos[leg] - held
    }

    fn trade(&mut self, leg: usize, is_buy: bool, sz: Decimal) {
        if is_buy {
            self.bought[leg] += sz;
        }
        self.pos[leg] += if is_buy { sz } else { -sz };
        self.drop_unreducing(leg);
    }

    /// The exchange cancels resting reduce-only orders that can no longer reduce.
    fn drop_unreducing(&mut self, leg: usize) {
        let pos = self.pos[leg];
        self.resting.retain(|o| {
            !(o.leg == leg
                && o.reduce_only
                && !((o.is_buy && pos < Decimal::ZERO) || (!o.is_buy && pos > Decimal::ZERO)))
        });
    }

    fn fill_resting(&mut self, oid: u64, want: Decimal) {
        let Some(i) = self.resting.iter().position(|o| o.oid == oid) else {
            return;
        };
        let order = self.resting[i].clone();
        let mut take = want.min(order.rem);
        if order.reduce_only {
            take = take.min(self.reducible(order.leg, order.is_buy));
        }
        if take.is_zero() {
            self.resting.remove(i);
            return;
        }
        if take >= order.rem {
            self.resting.remove(i);
        } else {
            self.resting[i].rem -= take;
        }
        self.trade(order.leg, order.is_buy, take);
        self.trade_own(order.leg, order.is_buy, take, true);
        self.stream_fill(
            order.leg,
            order.oid,
            order.cloid,
            order.px,
            take,
            order.is_buy,
            false,
        );
    }

    /// Resting orders the new book has traded through are filled in full.
    fn sweep_crossed(&mut self, leg: usize) {
        let oids: Vec<u64> = self
            .resting
            .iter()
            .filter(|o| o.leg == leg)
            .map(|o| o.oid)
            .collect();
        for oid in oids {
            let Some(order) = self.resting.iter().find(|o| o.oid == oid).cloned() else {
                continue;
            };
            let book = &self.book[leg];
            let through = if order.is_buy {
                book.best_ask().is_some_and(|l| l.px <= order.px)
            } else {
                book.best_bid().is_some_and(|l| l.px >= order.px)
            };
            if through {
                self.fill_resting(oid, order.rem);
            }
        }
    }

    fn passive_fills(&mut self) {
        let oids: Vec<u64> = self.resting.iter().map(|o| o.oid).collect();
        for oid in oids {
            let Some(order) = self.resting.iter().find(|o| o.oid == oid).cloned() else {
                continue;
            };
            let book = &self.book[order.leg];
            let at_touch = if order.is_buy {
                book.best_bid().is_some_and(|l| order.px >= l.px)
            } else {
                book.best_ask().is_some_and(|l| order.px <= l.px)
            };
            if self.rng.chance(if at_touch { 0.05 } else { 0.008 }) {
                let szd = self.szd[order.leg];
                let want = if self.rng.chance(0.35) {
                    order.rem
                } else {
                    px::round_sz(order.rem * px::from_f64(self.rng.uni(0.05, 0.95)), szd)
                        .max(px::lot(szd))
                };
                self.fill_resting(oid, want);
            }
        }
    }

    fn crosses(&self, leg: usize, is_buy: bool, at_px: Decimal) -> bool {
        let book = &self.book[leg];
        if is_buy {
            book.best_ask().is_some_and(|l| at_px >= l.px)
        } else {
            book.best_bid().is_some_and(|l| at_px <= l.px)
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn place(
        &mut self,
        leg: usize,
        is_buy: bool,
        limit: Decimal,
        sz: Decimal,
        tif: Tif,
        reduce_only: bool,
        cloid: crate::Cloid,
    ) -> ExecResult {
        if reduce_only && self.spot[leg] {
            return ExecResult::rejected("Reduce only orders are not supported on spot.");
        }
        let reducible = self.reducible(leg, is_buy);
        if reduce_only && reducible.is_zero() {
            return ExecResult::rejected("Reduce only order would increase position.");
        }
        // as on Hyperliquid: a reduce-only order that closes the whole perp position may be
        // worth less than $10
        let closes_all = reduce_only && sz >= reducible;
        if to_f64(sz) * to_f64(limit) < MIN_ORDER_NOTIONAL && !closes_all {
            return ExecResult::rejected("Order must have minimum value of $10.");
        }
        if self.spot[leg] && !is_buy && sz > self.spot_free(leg, None) {
            self.balance_refusals += 1;
            return ExecResult::rejected("Insufficient spot balance.");
        }
        let hedge = leg == 1 && !reduce_only;
        if hedge && self.p_hedge_refuse > 0.0 && self.rng.chance(self.p_hedge_refuse) {
            self.hedge_refusals += 1;
            let refusals = [
                "Insufficient margin to place order. asset=159",
                "Order has invalid size.",
                "Asset 159 is not tradable right now.",
            ];
            return ExecResult::rejected(refusals[self.rng.range(0, 2) as usize]);
        }
        if self.spot[leg]
            && !is_buy
            && tif == Tif::Ioc
            && self.p_spot_sell_refuse > 0.0
            && self.rng.chance(self.p_spot_sell_refuse)
        {
            return ExecResult::rejected("Spot trading is halted for this pair.");
        }
        if tif == Tif::Alo {
            self.alos += 1;
            if self.crosses(leg, is_buy, limit) {
                return ExecResult::rejected(
                    "Post only order would have immediately matched, bbo was 1@2.",
                );
            }
            self.next_oid += 1;
            self.resting.push(FzOrder {
                leg,
                cloid,
                oid: self.next_oid,
                is_buy,
                px: limit,
                rem: sz,
                reduce_only,
            });
            return ExecResult::Resting { oid: self.next_oid };
        }
        self.iocs += 1;
        let book = self.book[leg].clone();
        let sweep = book.sweep(is_buy, sz, Some(limit));
        let mut take = sweep.filled;
        let r = self.rng.f();
        if r < self.p_noliq {
            take = Decimal::ZERO;
        } else if r < self.p_noliq + 0.18 {
            take = px::round_sz(take * px::from_f64(self.rng.uni(0.1, 0.95)), self.szd[leg]);
        }
        if hedge && self.p_hedge_dry > 0.0 && self.rng.chance(self.p_hedge_dry) {
            take = Decimal::ZERO;
        }
        if reduce_only {
            take = take.min(reducible);
        }
        if take.is_zero() {
            return ExecResult::rejected(
                "Order could not immediately match against any resting orders.",
            );
        }
        let avg = if sweep.filled > Decimal::ZERO {
            (sweep.notional / sweep.filled).round_dp(8)
        } else {
            limit
        };
        self.next_oid += 1;
        let oid = self.next_oid;
        self.trade(leg, is_buy, take);
        self.trade_own(leg, is_buy, take, false);
        let first = px::round_sz(take * px::from_f64(self.rng.uni(0.2, 0.8)), self.szd[leg]);
        if self.rng.chance(0.4) && first > Decimal::ZERO && first < take {
            self.stream_fill(leg, oid, cloid, avg, first, is_buy, true);
            self.stream_fill(leg, oid, cloid, avg, take - first, is_buy, true);
        } else {
            self.stream_fill(leg, oid, cloid, avg, take, is_buy, true);
        }
        ExecResult::Filled {
            oid,
            total_sz: take,
            avg_px: avg,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn modify(
        &mut self,
        leg: usize,
        oid: u64,
        is_buy: bool,
        limit: Decimal,
        sz: Decimal,
        reduce_only: bool,
        cloid: crate::Cloid,
    ) -> ExecResult {
        let Some(i) = self.resting.iter().position(|o| o.oid == oid) else {
            return ExecResult::rejected("Cannot modify canceled or filled order");
        };
        if self.crosses(leg, is_buy, limit) {
            // Whether the original survives a rejected replacement is unspecified: both happen.
            if self.rng.chance(0.5) {
                self.resting.remove(i);
            }
            return ExecResult::rejected(
                "Post only order would have immediately matched, bbo was 1@2.",
            );
        }
        if reduce_only && (self.spot[leg] || self.reducible(leg, is_buy).is_zero()) {
            return ExecResult::rejected("Reduce only order would increase position.");
        }
        if to_f64(sz) * to_f64(limit) < MIN_ORDER_NOTIONAL {
            return ExecResult::rejected("Order must have minimum value of $10.");
        }
        if self.spot[leg] && !is_buy && sz > self.spot_free(leg, Some(oid)) {
            self.balance_refusals += 1;
            return ExecResult::rejected("Insufficient spot balance.");
        }
        self.resting.remove(i);
        self.next_oid += 1;
        self.resting.push(FzOrder {
            leg,
            cloid,
            oid: self.next_oid,
            is_buy,
            px: limit,
            rem: sz,
            reduce_only,
        });
        ExecResult::Resting { oid: self.next_oid }
    }

    fn cancel_where(&mut self, matches: impl Fn(&FzOrder) -> bool) -> ExecResult {
        match self.resting.iter().position(matches) {
            Some(i) => {
                self.resting.remove(i);
                ExecResult::Canceled
            }
            None => ExecResult::rejected("Order was never placed, already canceled, or filled."),
        }
    }

    fn exec(&mut self, cmd: ExecCmd, st: &mut FzStats) {
        let req_id = cmd.req_id();
        let hedge =
            matches!(&cmd, ExecCmd::Place { coin, reduce_only: false, .. } if self.leg(coin) == 1);
        if hedge && self.now < self.hedge_blocked_until {
            self.answer(
                req_id,
                ExecResult::blocked("HIP-3 Guard: market is reduce-only"),
            );
            return;
        }
        if self.rng.chance(0.015) {
            self.answer(
                req_id,
                ExecResult::Rejected {
                    kind: RejectKind::RateLimited,
                    message: "HTTP 429: rate limited".into(),
                },
            );
            return;
        }
        if self.rng.chance(0.005) {
            self.answer(req_id, ExecResult::blocked("refused locally"));
            return;
        }
        let lost = self.rng.chance(self.p_transport);
        let executes = !lost || self.rng.chance(0.5);
        let seq_before = self.seq;
        let result = executes.then(|| match cmd {
            ExecCmd::Place {
                coin,
                is_buy,
                px: limit,
                sz,
                tif,
                reduce_only,
                cloid,
                ..
            } => {
                let leg = self.leg(&coin);
                self.place(leg, is_buy, limit, sz, tif, reduce_only, cloid)
            }
            ExecCmd::Modify {
                coin,
                oid,
                is_buy,
                px: limit,
                sz,
                reduce_only,
                cloid,
                ..
            } => {
                let leg = self.leg(&coin);
                self.modify(leg, oid, is_buy, limit, sz, reduce_only, cloid)
            }
            ExecCmd::Cancel { oid, .. } => self.cancel_where(|o| o.oid == oid),
            ExecCmd::CancelByCloid { cloid, .. } => self.cancel_where(|o| o.cloid == cloid),
            other => {
                st.bad("unexpected command kind", format!("{other:?}"));
                ExecResult::rejected("unsupported")
            }
        });
        if lost {
            let at = self.lost_answer(req_id);
            if self.env.late_fills_only {
                for item in self.queue.iter_mut() {
                    if item.1 > seq_before && matches!(item.2, FzMsg::Fill(..)) {
                        item.0 = item.0.max(at + 1);
                    }
                }
            }
        } else if let Some(result) = result {
            self.answer(req_id, result);
        }
    }

    fn due(&mut self) -> Vec<FzMsg> {
        let now = self.now;
        let outage = now < self.outage_until;
        let mut due = Vec::new();
        let mut keep = Vec::new();
        for item in self.queue.drain(..) {
            let held = outage && item.2.streamed().is_some();
            if item.0 <= now && !held {
                due.push(item);
            } else {
                keep.push(item);
            }
        }
        self.queue = keep;
        due.sort_by_key(|(at, seq, _)| (*at, *seq));
        due.into_iter().map(|(_, _, m)| m).collect()
    }

    /// The fill stream is complete up to here (frozen during an outage, like the host's).
    fn watermark(&mut self) -> u64 {
        if self.now < self.outage_until {
            return self.wm;
        }
        let oldest = self
            .queue
            .iter()
            .filter_map(|(_, _, m)| m.streamed().map(|fill| fill.time_ms))
            .min();
        let mut wm = self.now.saturating_sub(1_500);
        if let Some(gen) = oldest {
            wm = wm.min(gen.saturating_sub(1));
        }
        self.wm = self.wm.max(wm);
        self.wm
    }
}

struct Fz {
    ex: FzEx,
    p: PairsEngine,
    st: FzStats,
    closed_before: bool,
    terminal_before: bool,
    trace: VecDeque<String>,
    seed: u64,
    user_paused: bool,
    host_paused: bool,
    outage_started: u64,
    /// what the carry checks remember between engine calls
    watch: carry::Watch,
}

impl Fz {
    fn note(&mut self, line: String) {
        if !self.ex.env.replay && self.trace.len() >= 40 {
            self.trace.pop_front();
        }
        self.trace.push_back(line);
    }

    fn detail(&self, what: &str) -> String {
        let snap = self.p.snapshot();
        format!(
            "seed {:#x} | {what} | state {:?} reason '{}' | engine A {} B {} | exchange A {} B {} | targets A {} B {} | close in flight A {:?} B {:?} | chase {} close {:?} | recent: {}",
            self.seed,
            snap.state,
            snap.reason,
            snap.leg_a.position,
            snap.leg_b.position,
            self.ex.pos[0],
            self.ex.pos[1],
            snap.leg_a.target_sz,
            snap.leg_b.target_sz,
            self.p.a.close_inflight,
            self.p.b.close_inflight,
            snap.chase.phase,
            snap.close_chase.as_ref().map(|c| c.phase),
            self.trace.iter().skip(self.trace.len().saturating_sub(40)).cloned().collect::<Vec<_>>().join(" ; ")
        )
    }

    /// Checks the invariants after one engine call, then executes its commands.
    fn handle(&mut self, cmds: Vec<ExecCmd>, user_close: bool, what: &str) {
        self.st.calls += 1;
        let p = &self.p;
        for (leg, own) in [&p.a, &p.b].into_iter().enumerate() {
            let best = if own.pos > Decimal::ZERO {
                own.bid
            } else {
                own.ask
            };
            let worth = to_f64(own.pos.abs() * best.unwrap_or_default());
            self.ex.dust_usd[leg] = own.dust.then(|| self.ex.dust_usd[leg].unwrap_or(worth));
        }
        let lot = [px::lot(p.a.spec.sz_decimals), px::lot(p.b.spec.sz_decimals)];
        let mut problems: Vec<(&'static str, String)> = Vec::new();
        // A finished pair is silent, except when a late fill of its entry reopens it to close it.
        let reopened = !p.is_terminal();
        for cmd in &cmds {
            // A spot sell is how a carry gets out of its spot leg: it cannot be reduce-only, and
            // the spot checks hold it to what the pair holds instead.
            let spot_sell = matches!(cmd, ExecCmd::Place { coin, is_buy: false, .. } | ExecCmd::Modify { coin, is_buy: false, .. } if *coin == p.cfg.leg_a && p.a.spec.spot);
            let adds_exposure = cmd.can_add_exposure() && !spot_sell;
            if self.terminal_before && !user_close && (!reopened || adds_exposure) {
                problems.push(("command from a terminal pair", format!("{cmd:?}")));
            }
            if self.closed_before && adds_exposure {
                problems.push((
                    "order that adds exposure after close / failure",
                    format!("{cmd:?}"),
                ));
            }
            let fields = match cmd {
                ExecCmd::Place {
                    coin,
                    px: price,
                    sz,
                    reduce_only,
                    cloid,
                    ..
                } => Some((coin, price, sz, reduce_only, cloid)),
                ExecCmd::Modify {
                    coin,
                    px: price,
                    sz,
                    reduce_only,
                    cloid,
                    ..
                } => Some((coin, price, sz, reduce_only, cloid)),
                _ => None,
            };
            if let Some((coin, price, sz, reduce_only, cloid)) = fields {
                let leg = if *coin == p.cfg.leg_a { 0 } else { 1 };
                let spec = if leg == 0 { &p.a.spec } else { &p.b.spec };
                let szd = spec.sz_decimals;
                if !(*price > Decimal::ZERO) || !px::is_valid_px(*price, spec.grid()) {
                    problems.push(("price off the grid or not positive", format!("{cmd:?}")));
                }
                if !(*sz > Decimal::ZERO) || px::round_sz(*sz, szd) != *sz {
                    problems.push(("size off the lot grid or not positive", format!("{cmd:?}")));
                }
                if spec.spot && *reduce_only {
                    problems.push(("spot order that is reduce-only", format!("{cmd:?}")));
                }
                let tag = crate::parse_cloid(cloid).map(|c| c.1);
                if matches!(tag, Some(LEG_A_CLOSE | LEG_B_CLOSE | LEG_A_CLOSE_TAKER)) {
                    if !reduce_only && !spec.spot {
                        problems.push(("exit that is not reduce-only", format!("{cmd:?}")));
                    }
                    let have = if leg == 0 {
                        p.a.pos.abs()
                    } else {
                        p.b.pos.abs()
                    };
                    if *sz > have {
                        problems.push((
                            "exit larger than the position",
                            format!("{cmd:?} position {have}"),
                        ));
                    }
                }
                // A hedge or taker close reaches through the best by three times the pair's
                // slippage at most, and never more than MAX_SLIPPAGE_BPS, however often it retries.
                if let (
                    Some(LEG_B_HEDGE | LEG_B_CLOSE | LEG_A_CLOSE_TAKER | LEG_A_ENTRY_TAKER),
                    ExecCmd::Place {
                        is_buy,
                        tif: Tif::Ioc,
                        ..
                    },
                ) = (tag, cmd)
                {
                    let state = if leg == 0 { &p.a } else { &p.b };
                    let widest = state.aggressive_px(
                        *is_buy,
                        retry_slippage_bps(p.cfg.hedge_slippage_bps, u32::MAX),
                    );
                    if widest.is_some_and(|bound| {
                        if *is_buy {
                            *price > bound
                        } else {
                            *price < bound
                        }
                    }) {
                        problems.push((
                            "IOC beyond the slippage cap",
                            format!("{cmd:?} at most {widest:?}"),
                        ));
                    }
                }
            }
        }
        if let Some(what) = self.ex.stole.take() {
            problems.push(("closed what the person had opened", what));
        }
        let finite = |v: Option<f64>| v.is_none_or(|x| x.is_finite());
        if !finite(p.pnl_usd())
            || !finite(p.pnl_pct())
            || !p.unhedged_usd().is_finite()
            || !finite(p.a.entry_px())
            || !finite(p.b.entry_px())
            || !p.a.fees.is_finite()
            || !p.b.fees.is_finite()
            || p.series
                .back()
                .is_some_and(|s| !s.spread_pct.is_finite() || !finite(s.pnl_pct))
        {
            problems.push(("NaN / inf in outputs", String::new()));
        }
        let held = [self.ex.held(0), self.ex.held(1)];
        if held[1].abs() > p.b.target_sz + lot[1] {
            problems.push((
                "leg B beyond its target on the exchange (hedged twice)",
                String::new(),
            ));
        }
        if (held[0] > Decimal::ZERO && !p.cfg.long_spread)
            || (held[0] < Decimal::ZERO && p.cfg.long_spread)
        {
            problems.push((
                "leg A flipped to the wrong side on the exchange",
                String::new(),
            ));
        }
        if (held[1] < Decimal::ZERO && !p.cfg.long_spread)
            || (held[1] > Decimal::ZERO && p.cfg.long_spread)
        {
            problems.push((
                "leg B flipped to the wrong side on the exchange",
                String::new(),
            ));
        }
        let overfilled = held[0].abs() > p.a.target_sz + lot[0];
        // When Open, leg B matches beta x the filled share of leg A to within a crumb below $10,
        // unless the hedge is held back right now (in flight, unconfirmed, backing off, no book).
        let can_hedge = p.hedge_inflight.is_none()
            && !p.has_uncertain(Purpose::Hedge)
            && self.ex.now >= p.hedge_retry_at
            && p.hedge_blocked_since.is_none()
            && p.b.bid.is_some()
            && p.b.ask.is_some();
        if p.state == PairState::Open && can_hedge && p.outside {
            // The person closed a part of a leg: what they closed is not opened again, what the pair had not hedged yet
            // is. By the exchange's own count, once the pair has heard all of it.
            let ex = &self.ex;
            let heard = ex.raced == 0
                && ex.coming == [0; 2]
                && p.requests.is_empty()
                && p.uncertain.is_empty()
                && !ex.queue.iter().any(|(_, _, m)| m.streamed().is_some());
            let entered = ex.opened[0];
            if heard && !entered.is_zero() {
                let whole = p.b.target_sz * (entered / p.a.target_sz).min(Decimal::ONE);
                let left = whole * (entered - ex.took[0]) / entered - ex.took[1];
                let have = ex.own[1].abs();
                if to_f64(left - have - lot[1]) * ex.mid[1] >= 1.3 * MIN_ORDER_NOTIONAL {
                    problems.push((
                        "Open, a leg closed by hand in part, and the rest of leg A not hedged",
                        format!("wanted {left} have {have}"),
                    ));
                }
                if to_f64(have - whole - lot[1]) * ex.mid[1] >= 1.3 * MIN_ORDER_NOTIONAL {
                    problems.push((
                        "Open, a leg closed by hand in part, and leg B beyond what leg A filled",
                        format!("whole {whole} have {have}"),
                    ));
                }
            }
        } else if p.state == PairState::Open && can_hedge {
            let target = p.hedge_target();
            let have = p.b.pos.abs();
            // A synchronized entry sends leg B whole: what leg A did not take is taken back, all
            // but a part below $10 the exchange would refuse.
            let crumb = p.cfg.entry == PairEntry::Synchronized
                && to_f64(have - target) * self.ex.mid[1] < 1.3 * MIN_ORDER_NOTIONAL;
            if have > target + lot[1] && !crumb {
                problems.push((
                    "over-hedged in the engine's own books",
                    format!("target {target} have {have}"),
                ));
            }
            let due = (target - have).max(Decimal::ZERO);
            if due >= lot[1] && to_f64(due) * self.ex.mid[1] >= 1.3 * MIN_ORDER_NOTIONAL {
                problems.push(("Open with more than a crumb unhedged", format!("due {due}")));
            }
        }
        if overfilled {
            if self.ex.env.strict {
                problems.push((
                    "leg A overfilled beyond its target on the exchange (maker chase)",
                    String::new(),
                ));
            } else {
                self.st.chase_overfills += 1;
            }
        }
        if p.cfg.kind == PairKind::Carry {
            problems.extend(self.watch.check(p, &self.ex, &cmds));
        }
        for (kind, extra) in problems {
            let detail = self.detail(&format!("{what}: {extra}"));
            self.st.once(kind, detail);
        }
        for cmd in &cmds {
            if let ExecCmd::Place {
                cloid,
                tif: Tif::Ioc,
                ..
            } = cmd
            {
                if crate::parse_cloid(cloid).is_some_and(|c| c.1 == LEG_B_HEDGE) {
                    self.st.hedges += 1;
                }
            }
        }
        for cmd in cmds {
            let line = match &cmd {
                ExecCmd::Place {
                    is_buy,
                    px: price,
                    sz,
                    reduce_only,
                    ..
                }
                | ExecCmd::Modify {
                    is_buy,
                    px: price,
                    sz,
                    reduce_only,
                    ..
                } => format!(
                    "{}@{} {} {} {} {sz} @ {price}{}",
                    cmd.kind(),
                    self.ex.now,
                    cmd.coin(),
                    cmd.req_id(),
                    if *is_buy { "B" } else { "S" },
                    if *reduce_only { " RO" } else { "" }
                ),
                _ => format!(
                    "{}@{} {} {}",
                    cmd.kind(),
                    self.ex.now,
                    cmd.coin(),
                    cmd.req_id()
                ),
            };
            self.note(line);
            self.ex.exec(cmd, &mut self.st);
        }
        if self.ex.env.replay {
            let line = format!(
                "   [{what}] -> {:?} | engine A {} B {} | exchange A {} B {} | dust {}/{}",
                self.p.state,
                self.p.a.pos,
                self.p.b.pos,
                self.ex.pos[0],
                self.ex.pos[1],
                self.p.a.dust,
                self.p.b.dust
            );
            self.note(line);
        }
        self.closed_before = matches!(
            self.p.state,
            PairState::Closing | PairState::Closed | PairState::Reverted | PairState::Failed
        ) || self.p.close_requested.is_some();
        self.terminal_before = self.p.is_terminal();
    }

    fn deliver(&mut self) {
        let due = self.ex.due();
        for fill in due.iter().filter_map(|m| m.streamed()) {
            let leg = self.ex.leg(&fill.coin);
            self.ex.coming[leg] += 1;
        }
        for msg in due {
            let now = self.ex.now;
            if let Some(leg) = msg.streamed().map(|f| self.ex.leg(&f.coin)) {
                self.ex.coming[leg] -= 1;
            }
            match msg {
                FzMsg::Result(req_id, result) => {
                    self.watch.answered(req_id);
                    self.note(format!("res@{now} {req_id} {}", short(&result)));
                    let cmds = self
                        .p
                        .on_exec_result(req_id, result, Timing::default(), now);
                    self.handle(cmds, false, "on_exec_result");
                }
                FzMsg::Fill(fill) => {
                    self.note(format!(
                        "fill@{now} {} {} {}",
                        fill.coin,
                        if fill.is_buy { "B" } else { "S" },
                        fill.sz
                    ));
                    let tag = fill
                        .cloid
                        .as_ref()
                        .and_then(crate::parse_cloid)
                        .map(|c| c.1);
                    if self.p.state == PairState::Closed && tag == Some(LEG_A_ENTRY) {
                        self.st.late_fills_after_close += 1;
                    }
                    let cmds = self.p.on_fill(&fill, now);
                    self.handle(cmds, false, "on_fill");
                }
                FzMsg::Hand(fill, after) => {
                    self.note(format!(
                        "hand@{now} {} {} {} leaves {after}",
                        fill.coin,
                        if fill.is_buy { "B" } else { "S" },
                        fill.sz
                    ));
                    let leg = self.ex.leg(&fill.coin);
                    self.ex.hand_told[leg] = now;
                    if self.p.closed_outside(&fill, after, now).is_some() {
                        self.st.told += 1;
                        let cmds = self.p.after_outside(now);
                        self.handle(cmds, true, "after_outside");
                    }
                }
            }
        }
    }

    /// The person's own trades on a market of the pair, in whatever state it is: a close of the position by hand, whole
    /// or in part, or a buy of their own on top of it.
    fn trade_by_hand(&mut self) {
        let leg = self.ex.rng.range(0, 1) as usize;
        let held = self.ex.pos[leg];
        let opens = self.ex.opens[leg];
        let closes = !held.is_zero() && self.ex.rng.chance(0.6);
        let size = if !closes {
            let target = if leg == 0 {
                self.p.a.target_sz
            } else {
                self.p.b.target_sz
            };
            px::round_sz(
                target * px::from_f64(self.ex.rng.uni(0.05, 1.0)),
                self.ex.szd[leg],
            )
        } else if self.ex.rng.chance(0.5) {
            held.abs()
        } else {
            px::round_sz(
                held.abs() * px::from_f64(self.ex.rng.uni(0.1, 0.9)),
                self.ex.szd[leg],
            )
        };
        if size.is_zero() {
            return;
        }
        let is_buy = if closes { held < Decimal::ZERO } else { opens };
        self.st.by_hand[self.p.state as usize] += 1;
        let line = format!(
            "BY HAND@{} leg {leg} {} {size} of {held}",
            self.ex.now,
            if is_buy { "B" } else { "S" }
        );
        self.note(line);
        self.ex.hand(leg, is_buy, size);
    }

    fn apply_pause(&mut self) {
        let now = self.ex.now;
        let paused = self.user_paused || self.host_paused;
        let cmds = self.p.set_paused(paused, now);
        self.handle(cmds, false, "set_paused");
    }

    fn step(&mut self, phase: u8) {
        self.st.steps += 1;
        self.ex.now += self.ex.rng.range(5, 160);
        let now = self.ex.now;
        if now >= self.ex.outage_until {
            if self.host_paused {
                // socket is back: fresh books first, then the stale guard releases the pair
                for leg in 0..2 {
                    let book = self.ex.make_book(leg, false);
                    self.ex.sweep_crossed(leg);
                    let cmds = self.p.on_book(&book, now);
                    self.handle(cmds, false, "on_book (after outage)");
                }
                self.host_paused = false;
                self.apply_pause();
            }
            if phase < 2 && self.ex.rng.chance(0.0015) {
                // books and fills share one socket, so both stop; HTTP answers keep coming
                self.ex.outage_until = now + self.ex.rng.range(1_000, 20_000);
                self.outage_started = now;
                let line = format!("OUTAGE@{now} until {}", self.ex.outage_until);
                self.note(line);
            }
        } else if !self.host_paused && now.saturating_sub(self.outage_started) >= 5_000 {
            // the host's stale-data guard pauses the engines
            self.host_paused = true;
            self.apply_pause();
        }
        self.deliver();
        let outage = self.ex.now < self.ex.outage_until;
        for leg in 0..2 {
            if self.ex.rng.chance(0.25) {
                self.ex.walk(leg);
                let one_sided = phase < 2 && self.ex.rng.chance(0.01);
                let book = self.ex.make_book(leg, one_sided);
                self.ex.sweep_crossed(leg);
                if !outage {
                    let now = self.ex.now;
                    let cmds = self.p.on_book(&book, now);
                    self.handle(cmds, false, "on_book");
                }
            }
        }
        self.ex.passive_fills();
        let now = self.ex.now;
        if !outage && self.ex.rng.chance(0.04) {
            let oracle = self.ex.mid[0] * self.ex.rng.uni(0.998, 1.002);
            let coin = self.p.cfg.leg_a.clone();
            let cmds = self.p.on_ctx(&coin, oracle, now);
            self.handle(cmds, false, "on_ctx");
        }
        if phase == 0 {
            // carry: the perp book (now and then the spot book) loses its bids, or hedges are held
            // back locally, for a while
            if self.ex.p_no_bid_window > 0.0
                && now >= self.ex.no_bid_until
                && self.ex.rng.chance(self.ex.p_no_bid_window)
            {
                self.ex.no_bid_until = now + self.ex.rng.range(3_000, 40_000);
                self.ex.no_bid_leg = if self.ex.rng.chance(0.25) { 0 } else { 1 };
                self.ex.no_bid_windows += 1;
                let line = format!(
                    "NO BID@{now} on leg {} until {}",
                    self.ex.no_bid_leg, self.ex.no_bid_until
                );
                self.note(line);
            }
            if self.ex.p_blocked_window > 0.0
                && now >= self.ex.hedge_blocked_until
                && self.ex.rng.chance(self.ex.p_blocked_window)
            {
                self.ex.hedge_blocked_until = now + self.ex.rng.range(3_000, 30_000);
                self.ex.blocked_windows += 1;
                let line = format!("HEDGES BLOCKED@{now} until {}", self.ex.hedge_blocked_until);
                self.note(line);
            }
            if self.ex.rng.chance(0.01) {
                let apr = self.ex.rng.uni(-40.0, 40.0);
                let cmds = self.p.on_funding(apr, now);
                self.handle(cmds, false, "on_funding");
            }
            if self.ex.rng.chance(0.003) {
                self.user_paused = self.ex.rng.chance(0.5);
                self.apply_pause();
            }
            if self.ex.rng.chance(0.0015) {
                let mode = match self.ex.rng.range(0, 2) {
                    0 => None,
                    1 => Some(CloseMode::Taker),
                    _ => Some(CloseMode::Maker),
                };
                let cmds = self.p.close("fuzz user", mode, now);
                self.handle(cmds, true, "close (user)");
            }
        }
        if self.ex.hands && phase < 2 && self.ex.rng.chance(0.02) {
            self.trade_by_hand();
        }
        // the host asks what became of the orders whose answer was lost, and gets a word now and then
        for cloid in self.p.unknown_orders() {
            if !self.ex.rng.chance(0.2) {
                continue;
            }
            let filled = self.ex.filled_by.get(&cloid).copied().unwrap_or_default();
            let cmds = if self.ex.resting.iter().any(|o| o.cloid == cloid) {
                self.p.on_order_open(&cloid, now)
            } else {
                self.p.on_order_final(&cloid, filled, now)
            };
            self.handle(cmds, false, "status answered");
        }
        let cmds = self.p.on_tick(now);
        self.handle(cmds, false, "on_tick");
        let wm = self.ex.watermark();
        let cmds = self.p.set_fills_watermark(wm, now);
        self.handle(cmds, false, "set_fills_watermark");
    }
}

fn short(result: &ExecResult) -> String {
    match result {
        ExecResult::Resting { oid } => format!("resting {oid}"),
        ExecResult::Filled { total_sz, .. } => format!("filled {total_sz}"),
        ExecResult::Canceled => "canceled".into(),
        ExecResult::Rejected { kind, .. } => format!("{kind:?}"),
        ExecResult::Batch(_) => "batch".into(),
    }
}

fn fz_markets(leg: usize) -> Vec<(MarketSpec, f64)> {
    let spec =
        |coin: &str, asset_id: u32, sz_decimals: u32, taker_fee: f64, maker_fee: f64| MarketSpec {
            coin: coin.into(),
            asset_id,
            sz_decimals,
            taker_fee,
            maker_fee,
            spot: false,
        };
    if leg == 0 {
        vec![
            (spec("xyz:NVDA", 110_002, 3, 0.00009, 0.00003), 141.65),
            (spec("xyz:GOLD", 110_005, 4, 0.00009, 0.00003), 2_405.0),
            (spec("xyz:TINY", 110_007, 0, 0.0009, 0.0003), 0.8312),
            (spec("xyz:SP500", 110_009, 3, 0.00009, 0.00003), 7_184.3),
        ]
    } else {
        vec![
            (spec("ETH", 1, 4, 0.00045, 0.00015), 2_000.0),
            (spec("BTC", 0, 5, 0.00045, 0.00015), 61_709.0),
            (spec("SOL", 5, 2, 0.00045, 0.00015), 151.3),
            (spec("kPEPE", 7, 0, 0.00045, 0.00015), 0.01234),
        ]
    }
}

fn fz_episode(seed: u64, id: u32, env: FzEnv, st: &mut FzStats, max_steps: u64) {
    let mut rng = FzRng(seed);
    let markets_a = fz_markets(0);
    let markets_b = fz_markets(1);
    let (spec_a, mid_a) = markets_a[rng.range(0, markets_a.len() as u64 - 1) as usize].clone();
    let (spec_b, mid_b) = markets_b[rng.range(0, markets_b.len() as u64 - 1) as usize].clone();
    let stamp = hl_core::builder::FeeStamp::published(hl_core::builder::FeeTier::Standard);
    // a quarter of the episodes enter synchronized (from the seed: the random stream of the
    // others stays what it was)
    let synchronized = seed % 4 == 1;
    let cfg = PairConfig {
        kind: PairKind::Spread,
        entry: if synchronized {
            PairEntry::Synchronized
        } else {
            PairEntry::Passive
        },
        leg_a: spec_a.coin.clone(),
        leg_b: spec_b.coin.clone(),
        long_spread: rng.chance(0.5),
        usd_per_leg: rng.uni(12.0, 3_000.0),
        beta: rng.uni(0.3, 2.0),
        tp_pct: rng.chance(0.6).then(|| rng.uni(0.2, 2.0)),
        sl_pct: rng.chance(0.6).then(|| rng.uni(0.2, 2.0)),
        trigger_confirm_ms: rng.range(0, 1_500),
        // now and then as wide as the desk allows, so retries run into MAX_SLIPPAGE_BPS
        hedge_slippage_bps: if rng.chance(0.1) {
            rng.uni(300.0, 500.0)
        } else {
            rng.uni(2.0, 60.0)
        },
        offset_ticks: rng.range(0, 3) as i32 - 1,
        max_chase_bps: rng.uni(10.0, 300.0),
        slice_usd: rng.chance(0.4).then(|| rng.uni(5.0, 600.0)),
        fee_a: stamp,
        fee_b: stamp,
        reprice_mode: if rng.chance(0.5) {
            RepriceMode::Modify
        } else {
            RepriceMode::CancelReplace
        },
        close_mode: if rng.chance(0.5) {
            CloseMode::Taker
        } else {
            CloseMode::Maker
        },
        maker_close_timeout_ms: rng.range(3_000, 30_000),
        shield_enabled: rng.chance(0.5),
        funding_guard: rng.chance(0.3).then(|| FundingGuardConfig {
            min_net_apr_pct: rng.uni(-5.0, 5.0),
            sustain_ms: rng.range(1_000, 60_000),
        }),
    };
    let mut ex = fz_exchange(seed, env, [&spec_a, &spec_b], [mid_a, mid_b], &mut rng);
    let book_a = ex.make_book(0, false);
    let book_b = ex.make_book(1, false);
    let (book_mid_a, book_mid_b) = (book_a.mid().unwrap_or(mid_a), book_b.mid().unwrap_or(mid_b));
    let p = match PairsEngine::new(id, cfg, spec_a, spec_b, book_mid_a, book_mid_b, ex.now) {
        Ok(p) => p,
        Err(_) => {
            st.refused += 1;
            return;
        }
    };
    st.episodes += 1;
    // Sizing: leg B is beta x leg A within the lot rounding and the $10 bump of `size_for_usd`.
    let (a_usd, b_usd) = (
        to_f64(p.a.target_sz) * book_mid_a,
        to_f64(p.b.target_sz) * book_mid_b,
    );
    let lot_b_usd = to_f64(px::lot(p.b.spec.sz_decimals)) * book_mid_b;
    let want = p.cfg.usd_per_leg * p.cfg.beta;
    if b_usd > want * crate::MAX_ROUND_UP + 1e-6
        || b_usd < want - lot_b_usd - 1e-6
        || a_usd > p.cfg.usd_per_leg * crate::MAX_ROUND_UP + 1e-6
    {
        st.bad(
            "leg sizes do not follow usd_per_leg and beta",
            format!("seed {seed:#x}: A ${a_usd:.2} B ${b_usd:.2} want ${want:.2}"),
        );
    }
    play(ex, p, [book_a, book_b], seed, env, st, max_steps);
}

/// The simulated exchange for two markets, with the episode's random spreads and failure rates.
fn fz_exchange(
    seed: u64,
    env: FzEnv,
    specs: [&MarketSpec; 2],
    mids: [f64; 2],
    rng: &mut FzRng,
) -> FzEx {
    FzEx {
        rng: FzRng(seed ^ 0xA5A5_5A5A_DEAD_BEEF),
        env,
        now: 1_000,
        coin: specs.map(|spec| spec.coin.clone()),
        szd: specs.map(|spec| spec.sz_decimals),
        grid: specs.map(|spec| spec.grid()),
        spot: specs.map(|spec| spec.spot),
        fee_rates: specs.map(|spec| (spec.maker_fee, spec.taker_fee)),
        mid: mids,
        half_bps: [rng.uni(0.5, 8.0), rng.uni(0.5, 8.0)],
        book: [L2Book::default(), L2Book::default()],
        pos: [Decimal::ZERO; 2],
        bought: [Decimal::ZERO; 2],
        fee_kept: [Decimal::ZERO; 2],
        balance_refusals: 0,
        p_hedge_refuse: 0.0,
        p_hedge_dry: 0.0,
        p_blocked_window: 0.0,
        hedge_blocked_until: 0,
        p_no_bid_window: 0.0,
        no_bid_until: 0,
        no_bid_leg: 1,
        p_spot_sell_refuse: 0.0,
        hedge_refusals: 0,
        no_bid_windows: 0,
        blocked_windows: 0,
        resting: Vec::new(),
        queue: Vec::new(),
        seq: 0,
        next_oid: 1_000,
        next_tid: 1_000_000,
        outage_until: 0,
        wm: 0,
        p_transport: if rng.chance(0.5) {
            rng.uni(0.0, 0.08)
        } else {
            0.0
        },
        p_noliq: rng.uni(0.0, 0.25),
        hands: false,
        own: [Decimal::ZERO; 2],
        opened: [Decimal::ZERO; 2],
        took: [Decimal::ZERO; 2],
        opens: [true, false],
        stream_at: 0,
        hand_told: [0; 2],
        coming: [0; 2],
        raced: 0,
        stole: None,
        dust_usd: [None; 2],
        filled_by: Default::default(),
        transports: 0,
        iocs: 0,
        alos: 0,
    }
}

/// Runs one episode of a pair that was just built: random events, then a close and a drain, then
/// the end-of-episode checks; adds what happened to `st`. A carry also gets FLATTEN ALL keeping
/// the spot now and then, and as the closing action in a quarter of the episodes.
fn play(
    ex: FzEx,
    p: PairsEngine,
    books: [L2Book; 2],
    seed: u64,
    env: FzEnv,
    st: &mut FzStats,
    max_steps: u64,
) {
    let carry = p.cfg.kind == PairKind::Carry;
    let mut fz = Fz {
        ex,
        p,
        st: FzStats::default(),
        closed_before: false,
        terminal_before: false,
        trace: VecDeque::new(),
        seed,
        user_paused: false,
        host_paused: false,
        outage_started: 0,
        watch: carry::Watch::default(),
    };
    // from the seed: the random stream of the other episodes stays what it was
    fz.ex.hands = !carry && (seed % 5 == 2 || std::env::var_os("FUZZ_HANDS").is_some());
    fz.ex.opens = [fz.p.a.buy_to_open, fz.p.b.buy_to_open];
    let now = fz.ex.now;
    let [book_a, book_b] = books;
    let cmds = fz.p.on_book(&book_b, now);
    fz.handle(cmds, false, "on_book");
    let cmds = fz.p.on_book(&book_a, now);
    fz.handle(cmds, false, "on_book");

    let run = fz.ex.rng.range(50, max_steps.max(60));
    for _ in 0..run {
        fz.step(0);
        if carry && fz.ex.rng.chance(0.0007) {
            let now = fz.ex.now;
            let cmds = fz.p.close_perp_only("fuzz flatten keeping the spot", now);
            fz.handle(cmds, true, "close_perp_only (user)");
        }
        if fz.p.is_terminal() && fz.ex.rng.chance(0.02) {
            break;
        }
    }
    // Close, then keep going until the pair is finished. A failed pair is closed again by the
    // user, as its message asks, up to three times.
    let now = fz.ex.now;
    if carry && fz.ex.rng.chance(0.25) {
        let cmds = fz.p.close_perp_only("fuzz end keeping the spot", now);
        fz.handle(cmds, true, "close_perp_only (end)");
    } else {
        let mode = if fz.ex.rng.chance(0.5) {
            None
        } else {
            Some(CloseMode::Taker)
        };
        let cmds = fz.p.close("fuzz end", mode, now);
        fz.handle(cmds, true, "close (end)");
    }
    let mut recloses = 0;
    let failed_open =
        |fz: &Fz| fz.p.state == PairState::Failed && !(fz.p.a.is_flat() && fz.p.b.is_flat());
    for _ in 0..6_000 {
        fz.step(1);
        if failed_open(&fz) && fz.p.is_terminal() && recloses < 3 {
            recloses += 1;
            fz.st.recloses += 1;
            let now = fz.ex.now;
            let cmds = fz.p.close("fuzz re-close", Some(CloseMode::Taker), now);
            fz.handle(cmds, true, "close (after failure)");
        }
        if fz.p.is_terminal() && fz.ex.queue.is_empty() && !(failed_open(&fz) && recloses < 3) {
            break;
        }
    }
    // Drain: no more lost answers, outages, books without a bid or hedges held back; deliver
    // everything still in flight.
    fz.ex.p_transport = 0.0;
    fz.ex.outage_until = 0;
    fz.ex.no_bid_until = 0;
    fz.ex.hedge_blocked_until = 0;
    for _ in 0..3_000 {
        fz.step(2);
        if fz.p.is_terminal() && fz.ex.queue.is_empty() {
            break;
        }
    }
    if !fz.p.is_terminal() {
        fz.st.stuck += 1;
        let detail = fz.detail("after the close and a drain");
        fz.st
            .once("stuck: not terminal long after the close request", detail);
    } else {
        match fz.p.state {
            PairState::Closed => fz.st.closed += 1,
            PairState::Reverted => fz.st.reverted += 1,
            PairState::Failed => fz.st.failed += 1,
            _ => {}
        }
        // (an order that raced a trade of the person's may have closed what was not the pair's)
        // (nor is a rest below $10, left on the account beside the person's own position, followed once the pair is closed)
        let left = |leg: &Leg| fz.ex.hands && leg.dust;
        if ((fz.p.a.pos != fz.ex.held(0) && !left(&fz.p.a))
            || (fz.p.b.pos != fz.ex.held(1) && !left(&fz.p.b)))
            && fz.ex.raced == 0
        {
            let detail = fz.detail("after the pair finished");
            fz.st.once(
                "reported position differs from the exchange after the pair finished",
                detail,
            );
        }
        let ten = Decimal::TEN;
        // beside a position of the person's a rest below $10 cannot be closed: judged when it was left (the bid may move
        // a little between the order and its answer), not at the price the episode ends with
        let left_over = |leg: usize| match fz.ex.dust_usd[leg] {
            Some(worth) if fz.ex.hands => worth >= 10.2,
            _ => fz.ex.held(leg).abs() * px::from_f64(fz.ex.mid[leg]) >= ten,
        };
        // A spot leg sells whole lots worth $10: less is dust (checked when it is marked, see
        // `carry`), and a spot kept by FLATTEN ALL is not a residual.
        let residual_a = if fz.p.a.spec.spot {
            !fz.p.keep_spot
                && !fz.p.a.dust
                && px::round_sz(fz.ex.pos[0].max(Decimal::ZERO), fz.ex.szd[0])
                    * px::from_f64(fz.ex.mid[0])
                    >= ten
        } else {
            left_over(0)
        };
        let residual = residual_a || left_over(1);
        if fz.p.state == PairState::Closed && fz.p.keep_spot {
            fz.st.kept_spot += 1;
        }
        if fz.p.state == PairState::Closed && residual {
            let detail = fz.detail("closed");
            fz.st
                .once("Closed with a residual worth $10 or more", detail);
        }
        // a carry that sold its spot back after a refused hedge is flat up to dust too
        if fz.p.state == PairState::Reverted && residual {
            let detail = fz.detail("reverted");
            fz.st
                .once("Reverted with a residual worth $10 or more", detail);
        }
        if !fz.ex.resting.is_empty() {
            let detail = fz.detail(&format!("resting {:?}", fz.ex.resting));
            fz.st
                .once("orders left resting after the pair finished", detail);
        }
    }
    if env.replay {
        for line in &fz.trace {
            println!("  {line}");
        }
        println!("final: {}", fz.detail("final"));
    }
    st.steps += fz.st.steps;
    st.calls += fz.st.calls;
    st.closed += fz.st.closed;
    st.failed += fz.st.failed;
    st.stuck += fz.st.stuck;
    st.hedges += fz.st.hedges;
    st.recloses += fz.st.recloses;
    st.late_fills_after_close += fz.st.late_fills_after_close;
    for (all, one) in st.by_hand.iter_mut().zip(fz.st.by_hand) {
        *all += one;
    }
    st.told += fz.st.told;
    st.raced += fz.ex.raced;
    st.chase_overfills += u64::from(fz.st.chase_overfills > 0);
    st.transports += fz.ex.transports;
    st.iocs += fz.ex.iocs;
    st.alos += fz.ex.alos;
    st.kept_spot += fz.st.kept_spot;
    st.balance_refusals += fz.ex.balance_refusals;
    st.reverted += fz.st.reverted;
    st.unwind_failures += fz.watch.unwind_failures;
    st.hedge_refusals += fz.ex.hedge_refusals;
    st.no_bid_windows += fz.ex.no_bid_windows;
    st.blocked_windows += fz.ex.blocked_windows;
    for (kind, (count, detail)) in fz.st.violations {
        let seeds = st.seeds.entry(kind).or_default();
        if seeds.len() < 12 {
            seeds.push(seed);
        }
        let entry = st.violations.entry(kind).or_insert((0, detail));
        entry.0 += count;
    }
}

fn env_flag(name: &str) -> bool {
    std::env::var(name).is_ok_and(|v| !v.is_empty() && v != "0")
}

fn env_u64(name: &str) -> Option<u64> {
    let raw = std::env::var(name).ok()?;
    match raw.strip_prefix("0x") {
        Some(hex) => u64::from_str_radix(hex, 16).ok(),
        None => raw.parse().ok(),
    }
}

fn fz_env() -> FzEnv {
    FzEnv {
        late_fills_only: env_flag("FUZZ_LATE_FILLS_ONLY"),
        strict: env_flag("FUZZ_STRICT"),
        replay: false,
    }
}

/// FUZZ_REPLAY=<seed>: one episode with a full trace (a no-op otherwise).
#[test]
fn fuzz_pairs_replay() {
    let Some(seed) = env_u64("FUZZ_REPLAY") else {
        return;
    };
    let mut st = FzStats::default();
    fz_episode(
        seed,
        1,
        FzEnv {
            replay: true,
            ..fz_env()
        },
        &mut st,
        2_500,
    );
    for (kind, (count, detail)) in &st.violations {
        println!("VIOLATION x{count}: {kind}\n    first: {detail}\n");
    }
}

#[test]
fn fuzz_pairs_keep_their_invariants() {
    let target = env_u64("FUZZ_STEPS").unwrap_or(25_000);
    let seed0 = env_u64("FUZZ_SEED").unwrap_or(0x5EED_0001);
    let env = fz_env();
    let mut st = FzStats::default();
    let mut episode = 0u64;
    let started = std::time::Instant::now();
    while st.steps < target {
        episode += 1;
        fz_episode(
            seed0.wrapping_add(episode.wrapping_mul(0x9E37_79B9)),
            (episode % 100_000) as u32 + 1,
            env,
            &mut st,
            2_500,
        );
    }
    println!(
        "pairs fuzz: {} steps, {} engine calls, {} episodes ({} configs refused), {} closed, {} failed, {} stuck; {} hedges, {} IOCs, {} ALOs, {} lost answers, {} re-closes after failure, {} late entry fills after a close, {} episodes with a maker-chase overfill; {:.1} s",
        st.steps,
        st.calls,
        st.episodes,
        st.refused,
        st.closed,
        st.failed,
        st.stuck,
        st.hedges,
        st.iocs,
        st.alos,
        st.transports,
        st.recloses,
        st.late_fills_after_close,
        st.chase_overfills,
        started.elapsed().as_secs_f64()
    );
    println!(
        "the person's own trades by the pair's state (opening, open, closing, closed, reverted, failed): {:?}, {} took from the pair, {} orders raced one",
        st.by_hand, st.told, st.raced
    );
    for (kind, (count, detail)) in &st.violations {
        let seeds: Vec<String> = st
            .seeds
            .get(kind)
            .map(|v| v.iter().map(|s| format!("{s:#x}")).collect())
            .unwrap_or_default();
        println!(
            "VIOLATION x{count}: {kind}\n    seeds: {}\n    first: {detail}\n",
            seeds.join(" ")
        );
    }
    assert!(
        st.violations.is_empty(),
        "{} invariant(s) violated",
        st.violations.len()
    );
}
