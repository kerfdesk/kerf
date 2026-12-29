// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Pairs trader: two legs traded against each other, e.g. long `xyz:NVDA` / short `xyz:XYZ100`.
//!
//! Leg A (the less liquid market) is entered with a resting post-only order chased by a
//! [`MakerChase`]. Leg B is the hedge: whenever some of leg A fills, the matching share of leg B
//! goes out at once as an IOC limit with a slippage cap. Hyperliquid has no multi-leg order, so
//! the risk is bounded rather than atomic. The hedge is triggered by the fill itself, so what is
//! unhedged is at most one fill plus any crumb below the $10 minimum (carried until it adds up),
//! and the snapshot reports that amount.
//!
//! Sizing: leg A is `usd_per_leg`, leg B is `beta * usd_per_leg`. P&L is cash flow plus
//! mark-to-mid on both legs, net of fees. TP/SL are percent of `usd_per_leg`.
//!
//! An IOC whose answer is lost (timeout) may or may not have filled, so nothing is re-sent for it
//! until the host says the fill stream is current. It is then settled from the fills seen for its
//! client id, including the ones that arrived while it was still in flight.
//!
//! Closing has two modes. A taker close flattens both legs with reduce-only IOCs. A maker close
//! works leg A with a second chase (reduce-only, shield on) and mirrors every partial fill of it
//! with a reduce-only IOC on leg B. If that chase is canceled, fails or is still running after
//! `maker_close_timeout_ms`, the rest goes out as a taker. A stop loss is always a taker close.
//! IOC closes (and hedges) that come back unfilled are retried with a wider price, up to three
//! times `hedge_slippage_bps` and never more than `MAX_SLIPPAGE_BPS` through the opposite best;
//! too many failures in a row fail the pair. A remainder below $10 that the exchange refuses is
//! left as dust.
//!
//! A fill of the entry that shows up late (stalled user stream) is hedged if the pair is open,
//! and closed if the pair had already closed (it goes back to Closing for that).
//!
//! Funding-flip exit: when the pair's net funding stays below a threshold for a sustain window,
//! the pair closes itself (maker close, taker fallback).
//!
//! Cash & Carry (`PairKind::Carry`): leg A is a spot pair, leg B its perp. The pair buys the token
//! passively and shorts the same base quantity of the perp, both sized on the coarser of the two
//! lot grids: no price exposure, and the short collects the perp's funding. Spot has no shorts and
//! no reduce-only orders, so the constructor accepts nothing but "buy spot, short perp", and a
//! spot sell is bounded by what the pair holds: what its buys delivered (a spot buy pays its fee
//! in the token bought, so 1.00 bought at 4 bps is 0.9996 held), rounded down to the lot. What is
//! left below one lot or below $10 is dust. The perp leg closes reduce-only as usual, and first:
//! no close sells spot that the open short still covers, so a short is never left naked. A taker
//! close buys the short back and sells the spot as it is covered; a maker close buys the short
//! back as a taker, then works the spot passively. A buy-back that keeps failing fails the pair
//! with the legs matched (the spot it covered sold first) and the exact dollars left unhedged.
//! `close_perp_only` closes the perp leg and keeps the spot.
//!
//! Nothing on the exchange caps a spot sell at what the pair holds (no reduce-only), so spot is
//! sold on a complete fill stream only: the passive close of the spot is held while the host's
//! fill watermark is behind and re-prices by cancel + replace, and a taker sale after it waits
//! until the stream is complete past its end.
//!
//! A carry whose perp hedge is refused for good (rejected, no liquidity after every retry, not sent
//! for `HEDGE_BLOCKED_MAX_MS`, or no price on the perp for as long) does not stay one-legged: it
//! stops the entry and sells its spot back with the taker close (IOCs within the hedge slippage,
//! wider on each retry), never below the perp short still open, which is bought back too. It then
//! ends `Reverted`, its reason giving the net of the round trip once the fill stream has brought
//! the fees. When the spot cannot be sold back (worth less than $10 at the bid, no price to sell
//! or buy back at for `HEDGE_BLOCKED_MAX_MS`, not filled after every retry) the pair fails, its
//! reason giving the dollars left unhedged. A spread fails at once, as before. The host raises
//! both.

use crate::maker_chase::{ChaseConfig, ChaseOutcome, ChaseSnapshot, MakerChase, RepriceMode};
use crate::{
    make_cloid, parse_cloid, size_for_usd, Cloid, EngineEvent, ExecCmd, ExecResult, Fill,
    MarketSpec, RejectKind, Tif, Timing, MIN_ORDER_NOTIONAL,
};
use hl_core::book::L2Book;
use hl_core::builder::FeeStamp;
use hl_core::px::{self, to_f64, Round};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

// client-order-id leg tags
pub const LEG_A_ENTRY: u8 = 0;
pub const LEG_B_HEDGE: u8 = 1;
/// Passive (maker) close of leg A.
pub const LEG_A_CLOSE: u8 = 2;
pub const LEG_B_CLOSE: u8 = 3;
/// Taker (IOC) close of leg A. Separate from [`LEG_A_CLOSE`] so its fills are not taken for the
/// passive close's.
pub const LEG_A_CLOSE_TAKER: u8 = 4;
/// Taker (IOC) entry of leg A in a synchronized entry.
pub const LEG_A_ENTRY_TAKER: u8 = 5;

/// Request ids from here up belong to the pair itself, below it to the inner chases.
const OWN_REQ_BASE: u64 = 1 << 40;
/// The passive close chase numbers its requests from here (the entry chase starts at 1).
const CLOSE_REQ_BASE: u64 = 1 << 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloseMode {
    /// Both legs at once with IOC orders: fastest, pays the spread twice.
    Taker,
    /// Leg A worked passively with the shield on; leg B closed in step with its fills.
    Maker,
}

/// What the pair trades.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PairKind {
    /// Two perps against each other.
    #[default]
    Spread,
    /// Spot-Perp Cash & Carry: the token bought on spot (leg A) and the same base quantity
    /// shorted on its perp (leg B).
    Carry,
}

/// How a spread is entered.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PairEntry {
    /// Leg A rests post-only and is chased; leg B is hedged on each fill of it.
    #[default]
    Passive,
    /// Both legs at once: an IOC on each in the same step, leg B for its whole size. What leg A
    /// did not take within the slippage is taken off leg B again (reduce-only), so the legs end
    /// matched.
    Synchronized,
}

/// Funding-flip exit: once net funding has stayed below `min_net_apr_pct` for `sustain_ms` the
/// pair closes itself the regular way (maker close, taker fallback). The window keeps a minute of
/// noise in the predicted rate from unwinding a carry trade. It runs from the first reading
/// taken with both legs in place: a pair still opening is not judged by it (until 1.2.2 the
/// clock ran from the start of the task, so a window could be over before the second leg was
/// on).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct FundingGuardConfig {
    /// Threshold on the net funding the pair collects, simple annual rate in percent (0 = unwind
    /// as soon as the pair pays instead of collects).
    pub min_net_apr_pct: f64,
    /// How long the rate must stay below the threshold.
    pub sustain_ms: u64,
}

impl Default for FundingGuardConfig {
    fn default() -> Self {
        FundingGuardConfig {
            min_net_apr_pct: 0.0,
            sustain_ms: 15 * 60_000,
        }
    }
}

/// The "below the threshold for long enough" logic. Pure: the host feeds rates and the clock.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct FundingFlipGuard {
    below_since: Option<u64>,
    tripped: bool,
    last_apr: Option<f64>,
}

impl FundingFlipGuard {
    /// True exactly once, when the rate has stayed below the threshold for the whole window. A
    /// reading at or above the threshold restarts the window, so a short dip never trips it.
    pub fn update(&mut self, cfg: &FundingGuardConfig, net_apr_pct: f64, now_ms: u64) -> bool {
        if self.tripped || !net_apr_pct.is_finite() {
            return false;
        }
        self.last_apr = Some(net_apr_pct);
        if net_apr_pct < cfg.min_net_apr_pct {
            let since = *self.below_since.get_or_insert(now_ms);
            if now_ms.saturating_sub(since) >= cfg.sustain_ms {
                self.tripped = true;
                return true;
            }
        } else {
            self.below_since = None;
        }
        false
    }

    /// A reading taken while the legs are still going on: kept for the view, and the window does
    /// not run (it starts with the first reading after both legs are in place).
    pub fn hold(&mut self, net_apr_pct: f64) {
        if self.tripped || !net_apr_pct.is_finite() {
            return;
        }
        self.last_apr = Some(net_apr_pct);
        self.below_since = None;
    }

    pub fn below_since(&self) -> Option<u64> {
        self.below_since
    }

    pub fn tripped(&self) -> bool {
        self.tripped
    }

    pub fn last_apr(&self) -> Option<f64> {
        self.last_apr
    }
}

/// A sustain window in words, exact to the second: `45 s`, `2 min`, `1 min 30 s`. Until 1.2.2
/// the funding-flip line rounded to whole minutes, and a 90 s window read "for 2 min".
pub fn sustain_words(ms: u64) -> String {
    let seconds = ms / 1_000;
    match (seconds / 60, seconds % 60) {
        (0, s) => format!("{s} s"),
        (m, 0) => format!("{m} min"),
        (m, s) => format!("{m} min {s} s"),
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FundingGuardView {
    pub config: FundingGuardConfig,
    pub net_apr_pct: Option<f64>,
    pub below_since_ms: Option<u64>,
    pub tripped: bool,
}

/// Net funding a pair collects per year on the leg-A notional, in percent (negative = it pays).
/// Long A / short B receives B's funding (when positive) and pays A's; a short spread is the
/// reverse. `funding_a` / `funding_b` are hourly rates as fractions, like `assetCtx.funding`. A
/// carry is long A / short B with beta 1 and a spot leg that pays nothing, so this is the perp's
/// funding (see [`PairsEngine::net_funding_apr`]).
pub fn pair_net_funding_apr(long_spread: bool, beta: f64, funding_a: f64, funding_b: f64) -> f64 {
    let hourly = if long_spread {
        beta * funding_b - funding_a
    } else {
        funding_a - beta * funding_b
    };
    crate::radar::funding_apr_pct(hourly)
}

const MAX_RETRIES: u32 = 6;
/// A hedge or taker close that came back unfilled or short is sent again wider: `hedge_slippage_bps`
/// times one more than the tries before it, at most this many times the configured slippage...
const RETRY_SLIPPAGE_MAX_TIMES: u32 = 3;
/// ...and never further than this through the opposite best (10%), whatever the configuration.
pub const MAX_SLIPPAGE_BPS: f64 = 1_000.0;
/// The fees of an unwind's last IOCs count as in once the host says the fill stream is current up to this long
/// after they were answered.
const LAST_FEES_MS: u64 = 1_000;
/// IOCs settled by the exchange's word whose fills may still come (the newest are kept).
const SETTLED_KEEP: usize = 64;
/// Back-off after an answer that says "not sent, try later" (rate limit, local refusal). Grows
/// with each such answer in a row, up to the cap. It uses up no attempt and does not widen the
/// price, since the order never went out.
const RETRY_LATER_STEP_MS: u64 = 300;
const RETRY_LATER_MAX_MS: u64 = 3_000;
/// A hedge that cannot even be sent for this long fails the pair; the entry may keep filling in
/// the meantime and the imbalance must not grow without bound.
const HEDGE_BLOCKED_MAX_MS: u64 = 10_000;
/// The fill stream counts as behind when the host's watermark is older than this (live it trails
/// the clock by 1.5 s while the stream is healthy). The passive close of a spot leg is held then.
const FILLS_BEHIND_MS: u64 = 3_000;
/// "Close Pair" stops the entry first. If the entry order is still not confirmed gone after this
/// long (cancel refused or unanswered), the legs are closed as takers anyway; a fill of that
/// order arriving later is closed too (see `on_fill`).
const ENTRY_STOP_WAIT_MS: u64 = 10_000;
const MAX_EVENTS: usize = 200;
const MAX_SERIES: usize = 900;
// The browser gets the state four times a second, finished pairs included (up to a dozen ride
// along in every message), so the card chart gets a thinned copy of the history instead of all
// 900 points, and fewer still once the pair is over.
const VIEW_SERIES: usize = 200;
const VIEW_SERIES_FINISHED: usize = 60;
/// Decimals kept of a fee in a spot token that the engine works out itself.
const FEE_DP: u32 = 8;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PairConfig {
    /// Two perps (`spread`), or a spot leg A against its perp (`carry`).
    pub kind: PairKind,
    /// How a spread is entered (a carry's spot is always bought passively).
    pub entry: PairEntry,
    /// Entered passively (maker). Pick the less liquid market; for a carry, the spot pair.
    pub leg_a: String,
    /// Hedged aggressively (taker). For a carry, the perp.
    pub leg_b: String,
    /// `true` = long A / short B ("long spread"); `false` = short A / long B. A carry is always
    /// long spot / short perp.
    pub long_spread: bool,
    pub usd_per_leg: f64,
    /// Hedge ratio: leg B notional = `beta` x leg A notional. A carry hedges the same base
    /// quantity instead (beta reads 1).
    pub beta: f64,
    /// Take profit, in percent of `usd_per_leg`.
    pub tp_pct: Option<f64>,
    /// Stop loss, in percent of `usd_per_leg` (positive number).
    pub sl_pct: Option<f64>,
    /// A TP/SL level must stay breached this long before the pair closes. The two books update
    /// independently, so right after a correlated move one leg is repriced and the other is not;
    /// that phantom spread would trip the stop without this wait.
    pub trigger_confirm_ms: u64,
    /// How far through the opposite best the hedge / close orders may reach on their first try;
    /// retries reach up to three times as far, never more than `MAX_SLIPPAGE_BPS`.
    pub hedge_slippage_bps: f64,
    pub offset_ticks: i32,
    pub max_chase_bps: f64,
    /// Iceberg slice for leg A, in USD. Keep it comfortably above $10 so each fill can be hedged.
    pub slice_usd: Option<f64>,
    /// KERF's fee on leg A (the passive leg).
    pub fee_a: FeeStamp,
    /// KERF's fee on leg B (may differ: the two legs can be on different fee tiers).
    pub fee_b: FeeStamp,
    pub reprice_mode: RepriceMode,
    pub close_mode: CloseMode,
    /// A maker close that has not completed after this long finishes as a taker.
    pub maker_close_timeout_ms: u64,
    /// Anti-toxic flow shield on the passive legs (entry and maker close).
    pub shield_enabled: bool,
    /// Funding-flip exit (`None` = off).
    pub funding_guard: Option<FundingGuardConfig>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PairState {
    Opening,
    Open,
    Closing,
    Closed,
    /// A carry whose perp hedge was refused for good sold its spot back by itself: flat up to
    /// dust, the carry aborted.
    Reverted,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LegSnapshot {
    pub coin: String,
    pub position: String,
    pub target_sz: String,
    pub entry_px: Option<f64>,
    pub mid: Option<f64>,
    pub pnl_usd: Option<f64>,
    pub fees_usd: f64,
    /// the part of `fees_usd` that went to the builder
    pub builder_fees_usd: f64,
    /// funding payments booked to this leg, USDC: positive received, negative paid. Not part of
    /// `pnl_usd`.
    pub funding_usd: f64,
    /// notional of everything the leg bought or sold to open, at its fill prices
    pub opened_usd: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SpreadPoint {
    pub t_ms: u64,
    /// Relative move of A minus beta x relative move of B since the pair was created, in percent.
    pub spread_pct: f64,
    pub pnl_pct: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PairSnapshot {
    pub id: u32,
    pub config: PairConfig,
    pub state: PairState,
    pub reason: String,
    pub leg_a: LegSnapshot,
    pub leg_b: LegSnapshot,
    pub pnl_usd: Option<f64>,
    pub pnl_pct: Option<f64>,
    /// Funding payments booked to the pair (both legs), USDC: positive received. Kept apart from
    /// `pnl_usd`, which is price and fees and what TP / SL watch.
    pub funding_usd: f64,
    /// Settlements (hours) the pair was paid at: the two legs of a spread paid at one settlement
    /// count once.
    pub funding_payments: u32,
    /// The exchange's time of the newest payment booked.
    pub last_funding_ms: Option<u64>,
    /// When the pair's first fill arrived: from then on it holds a position.
    pub held_since_ms: Option<u64>,
    /// Signed notional of leg A not yet covered by leg B (0 when perfectly hedged).
    pub unhedged_usd: f64,
    pub hedges: u32,
    /// Milliseconds from the leg-A fill to the hedge acknowledgement, last and worst.
    pub last_hedge_ms: Option<u64>,
    pub max_hedge_ms: Option<u64>,
    pub last_hedge_timing: Timing,
    pub chase: ChaseSnapshot,
    /// The passive close in progress (maker close only).
    pub close_chase: Option<ChaseSnapshot>,
    pub close_mode: CloseMode,
    pub series: Vec<SpreadPoint>,
    pub started_ms: u64,
    pub finished_ms: Option<u64>,
    pub events: Vec<EngineEvent>,
    /// Funding-Flip Auto-Exit, when enabled.
    pub funding_guard: Option<FundingGuardView>,
}

struct Leg {
    spec: MarketSpec,
    /// true when the opening trade of this leg is a buy
    buy_to_open: bool,
    /// signed position: positive = long. A spot leg holds what its fills delivered: the size
    /// bought minus the fee the exchange kept in the token.
    pos: Decimal,
    /// cash flow from trading (negative after buying), excluding fees
    cash: f64,
    /// every fee of the leg in USD, including those paid in the token
    fees: f64,
    /// the part of `fees` a spot buy paid in the token: already missing from `pos`, so the PnL
    /// (which marks `pos`) does not charge it again
    fees_in_kind: f64,
    /// the part of `fees` that went to the builder
    builder_fees: f64,
    /// funding payments booked to the leg (positive: received)
    funding: f64,
    opened_sz: f64,
    opened_notional: f64,
    target_sz: Decimal,
    bid: Option<Decimal>,
    ask: Option<Decimal>,
    ref_mid: f64,
    close_inflight: Option<u64>,
    close_retries: u32,
    close_retry_at: u64,
    /// "try later" answers in a row for this leg's close (rate limit, local refusal)
    close_backoff: u32,
    dust: bool,
    /// what the fill stream has shown of the pair's own trades on this leg (signed), and the time of the newest one:
    /// `pos` runs ahead of it while the fills of an answered IOC are still on their way
    streamed: Decimal,
    last_fill_ms: u64,
    /// how many trades of the pair have opened or added to the leg
    entries: u32,
    /// what was taken off the leg because the exchange had nothing to close there (a size), and the price it was
    /// counted at
    gone: Decimal,
    gone_at: f64,
    /// something was: the stream may still tell of the trade that took it, after the pair is closed too
    written_off: bool,
    /// a close outside the pair the stream told of before the answer that brings what it closed (a size), and its price
    owed: Decimal,
    owed_at: f64,
    /// all that trades outside the pair closed of the leg (a size): it is not opened again
    by_hand: Decimal,
}

impl Leg {
    fn new(spec: MarketSpec, buy_to_open: bool, target_sz: Decimal, ref_mid: f64) -> Self {
        Leg {
            spec,
            buy_to_open,
            pos: Decimal::ZERO,
            cash: 0.0,
            fees: 0.0,
            fees_in_kind: 0.0,
            builder_fees: 0.0,
            funding: 0.0,
            opened_sz: 0.0,
            opened_notional: 0.0,
            target_sz,
            bid: None,
            ask: None,
            ref_mid,
            close_inflight: None,
            close_retries: 0,
            close_retry_at: 0,
            close_backoff: 0,
            dust: false,
            streamed: Decimal::ZERO,
            last_fill_ms: 0,
            entries: 0,
            gone: Decimal::ZERO,
            gone_at: 0.0,
            written_off: false,
            owed: Decimal::ZERO,
            owed_at: 0.0,
            by_hand: Decimal::ZERO,
        }
    }

    fn mid(&self) -> Option<f64> {
        Some((to_f64(self.bid?) + to_f64(self.ask?)) / 2.0)
    }

    /// The mid, else the side of the book there is, else the entry price, else the price at the
    /// start: never zero, so a position is never valued at $0 for want of a price.
    fn mark_px(&self) -> f64 {
        self.mid()
            .or_else(|| self.bid.or(self.ask).map(to_f64))
            .or_else(|| self.entry_px())
            .unwrap_or(self.ref_mid)
    }

    /// `pnl`, at `mark_px` when the book has no mid.
    fn pnl_marked(&self) -> f64 {
        self.pnl().unwrap_or_else(|| {
            self.cash + to_f64(self.pos) * self.mark_px() - (self.fees - self.fees_in_kind)
        })
    }

    fn apply(&mut self, is_buy: bool, sz: Decimal, at: f64) {
        // A close of the pair's own heard of late, after the exchange had nothing left to close (see `write_off`): that
        // part is off the leg already, and only its price was not known.
        let known = if is_buy == self.buy_to_open {
            Decimal::ZERO
        } else {
            (sz - self.pos.abs()).max(Decimal::ZERO).min(self.gone)
        };
        if !known.is_zero() {
            self.gone -= known;
            self.reprice(is_buy, known, self.gone_at, at);
        }
        let sz = sz - known;
        let signed = if is_buy { sz } else { -sz };
        let before = self.pos.abs();
        self.pos += signed;
        if self.pos.abs() > before {
            // A late fill grew the position: whatever was left as dust is a position again.
            self.dust = false;
        }
        self.cash -= to_f64(signed) * at;
        if is_buy == self.buy_to_open {
            self.entries += 1;
            self.opened_sz += to_f64(sz);
            self.opened_notional += to_f64(sz) * at;
            let back = sz.min(self.owed);
            if !back.is_zero() {
                self.owed -= back;
                self.apply(!is_buy, back, self.owed_at);
            }
        }
    }

    /// A trade outside the pair closed `sz` of the leg. What no answer has brought into the leg yet is taken off when
    /// it comes.
    fn close_outside(&mut self, sz: Decimal, at: f64) {
        self.by_hand += sz;
        let held = if self.buy_to_open {
            self.pos
        } else {
            -self.pos
        };
        let now = sz.min(held.max(Decimal::ZERO) + self.gone);
        if !now.is_zero() {
            self.apply(!self.buy_to_open, now, at);
        }
        let later = sz - now;
        if !later.is_zero() {
            let before = to_f64(self.owed) * self.owed_at;
            self.owed += later;
            self.owed_at = (before + to_f64(later) * at) / to_f64(self.owed);
        }
    }

    /// The exchange has nothing to close on the leg's side: what the pair still counted there is not on the account.
    /// Counted as closed at the price of the moment, as nobody told the pair of the trade that took it. Returns its
    /// size.
    fn write_off(&mut self) -> Decimal {
        let sz = self.pos.abs();
        if sz.is_zero() {
            return sz;
        }
        let at = self.mark_px();
        self.apply(self.pos < Decimal::ZERO, sz, at);
        let before = to_f64(self.gone) * self.gone_at;
        self.gone += sz;
        self.written_off = true;
        self.gone_at = (before + to_f64(sz) * at) / to_f64(self.gone);
        self.close_retries = 0;
        sz
    }

    /// A part already counted at one price filled at another.
    fn reprice(&mut self, is_buy: bool, sz: Decimal, was: f64, at: f64) {
        let signed = if is_buy { sz } else { -sz };
        self.cash -= to_f64(signed) * (at - was);
        if is_buy == self.buy_to_open {
            self.opened_notional += to_f64(sz) * (at - was);
        }
    }

    fn entry_px(&self) -> Option<f64> {
        (self.opened_sz > 0.0).then(|| self.opened_notional / self.opened_sz)
    }

    fn pnl(&self) -> Option<f64> {
        let fees = self.fees - self.fees_in_kind;
        if self.pos.is_zero() {
            return Some(self.cash - fees);
        }
        Some(self.cash + to_f64(self.pos) * self.mid()? - fees)
    }

    /// What a close may trade: a perp's whole position (reduce-only guards it); on spot what the
    /// pair holds rounded down to the lot, never more, since nothing on the exchange stops a spot
    /// sell from eating into other tokens of the account.
    fn closable(&self) -> Decimal {
        if self.spec.spot {
            px::round_sz(self.pos.max(Decimal::ZERO), self.spec.sz_decimals)
        } else {
            self.pos.abs()
        }
    }

    fn is_flat(&self) -> bool {
        self.closable() < px::lot(self.spec.sz_decimals) || self.dust
    }

    /// Books the fee of one fill. `maker` picks the schedule rate assumed when the fill does not
    /// report its fee. A spot buy pays it in the token bought: that amount comes off the position
    /// (as reported in the token, else derived from the dollar fee, else assumed) and is also
    /// counted in `fees_in_kind`.
    fn book_fee(&mut self, fill: &Fill, maker: bool, stamp: FeeStamp) {
        let at = to_f64(fill.px);
        let rate = if maker {
            self.spec.maker_fee
        } else {
            self.spec.taker_fee
        };
        if !(self.spec.spot && fill.is_buy) {
            let builder = at * to_f64(fill.sz) * self.spec.builder_rate(stamp, fill.is_buy);
            self.fees += fill.fee.unwrap_or(at * to_f64(fill.sz) * rate + builder);
            // a reported fee without a builder part carried none (a modified order)
            self.builder_fees += match (fill.fee, fill.builder_fee) {
                (_, Some(reported)) => reported,
                (Some(_), None) => 0.0,
                (None, None) => builder,
            };
            return;
        }
        let reported = fill.fee.filter(|usd| usd.is_finite());
        let in_kind = fill
            .fee_base
            .or_else(|| {
                reported
                    .filter(|_| at > 0.0)
                    .map(|usd| px::from_f64(usd / at).round_dp(FEE_DP))
            })
            .unwrap_or_else(|| (fill.sz * px::from_f64(rate)).round_dp(FEE_DP))
            .min(fill.sz);
        let usd = reported.unwrap_or(to_f64(in_kind) * at);
        self.pos -= in_kind;
        self.streamed -= in_kind;
        self.fees += usd;
        self.fees_in_kind += usd;
    }

    /// An aggressive limit price `slippage_bps` through the opposite best.
    fn aggressive_px(&self, is_buy: bool, slippage_bps: f64) -> Option<Decimal> {
        let slip = px::from_f64(slippage_bps.max(0.0) / 10_000.0);
        Some(if is_buy {
            px::round_px(
                self.ask? * (Decimal::ONE + slip),
                self.spec.grid(),
                Round::Up,
            )
        } else {
            px::round_px(
                self.bid? * (Decimal::ONE - slip),
                self.spec.grid(),
                Round::Down,
            )
        })
    }

    /// The limit of an order that closes `sz` of the leg at once. Hyperliquid judges the $10 minimum by the limit: a
    /// sale worth $10 at the bid is not priced below that, or it is refused beside a position the person has there too.
    fn close_px(&self, is_buy: bool, sz: Decimal, slippage_bps: f64) -> Option<Decimal> {
        let limit = self.aggressive_px(is_buy, slippage_bps)?;
        if is_buy || sz <= Decimal::ZERO {
            return Some(limit);
        }
        let worth = px::from_f64(MIN_ORDER_NOTIONAL) / sz;
        let floor = px::round_px(worth, self.spec.grid(), Round::Up);
        Some(if self.bid.is_some_and(|bid| floor <= bid) {
            limit.max(floor)
        } else {
            limit
        })
    }

    fn snapshot(&self) -> LegSnapshot {
        LegSnapshot {
            coin: self.spec.coin.clone(),
            position: px::wire(self.pos),
            target_sz: px::wire(self.target_sz),
            entry_px: self.entry_px(),
            mid: self.mid(),
            pnl_usd: self.pnl(),
            fees_usd: self.fees,
            builder_fees_usd: self.builder_fees,
            funding_usd: self.funding,
            opened_usd: self.opened_notional,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Purpose {
    Hedge,
    CloseA,
    CloseB,
    /// leg A's IOC of a synchronized entry
    EntryA,
    /// a reduce-only IOC taking off leg B what leg A did not take in a synchronized entry
    TrimB,
}

struct OwnRequest {
    purpose: Purpose,
    is_buy: bool,
    sz: Decimal,
    cloid: Cloid,
    /// What the fill stream showed for it while the request was in flight. Ignored when the
    /// answer arrives (that is definitive); the starting point if the answer is lost.
    early_filled: Decimal,
    early_cost: f64,
    /// [`Leg::entries`] of its leg when it was sent
    entries: u32,
}

/// A hedge or close IOC whose answer was lost (network error). It is settled by its fills when they cover it, or by
/// the exchange's word on it (`orderStatus` by its client id, or its final status on the order stream): fills not seen
/// yet say nothing, they may be late. Nothing is re-sent for that purpose until then.
#[derive(Debug, Clone)]
struct UncertainIoc {
    purpose: Purpose,
    cloid: Cloid,
    is_buy: bool,
    sz: Decimal,
    filled: Decimal,
    cost: f64,
    /// what the exchange says it filled
    word: Option<Decimal>,
}

/// An IOC settled by the exchange's word: what of it was counted before its fills came.
#[derive(Debug, Clone)]
struct SettledIoc {
    cloid: Cloid,
    leg_a: bool,
    is_buy: bool,
    counted: Decimal,
    unseen: Decimal,
    /// the price the unseen part was counted at
    at: f64,
}

pub struct PairsEngine {
    id: u32,
    cfg: PairConfig,
    chase: MakerChase,
    a: Leg,
    b: Leg,
    state: PairState,
    reason: String,
    close_requested: Option<String>,
    /// Mode of the close in progress (the config's unless overridden)
    close_mode: CloseMode,
    /// passive close of leg A (maker close)
    close_chase: Option<MakerChase>,
    /// live: the passive legs wait for the exchange's final order status (see
    /// [`ChaseConfig::await_order_final`])
    await_order_final: bool,
    /// the book the passive legs read shows the desk's own orders (live; see
    /// [`ChaseConfig::own_in_book`])
    own_in_book: bool,
    /// sizes when the maker close started, to keep leg B in step with leg A: leg A's position
    /// then, the part of it the passive close works (a spot leg's is rounded down to the lot), and
    /// leg B's position
    close_a_from: Decimal,
    close_a_total: Decimal,
    close_b_total: Decimal,
    /// FLATTEN ALL keeping the spot: only the perp leg is closed (see `close_perp_only`)
    keep_spot: bool,
    /// the host paused the passive legs (`set_paused`)
    paused: bool,
    /// maker close gave up (canceled / failed): finish as a taker
    close_fallback: bool,
    close_started_ms: Option<u64>,
    /// when the pair first saw the passive close over: a taker sell of a spot leg waits for the
    /// fill stream to be complete past it
    close_ended_ms: Option<u64>,
    /// since when the close has been waiting for the entry order to go away, and whether it gave
    /// up waiting (see `ENTRY_STOP_WAIT_MS`)
    entry_stop_since: Option<u64>,
    entry_stop_overdue: bool,
    /// latest full book of leg A, so a passive close starts from real depth
    last_book_a: Option<L2Book>,
    /// a failure found while handling a result; acted on in the next `step`
    pending_failure: Option<String>,
    /// a hedge refused for good, found while handling its result; acted on in the next `step`
    /// (see `hedge_refused`)
    pending_refusal: Option<String>,
    /// A carry unwinding itself after its hedge was refused for good: the refusal. Kept once the
    /// pair is Reverted, so a late fill of the entry is sold back the same way.
    reverting: Option<String>,
    /// the unwind has sold spot: what it cannot sell after that is dust, not a failure
    revert_sold: bool,
    /// since when the unwind has had a leg it cannot price (no bid on the spot, no ask on the perp)
    revert_stalled_since: Option<u64>,
    /// when the unwind sent its last IOC: it ends once the fill stream has brought their fees
    revert_last_ioc_ms: u64,
    /// since when a TP/SL level has been continuously breached
    breach_since: Option<u64>,

    requests: HashMap<u64, OwnRequest>,
    next_req: u64,
    seq: u64,
    hedge_inflight: Option<u64>,
    uncertain: Vec<UncertainIoc>,
    settled: VecDeque<SettledIoc>,
    /// the fill stream is known to be complete up to this time (set by the host)
    fills_watermark_ms: u64,
    hedge_retries: u32,
    hedge_retry_at: u64,
    /// "try later" answers in a row for the hedge, and since when the hedge has been held back
    /// by them
    hedge_backoff: u32,
    hedge_blocked_since: Option<u64>,
    /// when the oldest still-unhedged leg-A fill arrived
    unhedged_since: Option<u64>,
    hedges: u32,
    last_hedge_ms: Option<u64>,
    max_hedge_ms: Option<u64>,
    last_hedge_timing: Timing,
    /// synchronized entry: both IOCs sent, leg A's in flight, what leg A's IOCs filled, and the
    /// reduce-only IOC taking off leg B what leg A did not take
    sync_sent: bool,
    entry_ioc: Option<u64>,
    a_taker_filled: Decimal,
    trim_inflight: Option<u64>,
    trim_retries: u32,
    trim_retry_at: u64,
    trim_backoff: u32,
    /// since when the synchronized entry has waited for a price on both legs, and the take-back
    /// for a price on leg B (the hedge's own wait is reset by every step without a hedge due)
    sync_wait_since: Option<u64>,
    trim_blocked_since: Option<u64>,

    series: VecDeque<SpreadPoint>,
    last_sample_ms: u64,
    events: VecDeque<EngineEvent>,
    started_ms: u64,
    finished_ms: Option<u64>,
    funding: FundingFlipGuard,
    /// funding settlements booked so far and the newest one's time (the amounts are on the legs)
    funding_payments: u32,
    last_funding_ms: Option<u64>,
    /// the settlement times booked last, to count a settlement once over both legs
    funding_times: VecDeque<u64>,
    /// when the first fill of the pair arrived
    held_since_ms: Option<u64>,
    /// the pair's own events that the host mirrors into its execution log (funding flip)
    notes: Vec<EngineEvent>,
    /// a leg was closed, whole or in part, by a trade that is not the pair's: leg B is not hedged up again
    outside: bool,
    /// the exchange's id of the order that did it last: one order may fill in many trades
    outside_oid: Option<u64>,
}

/// What a trade outside a pair left of it (see [`PairsEngine::closed_outside`]).
#[derive(Debug, Clone, PartialEq)]
pub enum Outside {
    /// the pair goes on with what is left of its legs; `first`: the first trade of that order, the one to tell aloud
    Reduced { text: String, first: bool },
    /// nothing is left for the pair to close: it is over, and it sent nothing
    Over(String),
}

impl PairsEngine {
    pub fn new(
        id: u32,
        mut cfg: PairConfig,
        spec_a: MarketSpec,
        spec_b: MarketSpec,
        mid_a: f64,
        mid_b: f64,
        now_ms: u64,
    ) -> Result<Self, String> {
        if cfg.leg_a == cfg.leg_b {
            return Err("the two legs must be different markets".into());
        }
        match cfg.kind {
            PairKind::Spread => {
                if let Some(spot) = [&spec_a, &spec_b].into_iter().find(|spec| spec.spot) {
                    return Err(format!("{} is a spot market: a spread trades two perps (spot is hedged against its perp with a carry)", spot.coin));
                }
            }
            PairKind::Carry => {
                if !spec_a.spot {
                    return Err(format!(
                        "a carry buys the token on spot: leg A must be a spot market, {} is a perp",
                        spec_a.coin
                    ));
                }
                if spec_b.spot {
                    return Err(format!("a carry hedges with a perp short: leg B must be a perp, {} is a spot market", spec_b.coin));
                }
                if !cfg.long_spread {
                    return Err(
                        "a carry buys the spot and shorts the perp: spot cannot be sold short"
                            .into(),
                    );
                }
                cfg.beta = 1.0;
                if cfg.entry == PairEntry::Synchronized {
                    return Err(
                        "a carry buys its spot passively: a synchronized entry is for two perps"
                            .into(),
                    );
                }
            }
        }
        // `!(x > 0.0)` refuses NaN too; infinities are refused explicitly. A NaN mid once got past
        // both checks and sized leg B at zero: a naked leg A.
        if !(mid_a > 0.0) || !(mid_b > 0.0) || !mid_a.is_finite() || !mid_b.is_finite() {
            return Err("no price yet for one of the legs".into());
        }
        if !(cfg.usd_per_leg > 0.0)
            || !(cfg.beta > 0.0)
            || !cfg.usd_per_leg.is_finite()
            || !cfg.beta.is_finite()
        {
            return Err("size and beta must be positive".into());
        }
        // see `size_for_usd`: a $10 leg must not round down below the minimum
        let (total_a, total_b) = match cfg.kind {
            PairKind::Spread => (
                size_for_usd(cfg.usd_per_leg, mid_a, spec_a.sz_decimals),
                size_for_usd(cfg.usd_per_leg * cfg.beta, mid_b, spec_b.sz_decimals),
            ),
            // the same base quantity on both legs, on the coarser of the two lot grids
            PairKind::Carry => {
                let both = size_for_usd(
                    cfg.usd_per_leg,
                    mid_a,
                    spec_a.sz_decimals.min(spec_b.sz_decimals),
                );
                (both, both)
            }
        };
        if to_f64(total_a) * mid_a < MIN_ORDER_NOTIONAL
            || to_f64(total_b) * mid_b < MIN_ORDER_NOTIONAL
        {
            return Err("each leg must be worth at least $10".into());
        }

        let mut chase_cfg = ChaseConfig::new(cfg.leg_a.clone(), cfg.long_spread, total_a);
        chase_cfg.offset_ticks = cfg.offset_ticks;
        chase_cfg.max_chase_bps = cfg.max_chase_bps;
        chase_cfg.fee = cfg.fee_a;
        chase_cfg.reprice_mode = cfg.reprice_mode;
        chase_cfg.shield.enabled = cfg.shield_enabled;
        chase_cfg.slice_sz = cfg
            .slice_usd
            .filter(|usd| *usd > 0.0)
            .map(|usd| px::round_sz(px::from_f64(usd / mid_a), spec_a.sz_decimals))
            .filter(|sz| *sz > Decimal::ZERO);
        let chase = MakerChase::new(id, chase_cfg, spec_a.clone(), now_ms).with_leg(LEG_A_ENTRY);

        let close_mode = cfg.close_mode;
        let mut engine = PairsEngine {
            id,
            close_mode,
            a: Leg::new(spec_a, cfg.long_spread, total_a, mid_a),
            b: Leg::new(spec_b, !cfg.long_spread, total_b, mid_b),
            cfg,
            chase,
            state: PairState::Opening,
            reason: String::new(),
            close_requested: None,
            close_chase: None,
            await_order_final: false,
            own_in_book: true,
            close_a_from: Decimal::ZERO,
            close_a_total: Decimal::ZERO,
            close_b_total: Decimal::ZERO,
            keep_spot: false,
            paused: false,
            close_fallback: false,
            close_started_ms: None,
            close_ended_ms: None,
            entry_stop_since: None,
            entry_stop_overdue: false,
            last_book_a: None,
            pending_failure: None,
            pending_refusal: None,
            reverting: None,
            revert_sold: false,
            revert_stalled_since: None,
            revert_last_ioc_ms: 0,
            breach_since: None,
            requests: HashMap::new(),
            next_req: OWN_REQ_BASE,
            seq: 0,
            hedge_inflight: None,
            uncertain: Vec::new(),
            settled: VecDeque::new(),
            fills_watermark_ms: 0,
            hedge_retries: 0,
            hedge_retry_at: 0,
            hedge_backoff: 0,
            hedge_blocked_since: None,
            unhedged_since: None,
            hedges: 0,
            last_hedge_ms: None,
            max_hedge_ms: None,
            last_hedge_timing: Timing::default(),
            sync_sent: false,
            entry_ioc: None,
            a_taker_filled: Decimal::ZERO,
            trim_inflight: None,
            trim_retries: 0,
            trim_retry_at: 0,
            trim_backoff: 0,
            sync_wait_since: None,
            trim_blocked_since: None,
            series: VecDeque::new(),
            last_sample_ms: 0,
            events: VecDeque::new(),
            started_ms: now_ms,
            finished_ms: None,
            funding: FundingFlipGuard::default(),
            funding_payments: 0,
            last_funding_ms: None,
            funding_times: VecDeque::new(),
            held_since_ms: None,
            notes: Vec::new(),
            outside: false,
            outside_oid: None,
        };
        let text = match engine.cfg.kind {
            PairKind::Spread => {
                let direction = if engine.cfg.long_spread {
                    "LONG"
                } else {
                    "SHORT"
                };
                let how = if engine.cfg.entry == PairEntry::Synchronized {
                    format!(
                        " - synchronized entry: both legs at once as IOCs within {} bps",
                        engine.cfg.hedge_slippage_bps
                    )
                } else {
                    String::new()
                };
                format!(
                    "open {direction} spread: {} {} vs {} {}{how}",
                    px::wire(total_a),
                    engine.cfg.leg_a,
                    px::wire(total_b),
                    engine.cfg.leg_b
                )
            }
            PairKind::Carry => format!(
                "open carry: buy {} {} on spot, short {} {}",
                px::wire(total_a),
                engine.cfg.leg_a,
                px::wire(total_b),
                engine.cfg.leg_b
            ),
        };
        engine.log(now_ms, "start", text, Timing::default());
        if engine.cfg.entry == PairEntry::Synchronized {
            // leg A is entered by an IOC: its passive chase never posts
            let unsent = engine.chase.cancel(now_ms);
            debug_assert!(unsent.is_empty());
        }
        Ok(engine)
    }

    /// Live: the passive legs (entry and maker close) wait for the exchange's final order status
    /// before posting again, see [`ChaseConfig::await_order_final`]. The host sets this from the
    /// execution mode; paper fills arrive with the answer.
    pub fn with_await_order_final(mut self, on: bool) -> Self {
        self.await_order_final = on;
        self.chase.set_await_order_final(on);
        self
    }

    pub fn awaits_order_final(&self) -> bool {
        self.await_order_final
    }

    /// Paper: the book the passive legs read never shows the desk's own orders, see
    /// [`ChaseConfig::own_in_book`]. The host sets this from the execution mode.
    pub fn with_own_in_book(mut self, on: bool) -> Self {
        self.own_in_book = on;
        self.chase.set_own_in_book(on);
        self
    }

    /// A public trade print (live), passed to the passive legs. They re-price with cancel +
    /// replace while a fill of their order may be in transit, see [`MakerChase::on_trade`].
    pub fn on_trade(&mut self, trade: &hl_core::ws::Trade, now_ms: u64) {
        self.chase.on_trade(trade, now_ms);
        if let Some(close) = self.close_chase.as_mut() {
            close.on_trade(trade, now_ms);
        }
    }

    /// The exchange's final status of one of the pair's orders (`orderUpdates`; `filled` is the
    /// original size minus the remaining size), routed to the passive leg that owns it. The pair's
    /// own IOCs (hedge, taker close) are sized from their answers; one whose answer was lost is
    /// settled by this word, whether it came on the stream or was asked for (`unknown_orders`).
    pub fn on_order_final(&mut self, cloid: &Cloid, filled: Decimal, now_ms: u64) -> Vec<ExecCmd> {
        let Some((engine_id, leg, _)) = parse_cloid(cloid) else {
            return Vec::new();
        };
        if engine_id != self.id {
            return Vec::new();
        }
        let mut out = match leg {
            LEG_A_ENTRY => self.chase.on_order_final(cloid, filled, now_ms),
            LEG_A_CLOSE => self
                .close_chase
                .as_mut()
                .map(|c| c.on_order_final(cloid, filled, now_ms))
                .unwrap_or_default(),
            _ => {
                self.ioc_word(cloid, filled.max(Decimal::ZERO), now_ms);
                Vec::new()
            }
        };
        out.extend(self.step(now_ms));
        out
    }

    /// Orders whose fate only the exchange can tell: the host asks for their status by client id and answers with
    /// [`Self::on_order_final`] (zero when it was never placed) or [`Self::on_order_open`].
    pub fn unknown_orders(&self) -> Vec<Cloid> {
        let mut out: Vec<Cloid> = self.uncertain.iter().map(|u| u.cloid).collect();
        out.extend(self.chase.unknown_orders());
        out.extend(self.close_chase.iter().flat_map(|c| c.unknown_orders()));
        out
    }

    /// An order of [`Self::unknown_orders`] rests on the book (a passive leg's: an IOC never does).
    pub fn on_order_open(&mut self, cloid: &Cloid, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = match parse_cloid(cloid) {
            Some((id, LEG_A_ENTRY, _)) if id == self.id => self.chase.on_order_open(cloid, now_ms),
            Some((id, LEG_A_CLOSE, _)) if id == self.id => match self.close_chase.as_mut() {
                Some(close) => close.on_order_open(cloid, now_ms),
                None => Vec::new(),
            },
            _ => Vec::new(),
        };
        out.extend(self.step(now_ms));
        out
    }

    /// The exchange's word on one of the pair's own IOCs.
    fn ioc_word(&mut self, cloid: &Cloid, filled: Decimal, now_ms: u64) {
        if let Some(uncertain) = self.uncertain.iter_mut().find(|u| u.cloid == *cloid) {
            uncertain.word = Some(uncertain.word.unwrap_or(filled).max(filled));
            return;
        }
        // it reached the book after the exchange had said it was not there: it counts now
        let Some(done) = self.settled.iter_mut().find(|s| s.cloid == *cloid) else {
            return;
        };
        let more = filled - done.counted;
        if more > Decimal::ZERO {
            done.counted += more;
            done.unseen += more;
            let (leg_a, is_buy, at) = (done.leg_a, done.is_buy, done.at);
            self.count_late(leg_a, is_buy, more, at, now_ms);
        }
    }

    /// Adds to a leg what one of its IOCs filled after it had been settled.
    fn count_late(&mut self, leg_a: bool, is_buy: bool, sz: Decimal, at: f64, now_ms: u64) {
        let leg = if leg_a { &mut self.a } else { &mut self.b };
        leg.apply(is_buy, sz, at);
        let text = format!(
            "a late fill of {} {} on an order settled earlier - counted in the leg",
            px::wire(sz),
            leg.spec.coin
        );
        self.log(now_ms, "sync", text, Timing::default());
        if matches!(self.state, PairState::Closed | PairState::Reverted) && !self.keep_spot {
            self.state = PairState::Closing;
            self.finished_ms = None;
        }
    }

    pub fn id(&self) -> u32 {
        self.id
    }

    /// A funding payment (or the pair's share of one) on `coin`, one of its perp legs. Booked
    /// whatever the pair's state: a payment settled while it held the leg may be read after it
    /// closed. `time_ms`: the exchange's settlement time.
    pub fn book_funding(&mut self, coin: &str, usdc: f64, time_ms: u64) {
        if !usdc.is_finite() {
            return;
        }
        let Some(leg) = [&mut self.a, &mut self.b]
            .into_iter()
            .find(|leg| leg.spec.coin == coin && !leg.spec.spot)
        else {
            return;
        };
        leg.funding += usdc;
        // Every coin of an hour is settled under one timestamp, so the two legs of a spread
        // arrive with the same time, possibly apart (a push, then a page).
        if !self.funding_times.contains(&time_ms) {
            self.funding_payments += 1;
            self.funding_times.push_back(time_ms);
            if self.funding_times.len() > 8 {
                self.funding_times.pop_front();
            }
        }
        self.last_funding_ms = Some(self.last_funding_ms.unwrap_or(0).max(time_ms));
    }

    /// Funding booked to the pair so far, USDC (positive: received).
    pub fn funding_usd(&self) -> f64 {
        self.a.funding + self.b.funding
    }

    pub fn state(&self) -> PairState {
        self.state
    }

    pub fn is_terminal(&self) -> bool {
        matches!(
            self.state,
            PairState::Closed | PairState::Reverted | PairState::Failed
        ) && self.chase.is_terminal()
            && self.close_chase.as_ref().is_none_or(|c| c.is_terminal())
    }

    /// Whether a leg still holds something the pair would close (a failed pair may).
    pub fn holds_position(&self) -> bool {
        !(self.a.is_flat() && self.b.is_flat())
    }

    /// When the pair closed, reverted or failed (cleared again if a late fill reopens it).
    pub fn finished_ms(&self) -> Option<u64> {
        self.finished_ms
    }

    /// The market of one of the pair's orders.
    pub fn coin_of(&self, cloid: &Cloid) -> &str {
        match parse_cloid(cloid) {
            Some((_, LEG_B_HEDGE | LEG_B_CLOSE, _)) => &self.cfg.leg_b,
            _ => &self.cfg.leg_a,
        }
    }

    pub fn coins(&self) -> [&str; 2] {
        [&self.cfg.leg_a, &self.cfg.leg_b]
    }

    /// The signed position this pair holds on `coin` (zero for a market it does not trade).
    pub fn position_on(&self, coin: &str) -> Decimal {
        let mut position = Decimal::ZERO;
        if self.cfg.leg_a == coin {
            position += self.a.pos;
        }
        if self.cfg.leg_b == coin {
            position += self.b.pos;
        }
        position
    }

    /// A closed pair wrote off a leg on `coin`, and the stream still shows it there: the trade that took it is on its way.
    pub fn awaits_word(&self, coin: &str) -> bool {
        matches!(self.state, PairState::Closed | PairState::Reverted)
            && !self.keep_spot
            && [(&self.cfg.leg_a, &self.a), (&self.cfg.leg_b, &self.b)]
                .into_iter()
                .any(|(leg, own)| leg == coin && own.written_off && !own.streamed.is_zero())
    }

    /// What the fill stream has shown of the pair's own position on `coin`, signed: `position_on` may run ahead of it.
    pub fn streamed_on(&self, coin: &str) -> Decimal {
        [(&self.cfg.leg_a, &self.a), (&self.cfg.leg_b, &self.b)]
            .into_iter()
            .filter(|(leg, _)| *leg == coin)
            .map(|(_, leg)| leg.streamed)
            .sum()
    }

    pub fn config(&self) -> &PairConfig {
        &self.cfg
    }

    /// Savings of the passive legs (entry, and the maker close if there is one).
    pub fn savings_parts(&self) -> Vec<crate::savings::SavingsSnapshot> {
        let mut parts = vec![self.chase.savings()];
        if let Some(close) = &self.close_chase {
            parts.push(close.savings());
        }
        parts
    }

    pub fn shield_parts(&self) -> Vec<crate::maker_chase::ShieldStats> {
        let mut parts = vec![self.chase.shield_stats().clone()];
        if let Some(close) = &self.close_chase {
            parts.push(close.shield_stats().clone());
        }
        parts
    }

    /// See `MakerChase::use_cancel_replace`: both chases, and the ones this pair starts later.
    pub fn use_cancel_replace(&mut self) {
        self.cfg.reprice_mode = RepriceMode::CancelReplace;
        self.chase.use_cancel_replace();
        if let Some(close) = self.close_chase.as_mut() {
            close.use_cancel_replace();
        }
    }

    pub fn builder_lost_on_modify(&self) -> bool {
        self.chase.builder_lost_on_modify()
            || self
                .close_chase
                .as_ref()
                .is_some_and(|c| c.builder_lost_on_modify())
    }

    /// Shield events of both chases plus the pair's funding events, for the host's execution log.
    pub fn take_notes(&mut self) -> Vec<EngineEvent> {
        let mut notes = self.chase.take_notes();
        if let Some(close) = self.close_chase.as_mut() {
            notes.extend(close.take_notes());
        }
        notes.append(&mut self.notes);
        notes
    }

    /// Net funding of this pair from the two legs' hourly rates, in percent APR: what
    /// [`PairsEngine::on_funding`] takes. A carry collects the perp's funding on its short and
    /// pays nothing on the spot, whatever `funding_a` says.
    pub fn net_funding_apr(&self, funding_a: f64, funding_b: f64) -> f64 {
        match self.cfg.kind {
            PairKind::Spread => {
                pair_net_funding_apr(self.cfg.long_spread, self.cfg.beta, funding_a, funding_b)
            }
            PairKind::Carry => pair_net_funding_apr(true, 1.0, 0.0, funding_b),
        }
    }

    /// The pair's current net funding (simple annual percent on the leg-A notional, see
    /// [`pair_net_funding_apr`]). With the guard on, a rate that stays below its threshold for the
    /// sustain window closes the pair: maker close, taker fallback.
    pub fn on_funding(&mut self, net_apr_pct: f64, now_ms: u64) -> Vec<ExecCmd> {
        let Some(cfg) = self.cfg.funding_guard else {
            return Vec::new();
        };
        if !matches!(self.state, PairState::Opening | PairState::Open)
            || self.close_requested.is_some()
        {
            return Vec::new();
        }
        // the window is for a pair that is on: while a leg is still going on, the rate is only
        // noted, and the clock starts with the first reading after "both legs in place"
        if self.state == PairState::Opening {
            self.funding.hold(net_apr_pct);
            return Vec::new();
        }
        if !self.funding.update(&cfg, net_apr_pct, now_ms) {
            return Vec::new();
        }
        let reason = format!(
            "funding flip: net funding {net_apr_pct:+.1}% APR stayed below {:.1}% for {} - auto-unwind (maker close, taker fallback)",
            cfg.min_net_apr_pct,
            sustain_words(cfg.sustain_ms)
        );
        self.log(now_ms, "funding", reason.clone(), Timing::default());
        self.notes.push(EngineEvent {
            t_ms: now_ms,
            kind: "funding",
            text: reason,
            timing: Timing::default(),
        });
        self.close("funding flip", Some(CloseMode::Maker), now_ms)
    }

    pub fn on_book(&mut self, book: &L2Book, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = Vec::new();
        for leg in [&mut self.a, &mut self.b] {
            if leg.spec.coin == book.coin {
                leg.bid = book.best_bid().map(|l| l.px);
                leg.ask = book.best_ask().map(|l| l.px);
            }
        }
        if book.coin == self.cfg.leg_a {
            self.last_book_a = Some(book.clone());
            out.extend(self.chase.on_book(book, now_ms));
            out.extend(self.sync_spot_close(now_ms));
            if let Some(close) = self.close_chase.as_mut() {
                out.extend(close.on_book(book, now_ms));
            }
        }
        out.extend(self.step(now_ms));
        out
    }

    /// Oracle price update (feeds the chases' shields).
    pub fn on_ctx(&mut self, coin: &str, oracle_px: f64, now_ms: u64) -> Vec<ExecCmd> {
        if coin != self.cfg.leg_a {
            return Vec::new();
        }
        let mut out = self.chase.on_ctx(oracle_px, now_ms);
        if let Some(close) = self.close_chase.as_mut() {
            out.extend(close.on_ctx(oracle_px, now_ms));
        }
        out.extend(self.step(now_ms));
        out
    }

    pub fn on_tick(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = self.chase.on_tick(now_ms);
        out.extend(self.sync_spot_close(now_ms));
        if let Some(close) = self.close_chase.as_mut() {
            out.extend(close.on_tick(now_ms));
        }
        // (one point after the end, with what the pair came to: the series keeps its last 15 minutes, and a pair that is
        // over went on being drawn until nothing of its own life was left in it)
        let drawn_whole = self.is_terminal()
            && !self.holds_position()
            && self.finished_ms.is_some_and(|t| self.last_sample_ms > t);
        if !drawn_whole && now_ms.saturating_sub(self.last_sample_ms) >= 1_000 {
            self.last_sample_ms = now_ms;
            self.sample(now_ms);
        }
        out.extend(self.step(now_ms));
        out
    }

    pub fn on_fill(&mut self, fill: &Fill, now_ms: u64) -> Vec<ExecCmd> {
        let Some((engine_id, leg, _)) = fill.cloid.as_ref().and_then(parse_cloid) else {
            return Vec::new();
        };
        if engine_id != self.id {
            return Vec::new();
        }
        self.held_since_ms.get_or_insert(if fill.time_ms > 0 {
            fill.time_ms
        } else {
            now_ms
        });
        let own = match leg {
            LEG_B_HEDGE | LEG_B_CLOSE => Some(&mut self.b),
            LEG_A_ENTRY | LEG_A_CLOSE | LEG_A_CLOSE_TAKER | LEG_A_ENTRY_TAKER => Some(&mut self.a),
            _ => None,
        };
        if let Some(own) = own {
            own.streamed += if fill.is_buy { fill.sz } else { -fill.sz };
            own.last_fill_ms = own.last_fill_ms.max(fill.time_ms);
        }
        let mut out = Vec::new();
        match leg {
            LEG_A_ENTRY => {
                let before = self.chase.filled();
                out.extend(self.chase.on_fill(fill, now_ms));
                // the chase drops replayed fills; only count new ones
                if self.chase.filled() > before {
                    self.a.apply(fill.is_buy, fill.sz, to_f64(fill.px));
                    self.a.book_fee(fill, true, self.cfg.fee_a);
                    self.unhedged_since.get_or_insert(now_ms);
                    // A fill still in transit when the pair closed (stalled user stream): close
                    // it too rather than leave it open and unhedged. After a close that keeps the
                    // spot it stays with the spot; after a revert it is sold back too.
                    if self.state == PairState::Closed && self.keep_spot {
                        let text = format!(
                            "{} {} filled after the close - kept with the spot",
                            px::wire(fill.sz),
                            self.cfg.leg_a
                        );
                        self.log(now_ms, "close", text, Timing::default());
                    } else if matches!(self.state, PairState::Closed | PairState::Reverted)
                        && !self.a.is_flat()
                    {
                        self.state = PairState::Closing;
                        self.finished_ms = None;
                        let text = format!(
                            "{} {} filled after the close - closing it too",
                            px::wire(fill.sz),
                            self.cfg.leg_a
                        );
                        self.log(now_ms, "close", text, Timing::default());
                    }
                }
            }
            // Quantities come from the order response (definitive for an IOC); the stream only
            // adds the exact fee.
            LEG_B_HEDGE | LEG_B_CLOSE => {
                self.b.book_fee(fill, false, self.cfg.fee_b);
                self.note_uncertain_fill(fill, now_ms);
            }
            // passive close: the chase owns the order, count only the fills it accepts
            LEG_A_CLOSE => {
                if let Some(close) = self.close_chase.as_mut() {
                    let before = close.filled();
                    out.extend(close.on_fill(fill, now_ms));
                    if close.filled() > before {
                        self.a.apply(fill.is_buy, fill.sz, to_f64(fill.px));
                        self.a.book_fee(fill, true, self.cfg.fee_a);
                    }
                }
            }
            // taker close: the quantity came with the IOC response, only the fee is new
            LEG_A_CLOSE_TAKER => {
                self.a.book_fee(fill, false, self.cfg.fee_a);
                self.note_uncertain_fill(fill, now_ms);
            }
            // synchronized entry of leg A: the same, an IOC
            LEG_A_ENTRY_TAKER => {
                self.a.book_fee(fill, false, self.cfg.fee_a);
                self.note_uncertain_fill(fill, now_ms);
            }
            _ => {}
        }
        out.extend(self.step(now_ms));
        out
    }

    /// A trade of the account that is not this pair's took from the position a leg is part of: `after` is what the
    /// account holds on that market once the trade is done, by the exchange's own word on that trade (never a read of
    /// the account, which may be missing or behind). The leg cannot be more than that. What the trade took is counted
    /// as closed at its price, so the pair never sells it a second time out of a position the person opens later.
    ///
    /// Judged in every state a leg can be held in, against what the fill stream has shown of the leg: the stream has the
    /// account's trades in their order, while an answer may have run ahead of it or be on its way still. An entry that
    /// is still working is stopped, and so is a passive close sized on what is there no more: the host lets the pair act
    /// at once (`after_outside`). A spot leg is judged the same way: `after` is the balance of the token then, and what
    /// the person sold of tokens they had besides leaves the leg whole. None: the trade took nothing from the pair.
    ///
    /// A pair that is closed counts such a trade in silence, when a leg of it was written off before the stream told of
    /// the trade: a fill of its own that comes later still would else open the leg again, and be closed out of what the
    /// person has bought since.
    pub fn closed_outside(&mut self, fill: &Fill, after: Decimal, now_ms: u64) -> Option<Outside> {
        let over = matches!(self.state, PairState::Closed | PairState::Reverted);
        if over && !self.awaits_word(&fill.coin) {
            return None;
        }
        let failed = self.state == PairState::Failed;
        let closing = self.is_closing();
        let answered = self.requests.is_empty() && self.uncertain.is_empty();
        let on_a = self.cfg.leg_a == fill.coin;
        let leg = if on_a {
            &mut self.a
        } else if self.cfg.leg_b == fill.coin {
            &mut self.b
        } else {
            return None;
        };
        let long = leg.streamed > Decimal::ZERO;
        if leg.streamed.is_zero()
            || long != leg.buy_to_open
            || fill.is_buy == long
            // older than a fill of the pair's own: `after` does not know of that one
            || (fill.time_ms > 0 && fill.time_ms < leg.last_fill_ms)
        {
            return None;
        }
        let there = if long { after } else { -after };
        let mut taken = leg.streamed.abs() - there.max(Decimal::ZERO);
        if !answered || leg.streamed != leg.pos {
            // more than this trade took is put right only when nothing of the pair's own is on its way
            taken = taken.min(fill.sz);
        }
        if taken <= Decimal::ZERO {
            return None;
        }
        leg.close_outside(taken, to_f64(fill.px));
        leg.streamed += if long { -taken } else { taken };
        if over {
            return None;
        }
        let short_gone = leg.is_flat() && !leg.spec.spot;
        self.outside = true;
        let took = format!(
            "{} {} was closed outside the pair",
            px::wire(taken),
            fill.coin
        );
        let first = self.outside_oid.replace(fill.oid) != Some(fill.oid);
        if closing {
            // the post-only order at work is for the size the leg had
            let resting = on_a && self.close_chase.as_ref().is_some_and(|c| !c.is_terminal());
            if resting {
                self.close_mode = CloseMode::Taker;
            }
            let how = if resting {
                ", at the market now: its post-only order was for the size before"
            } else {
                ""
            };
            let text = format!("{took} while the pair was closing: it closes what is left{how}");
            self.log(now_ms, "outside", text.clone(), Timing::default());
            return Some(Outside::Reduced { text, first });
        }
        // an entry or a hedge that may still bring something in
        let on_its_way = !answered || !self.chase.is_terminal();
        let over = if self.a.is_flat() && self.b.is_flat() {
            Some(if on_its_way && !failed {
                format!("{took}: nothing is left of the pair, and what it still had on its way is taken back")
            } else {
                format!("{took}: nothing is left of the pair, and it sent nothing")
            })
        } else if self.cfg.kind == PairKind::Carry && short_gone && !failed {
            // without its short the spot is the person's to keep or to sell, as after a FLATTEN ALL that keeps it
            self.keep_spot = true;
            Some(format!(
                "{took}: the spot stays in the wallet with nothing against it"
            ))
        } else {
            None
        };
        if let Some(reason) = over {
            if failed {
                // it stays a pair that failed, with nothing left for its card to close
                self.reason = format!("{} - since then {reason}", self.reason);
                self.log(now_ms, "outside", reason.clone(), Timing::default());
            } else if on_its_way {
                self.close_requested = Some(reason.clone());
                self.close_mode = CloseMode::Taker;
                self.log(now_ms, "outside", reason.clone(), Timing::default());
            } else {
                self.finish(PairState::Closed, reason.clone(), now_ms);
            }
            return Some(Outside::Over(reason));
        }
        let left = format!(
            "{} {} and {} {}",
            px::wire(self.a.pos),
            self.cfg.leg_a,
            px::wire(self.b.pos),
            self.cfg.leg_b
        );
        let text = if failed {
            format!("{took}: {left} are left of the failed pair")
        } else if self.state == PairState::Opening {
            format!("{took}: the entry is stopped, the pair goes on with {left}, and does not make it up")
        } else {
            format!("{took}: the pair goes on with {left}, and does not make it up")
        };
        self.log(now_ms, "outside", text.clone(), Timing::default());
        Some(Outside::Reduced { text, first })
    }

    /// What the pair does at once after [`Self::closed_outside`]. Not a tick: that lets a passive leg post again on the
    /// size it had, before it is taken off.
    pub fn after_outside(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        self.step(now_ms)
    }

    /// Closing, or asked to and about to.
    pub fn is_closing(&self) -> bool {
        self.state == PairState::Closing
            || (matches!(self.state, PairState::Opening | PairState::Open)
                && self.close_requested.is_some())
    }

    pub fn on_exec_result(
        &mut self,
        req_id: u64,
        result: ExecResult,
        timing: Timing,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        let mut out = Vec::new();
        if req_id < CLOSE_REQ_BASE {
            out.extend(self.chase.on_exec_result(req_id, result, timing, now_ms));
        } else if req_id < OWN_REQ_BASE {
            if let Some(close) = self.close_chase.as_mut() {
                out.extend(close.on_exec_result(req_id, result, timing, now_ms));
            }
        } else if let Some(request) = self.requests.remove(&req_id) {
            match request.purpose {
                Purpose::Hedge => self.on_hedge_result(request, result, timing, now_ms),
                Purpose::CloseA | Purpose::CloseB => {
                    self.on_close_result(request, result, timing, now_ms)
                }
                Purpose::EntryA => self.on_entry_result(request, result, timing, now_ms),
                Purpose::TrimB => self.on_trim_result(request, result, timing, now_ms),
            }
        }
        out.extend(self.step(now_ms));
        out
    }

    /// "Close Pair": stop accumulating and flatten both legs. `mode` overrides the configured
    /// close mode; a taker request while a maker close runs converts it. A taker close already
    /// in progress (stop loss, timed-out maker close) is never turned back into a passive one:
    /// its IOCs may be in flight, and a passive order next to them would close the same leg twice.
    pub fn close(&mut self, reason: &str, mode: Option<CloseMode>, now_ms: u64) -> Vec<ExecCmd> {
        if let Some(mode) = mode {
            let taker_running =
                self.state == PairState::Closing && self.close_mode == CloseMode::Taker;
            if !(taker_running && mode == CloseMode::Maker) {
                self.close_mode = mode;
            }
        }
        if self.state == PairState::Closing
            && self.close_mode == CloseMode::Taker
            && self.close_chase.as_ref().is_some_and(|c| !c.is_terminal())
        {
            self.log(
                now_ms,
                "close",
                "switching to taker close".into(),
                Timing::default(),
            );
            let mut out = self
                .close_chase
                .as_mut()
                .map(|c| c.cancel(now_ms))
                .unwrap_or_default();
            out.extend(self.step(now_ms));
            return out;
        }
        if matches!(self.state, PairState::Opening | PairState::Open)
            && self.close_requested.is_none()
        {
            self.close_requested = Some(reason.to_string());
            self.log(
                now_ms,
                "close",
                format!("close requested: {reason}"),
                Timing::default(),
            );
        } else if self.state == PairState::Failed && !(self.a.is_flat() && self.b.is_flat()) {
            // a failed pair may still hold positions: let the user flatten what is left
            self.close_requested = Some(reason.to_string());
            self.state = PairState::Closing;
            self.finished_ms = None;
            self.hedge_retries = 0;
            self.a.close_retries = 0;
            self.b.close_retries = 0;
            // the user's close from here, no longer the carry's own unwind
            self.reverting = None;
            self.revert_stalled_since = None;
            self.log(
                now_ms,
                "close",
                format!("flattening after failure: {reason}"),
                Timing::default(),
            );
        }
        self.step(now_ms)
    }

    /// FLATTEN ALL that keeps the spot: stops the entry, stops a passive close that is selling
    /// the spot, and closes the perp leg alone as a taker (reduce-only). The pair then ends
    /// Closed, and its reason says how much spot was kept. A spread has no spot leg: both legs
    /// are closed as takers, as by `close`.
    pub fn close_perp_only(&mut self, reason: &str, now_ms: u64) -> Vec<ExecCmd> {
        if self.cfg.kind == PairKind::Carry
            && !matches!(self.state, PairState::Closed | PairState::Reverted)
            && !self.keep_spot
        {
            self.keep_spot = true;
            self.log(
                now_ms,
                "close",
                "closing the perp leg only: the spot stays in the wallet".into(),
                Timing::default(),
            );
        }
        self.close(reason, Some(CloseMode::Taker), now_ms)
    }

    /// The host's word that what held a close back is over (the cancels of the resting orders
    /// that held the tokens were confirmed): a leg that was told to wait is tried now, not at
    /// the end of its back-off. Nothing changes for a pair that was not waiting.
    pub fn retry_close_now(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if self.state != PairState::Closing {
            return Vec::new();
        }
        let mut waited = false;
        for leg in [&mut self.a, &mut self.b] {
            if leg.close_backoff > 0 && leg.close_retry_at > now_ms {
                leg.close_retry_at = now_ms;
                waited = true;
            }
        }
        if !waited {
            return Vec::new();
        }
        self.step(now_ms)
    }

    /// The host's word that the fill stream is complete up to `watermark_ms`. It advances while
    /// the user stream is connected and caught up and stops during an outage.
    pub fn set_fills_watermark(&mut self, watermark_ms: u64, now_ms: u64) -> Vec<ExecCmd> {
        if watermark_ms <= self.fills_watermark_ms {
            return Vec::new();
        }
        self.fills_watermark_ms = watermark_ms;
        // what waits for the stream: unconfirmed IOCs, a held passive close of the spot, a spot
        // sale after a passive close, and the end of a carry's unwind (the fees of its IOCs)
        let mut out = self.sync_spot_close(now_ms);
        let spot_sale = self.state == PairState::Closing
            && (self.close_ended_ms.is_some() || self.reverting.is_some());
        if !spot_sale {
            return out;
        }
        out.extend(self.step(now_ms));
        out
    }

    /// Client ids of the orders this pair owns or may own right now.
    pub fn claimed_cloids(&self) -> Vec<Cloid> {
        let mut out = self.chase.claimed_cloids();
        if let Some(close) = &self.close_chase {
            out.extend(close.claimed_cloids());
        }
        out
    }

    /// Client ids of the orders this pair believes are resting.
    pub fn resting_cloids(&self) -> Vec<Cloid> {
        let mut out = self.chase.resting_cloids();
        if let Some(close) = &self.close_chase {
            out.extend(close.resting_cloids());
        }
        out
    }

    /// One of the pair's resting orders is no longer on the book (found at a re-sync).
    pub fn on_order_gone(&mut self, cloid: Cloid, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = self.chase.on_order_gone(cloid, now_ms);
        if let Some(close) = self.close_chase.as_mut() {
            out.extend(close.on_order_gone(cloid, now_ms));
        }
        out.extend(self.step(now_ms));
        out
    }

    /// A fill of one of the pair's own IOCs (hedge or taker close). Its size only counts if the
    /// IOC's answer was lost. A fill that arrives while the request is still in flight (the usual
    /// order when an answer times out) is remembered for that case. One that arrives after the exchange's word had
    /// settled the IOC gives that part its real price, and what the word did not name is added to the leg.
    fn note_uncertain_fill(&mut self, fill: &Fill, now_ms: u64) {
        let cost = to_f64(fill.sz) * to_f64(fill.px);
        if let Some(uncertain) = self
            .uncertain
            .iter_mut()
            .find(|u| Some(u.cloid) == fill.cloid)
        {
            uncertain.filled += fill.sz;
            uncertain.cost += cost;
        } else if let Some(request) = self
            .requests
            .values_mut()
            .find(|r| Some(r.cloid) == fill.cloid)
        {
            request.early_filled += fill.sz;
            request.early_cost += cost;
        } else if let Some(done) = self
            .settled
            .iter_mut()
            .find(|s| Some(s.cloid) == fill.cloid)
        {
            let known = done.unseen.min(fill.sz);
            let more = fill.sz - known;
            done.unseen -= known;
            done.counted += more;
            let (leg_a, is_buy, was) = (done.leg_a, done.is_buy, done.at);
            let px = to_f64(fill.px);
            let leg = if leg_a { &mut self.a } else { &mut self.b };
            leg.reprice(is_buy, known, was, px);
            if more > Decimal::ZERO {
                self.count_late(leg_a, is_buy, more, px, now_ms);
            }
        }
    }

    fn has_uncertain(&self, purpose: Purpose) -> bool {
        self.uncertain.iter().any(|u| u.purpose == purpose)
    }

    /// Settles the unconfirmed IOCs that their fills cover or the exchange has given its word on.
    fn resolve_uncertain(&mut self, now_ms: u64) {
        if self.uncertain.is_empty() {
            return;
        }
        let (settled, waiting): (Vec<UncertainIoc>, Vec<UncertainIoc>) =
            std::mem::take(&mut self.uncertain)
                .into_iter()
                .partition(|u| u.filled >= u.sz || u.word.is_some());
        self.uncertain = waiting;
        for mut u in settled {
            let leg_a = matches!(u.purpose, Purpose::CloseA | Purpose::EntryA);
            let leg = if leg_a { &self.a } else { &self.b };
            // what the exchange says it filled and no fill has shown yet: at the price of the fills seen, else the market's
            let unseen = (u.word.unwrap_or(u.filled) - u.filled).max(Decimal::ZERO);
            let avg_px = if u.filled > Decimal::ZERO {
                u.cost / to_f64(u.filled)
            } else {
                leg.mid().unwrap_or(leg.ref_mid)
            };
            u.filled += unseen;
            self.settled.push_back(SettledIoc {
                cloid: u.cloid,
                leg_a,
                is_buy: u.is_buy,
                counted: u.filled,
                unseen,
                at: avg_px,
            });
            while self.settled.len() > SETTLED_KEEP {
                self.settled.pop_front();
            }
            let label = match u.purpose {
                Purpose::Hedge => "hedge",
                Purpose::CloseA => "close of leg A",
                Purpose::CloseB => "close of leg B",
                Purpose::EntryA => "entry of leg A",
                Purpose::TrimB => "take-back of leg B",
            };
            let leg = if matches!(u.purpose, Purpose::CloseA | Purpose::EntryA) {
                &mut self.a
            } else {
                &mut self.b
            };
            if u.filled > Decimal::ZERO {
                leg.apply(u.is_buy, u.filled, avg_px);
                self.revert_sold |= u.purpose == Purpose::CloseA && self.reverting.is_some();
            }
            match u.purpose {
                Purpose::Hedge => {
                    if u.filled > Decimal::ZERO {
                        self.hedges += 1;
                    }
                    if u.filled < u.sz {
                        self.hedge_retries += 1;
                    } else {
                        self.hedge_retries = 0;
                        self.unhedged_since = None;
                    }
                }
                Purpose::CloseA | Purpose::CloseB => {
                    if u.filled < u.sz {
                        leg.close_retries += 1;
                    } else {
                        leg.close_retries = 0;
                    }
                }
                Purpose::EntryA => self.a_taker_filled += u.filled,
                Purpose::TrimB => {
                    if u.filled < u.sz {
                        self.trim_retries += 1;
                    } else {
                        self.trim_retries = 0;
                    }
                }
            }
            let text = format!(
                "unconfirmed {label} settled by {}: {} of {} filled",
                match u.word {
                    Some(_) => "the exchange's word on it",
                    None => "its fills",
                },
                px::wire(u.filled),
                px::wire(u.sz)
            );
            self.log(now_ms, "sync", text, Timing::default());
        }
    }

    /// Pauses or resumes the passive legs (HIP-3 guard). Hedging of what already filled is never
    /// paused.
    pub fn set_paused(&mut self, paused: bool, now_ms: u64) -> Vec<ExecCmd> {
        self.paused = paused;
        let mut out = self.chase.set_paused(paused, now_ms);
        if self.a.spec.spot {
            out.extend(self.sync_spot_close(now_ms));
        } else if let Some(close) = self.close_chase.as_mut() {
            out.extend(close.set_paused(paused, now_ms));
        }
        out.extend(self.step(now_ms));
        out
    }

    /// Whether the passive close of a spot leg must be held: the pair is paused, or the fill
    /// stream is behind. A fill of the close still on its way would leave the next order sized on
    /// tokens already sold, and nothing caps a spot sell.
    fn spot_close_held(&self, now_ms: u64) -> bool {
        let behind = self.fills_watermark_ms > 0
            && now_ms.saturating_sub(self.fills_watermark_ms) > FILLS_BEHIND_MS;
        self.a.spec.spot && (self.paused || behind)
    }

    /// Holds or releases the passive close of a spot leg (see `spot_close_held`).
    fn sync_spot_close(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let hold = self.spot_close_held(now_ms);
        match self.close_chase.as_mut() {
            Some(close)
                if self.a.spec.spot && !close.is_terminal() && close.is_paused() != hold =>
            {
                close.set_paused(hold, now_ms)
            }
            _ => Vec::new(),
        }
    }

    /// What leg A has bought or sold to open, by the entry's own count.
    fn entered(&self) -> Decimal {
        self.chase.filled() + self.a_taker_filled
    }

    /// `hedge_target` for what is left of leg A once trades outside the pair took from it, less what they closed of
    /// leg B: that is not opened again, and what the pair itself has not hedged yet still is.
    fn hedge_wanted(&self) -> Decimal {
        let target = self.hedge_target();
        let (entered, gone) = (self.entered(), self.a.by_hand);
        let target = if gone.is_zero() || entered.is_zero() {
            target
        } else {
            let left = (entered - gone).max(Decimal::ZERO) / entered;
            px::round_sz(target * left, self.b.spec.sz_decimals)
        };
        (target - self.b.by_hand).max(Decimal::ZERO)
    }

    /// Size of leg B that should exist for the amount of leg A filled so far.
    fn hedge_target(&self) -> Decimal {
        if self.a.target_sz.is_zero() {
            return Decimal::ZERO;
        }
        if self.cfg.kind == PairKind::Carry {
            // the base quantity bought, before the fee the exchange kept in the token
            return px::round_sz(
                self.chase.filled().min(self.a.target_sz),
                self.b.spec.sz_decimals,
            );
        }
        // a synchronized entry sends leg B for its whole size together with leg A's IOC
        if self.cfg.entry == PairEntry::Synchronized
            && self.sync_sent
            && (self.entry_ioc.is_some() || self.has_uncertain(Purpose::EntryA))
        {
            return self.b.target_sz;
        }
        let progress = (self.entered() / self.a.target_sz).min(Decimal::ONE);
        px::round_sz(self.b.target_sz * progress, self.b.spec.sz_decimals)
    }

    /// A synchronized entry that has not sent its two IOCs yet, or has one of its own out (in
    /// flight or unconfirmed).
    fn sync_busy(&self) -> bool {
        self.cfg.entry == PairEntry::Synchronized
            && ((!self.sync_sent && self.close_requested.is_none())
                || self.entry_ioc.is_some()
                || self.has_uncertain(Purpose::EntryA)
                || self.trim_inflight.is_some()
                || self.has_uncertain(Purpose::TrimB))
    }

    /// What leg B holds beyond what leg A's fills call for, once leg A's IOC of a synchronized
    /// entry is settled: taken off again. A part below $10 that is not the whole leg cannot be
    /// traded and stays (the legs are then matched to within that crumb).
    fn trim_due(&self) -> Decimal {
        if self.cfg.entry != PairEntry::Synchronized
            || !self.sync_sent
            || self.entry_ioc.is_some()
            || self.has_uncertain(Purpose::EntryA)
        {
            return Decimal::ZERO;
        }
        let have = self.b.pos.abs();
        let excess = px::round_sz(
            (have - self.hedge_target()).max(Decimal::ZERO),
            self.b.spec.sz_decimals,
        );
        if excess < px::lot(self.b.spec.sz_decimals) {
            return Decimal::ZERO;
        }
        // never worth $0 for want of one side of the book: the pair would be "in place" with the excess on it
        // (a long excess is sold: what the bid gives for it is what the order can be worth)
        let bid = self.b.bid.filter(|_| self.b.buy_to_open).map(to_f64);
        let worth = to_f64(excess) * bid.unwrap_or_else(|| self.b.mark_px());
        if excess < have && worth < MIN_ORDER_NOTIONAL {
            return Decimal::ZERO;
        }
        excess
    }

    /// Both legs of a synchronized entry go out together: leg A's IOC here, leg B's from
    /// `maybe_hedge` in the same step. Nothing goes before both books have a price.
    fn send_sync_entry(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if self.paused {
            return Vec::new();
        }
        let slippage = self.cfg.hedge_slippage_bps;
        let limit_a = self.a.aggressive_px(self.a.buy_to_open, slippage);
        let priced_b = self.b.aggressive_px(self.b.buy_to_open, slippage).is_some();
        let Some(limit_a) = limit_a.filter(|_| priced_b) else {
            let since = *self.sync_wait_since.get_or_insert(now_ms);
            if now_ms.saturating_sub(since) >= HEDGE_BLOCKED_MAX_MS {
                let missing = if limit_a.is_none() {
                    &self.cfg.leg_a
                } else {
                    &self.cfg.leg_b
                };
                let text = format!(
                    "no price on {missing} for {} s: the synchronized entry was not sent",
                    HEDGE_BLOCKED_MAX_MS / 1000
                );
                return self.fail(text, now_ms);
            }
            return Vec::new();
        };
        self.sync_wait_since = None;
        self.sync_sent = true;
        let (is_buy, sz) = (self.a.buy_to_open, self.a.target_sz);
        let (req_id, cloid) = self.own_request(Purpose::EntryA, is_buy, sz);
        self.entry_ioc = Some(req_id);
        let text = format!(
            "synchronized entry: {} {} {} IOC @ {}, the hedge on {} in the same step",
            if is_buy { "buy" } else { "sell" },
            px::wire(sz),
            self.cfg.leg_a,
            px::wire(limit_a),
            self.cfg.leg_b
        );
        self.log(now_ms, "entry", text, Timing::default());
        vec![ExecCmd::Place {
            req_id,
            coin: self.cfg.leg_a.clone(),
            asset: self.a.spec.asset_id,
            is_buy,
            px: limit_a,
            sz,
            tif: Tif::Ioc,
            reduce_only: false,
            cloid,
        }]
    }

    fn on_entry_result(
        &mut self,
        request: OwnRequest,
        result: ExecResult,
        timing: Timing,
        now_ms: u64,
    ) {
        self.entry_ioc = None;
        match result {
            ExecResult::Filled {
                total_sz, avg_px, ..
            } => {
                self.a.apply(request.is_buy, total_sz, to_f64(avg_px));
                self.a_taker_filled += total_sz;
                let side = if request.is_buy { "buy" } else { "sell" };
                let mut text = format!(
                    "entry {side} {} {} @ {}",
                    px::wire(total_sz),
                    self.cfg.leg_a,
                    px::wire(avg_px)
                );
                if total_sz < request.sz {
                    text.push_str(&format!(
                        " - {} of {} within the slippage cap: leg B is matched to it",
                        px::wire(total_sz),
                        px::wire(request.sz)
                    ));
                }
                self.log(now_ms, "entry", text, timing);
            }
            ExecResult::Rejected {
                kind: RejectKind::Transport,
                message,
            } => {
                self.uncertain.push(UncertainIoc {
                    purpose: Purpose::EntryA,
                    cloid: request.cloid,
                    is_buy: request.is_buy,
                    sz: request.sz,
                    filled: request.early_filled,
                    cost: request.early_cost,
                    word: None,
                });
                self.log(
                    now_ms,
                    "sync",
                    format!("entry of leg A not confirmed ({message}) - asking the exchange what became of it"),
                    timing,
                );
            }
            ExecResult::Rejected { message, .. } => {
                let text = format!(
                    "{} took nothing: {message} - leg B is taken back",
                    self.cfg.leg_a
                );
                self.log(now_ms, "entry", text, timing);
            }
            other => {
                self.pending_failure = Some(format!("unexpected entry result {other:?}"));
            }
        }
    }

    /// Takes off leg B what leg A did not take in a synchronized entry (reduce-only IOC).
    fn maybe_trim(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if self.trim_inflight.is_some()
            || self.has_uncertain(Purpose::TrimB)
            || self.hedge_inflight.is_some()
            || self.has_uncertain(Purpose::Hedge)
            || now_ms < self.trim_retry_at
        {
            return Vec::new();
        }
        let due = self.trim_due();
        if due.is_zero() {
            return Vec::new();
        }
        if self.trim_retries > MAX_RETRIES {
            let text = format!(
                "the excess of {} could not be taken back to match {} - LEGS ARE IMBALANCED",
                self.cfg.leg_b, self.cfg.leg_a
            );
            return self.fail(text, now_ms);
        }
        let is_buy = !self.b.buy_to_open;
        let slippage = retry_slippage_bps(self.cfg.hedge_slippage_bps, self.trim_retries);
        let Some(limit) = self.b.close_px(is_buy, due, slippage) else {
            let since = *self.trim_blocked_since.get_or_insert(now_ms);
            if now_ms.saturating_sub(since) >= HEDGE_BLOCKED_MAX_MS {
                let text = format!(
                    "no price on {} to take its excess back at for {} s - LEGS ARE IMBALANCED",
                    self.cfg.leg_b,
                    HEDGE_BLOCKED_MAX_MS / 1000
                );
                return self.fail(text, now_ms);
            }
            return Vec::new();
        };
        self.trim_blocked_since = None;
        let (req_id, cloid) = self.own_request(Purpose::TrimB, is_buy, due);
        self.trim_inflight = Some(req_id);
        vec![ExecCmd::Place {
            req_id,
            coin: self.cfg.leg_b.clone(),
            asset: self.b.spec.asset_id,
            is_buy,
            px: limit,
            sz: due,
            tif: Tif::Ioc,
            reduce_only: true,
            cloid,
        }]
    }

    fn on_trim_result(
        &mut self,
        request: OwnRequest,
        result: ExecResult,
        timing: Timing,
        now_ms: u64,
    ) {
        self.trim_inflight = None;
        if !result.is_retry_later() {
            self.trim_backoff = 0;
        }
        match result {
            ExecResult::Filled {
                total_sz, avg_px, ..
            } => {
                self.b.apply(request.is_buy, total_sz, to_f64(avg_px));
                if total_sz < request.sz {
                    self.trim_retries += 1;
                } else {
                    self.trim_retries = 0;
                }
                let side = if request.is_buy { "buy" } else { "sell" };
                let text = format!(
                    "take-back {side} {} {} @ {} reduce-only: leg B matched to leg A",
                    px::wire(total_sz),
                    self.cfg.leg_b,
                    px::wire(avg_px)
                );
                self.log(now_ms, "hedge", text, timing);
            }
            ExecResult::Rejected {
                kind: RejectKind::NoLiquidity,
                ..
            } => {
                self.trim_retries += 1;
                self.log(
                    now_ms,
                    "retry",
                    "take-back of leg B found no liquidity within the slippage cap - widening"
                        .into(),
                    timing,
                );
            }
            ExecResult::Rejected {
                kind: RejectKind::Transport,
                message,
            } => {
                self.uncertain.push(UncertainIoc {
                    purpose: Purpose::TrimB,
                    cloid: request.cloid,
                    is_buy: request.is_buy,
                    sz: request.sz,
                    filled: request.early_filled,
                    cost: request.early_cost,
                    word: None,
                });
                self.log(
                    now_ms,
                    "sync",
                    format!("take-back of leg B not confirmed ({message}) - asking the exchange what became of it"),
                    timing,
                );
            }
            ExecResult::Rejected {
                kind: RejectKind::RateLimited | RejectKind::Blocked,
                message,
            } => {
                self.trim_backoff += 1;
                self.trim_retry_at = now_ms + retry_later_backoff(self.trim_backoff);
                self.log(
                    now_ms,
                    "retry",
                    format!("take-back of leg B not sent: {message}"),
                    timing,
                );
            }
            ExecResult::Rejected { message, .. } => {
                self.pending_failure = Some(format!(
                    "taking the excess of {} back was refused: {message} - LEGS ARE IMBALANCED",
                    self.cfg.leg_b
                ));
            }
            other => {
                self.pending_failure = Some(format!("unexpected take-back result {other:?}"));
            }
        }
    }

    fn hedge_inflight_sz(&self) -> Decimal {
        self.hedge_inflight
            .and_then(|id| self.requests.get(&id))
            .map(|r| r.sz)
            .unwrap_or(Decimal::ZERO)
    }

    fn hedge_due(&self) -> Decimal {
        (self.hedge_wanted() - self.b.pos.abs() - self.hedge_inflight_sz()).max(Decimal::ZERO)
    }

    fn own_request(&mut self, purpose: Purpose, is_buy: bool, sz: Decimal) -> (u64, Cloid) {
        let req_id = self.next_req;
        self.next_req += 1;
        self.seq += 1;
        let leg = match purpose {
            Purpose::Hedge => LEG_B_HEDGE,
            Purpose::CloseA => LEG_A_CLOSE_TAKER,
            Purpose::CloseB | Purpose::TrimB => LEG_B_CLOSE,
            Purpose::EntryA => LEG_A_ENTRY_TAKER,
        };
        let cloid = make_cloid(self.id, leg, self.seq);
        let entries = match purpose {
            Purpose::CloseA | Purpose::EntryA => self.a.entries,
            Purpose::Hedge | Purpose::CloseB | Purpose::TrimB => self.b.entries,
        };
        let request = OwnRequest {
            purpose,
            is_buy,
            sz,
            cloid,
            early_filled: Decimal::ZERO,
            early_cost: 0.0,
            entries,
        };
        self.requests.insert(req_id, request);
        (req_id, cloid)
    }

    fn maybe_hedge(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if self.hedge_inflight.is_some()
            || self.has_uncertain(Purpose::Hedge)
            || now_ms < self.hedge_retry_at
        {
            return Vec::new();
        }
        let due = self.hedge_due();
        if due < px::lot(self.b.spec.sz_decimals) {
            self.unhedged_since = None;
            self.hedge_blocked_since = None;
            return Vec::new();
        }
        let is_buy = self.b.buy_to_open;
        let slippage = retry_slippage_bps(self.cfg.hedge_slippage_bps, self.hedge_retries);
        let Some(limit) = self.b.aggressive_px(is_buy, slippage) else {
            // No book on leg B to hedge into (one side empty, or none yet): wait for it, but not
            // without end - leg A is open on its own meanwhile (a testnet perp with an empty book
            // would leave a filled carry spot unhedged in OPENING, with no word).
            let since = *self.hedge_blocked_since.get_or_insert(now_ms);
            if now_ms.saturating_sub(since) >= HEDGE_BLOCKED_MAX_MS {
                let secs = HEDGE_BLOCKED_MAX_MS / 1000;
                return self.hedge_refused(
                    format!("no price on {} to hedge at for {secs} s", self.cfg.leg_b),
                    now_ms,
                );
            }
            return Vec::new();
        };
        if to_f64(due) * to_f64(limit) < MIN_ORDER_NOTIONAL {
            return Vec::new(); // a crumb: carry it until more of leg A fills
        }
        if self.hedge_retries > MAX_RETRIES {
            return self.hedge_refused("hedge could not be filled".into(), now_ms);
        }
        if self
            .hedge_blocked_since
            .is_some_and(|since| now_ms.saturating_sub(since) >= HEDGE_BLOCKED_MAX_MS)
        {
            let secs = HEDGE_BLOCKED_MAX_MS / 1000;
            return self.hedge_refused(format!("hedge could not be sent for {secs} s"), now_ms);
        }
        let (req_id, cloid) = self.own_request(Purpose::Hedge, is_buy, due);
        self.hedge_inflight = Some(req_id);
        vec![ExecCmd::Place {
            req_id,
            coin: self.cfg.leg_b.clone(),
            asset: self.b.spec.asset_id,
            is_buy,
            px: limit,
            sz: due,
            tif: Tif::Ioc,
            reduce_only: false,
            cloid,
        }]
    }

    fn on_hedge_result(
        &mut self,
        request: OwnRequest,
        result: ExecResult,
        timing: Timing,
        now_ms: u64,
    ) {
        self.hedge_inflight = None;
        if !result.is_retry_later() {
            self.hedge_backoff = 0;
            self.hedge_blocked_since = None;
        }
        match result {
            ExecResult::Filled {
                total_sz, avg_px, ..
            } => {
                self.b.apply(request.is_buy, total_sz, to_f64(avg_px));
                self.hedges += 1;
                self.last_hedge_timing = timing;
                if let Some(since) = self.unhedged_since {
                    let lag = now_ms.saturating_sub(since);
                    self.last_hedge_ms = Some(lag);
                    self.max_hedge_ms = Some(self.max_hedge_ms.unwrap_or(0).max(lag));
                }
                if total_sz < request.sz {
                    self.hedge_retries += 1;
                } else {
                    self.hedge_retries = 0;
                    self.unhedged_since = None;
                }
                let side = if request.is_buy { "buy" } else { "sell" };
                let text = format!(
                    "hedge {side} {} {} @ {}",
                    px::wire(total_sz),
                    self.cfg.leg_b,
                    px::wire(avg_px)
                );
                self.log(now_ms, "hedge", text, timing);
            }
            ExecResult::Rejected {
                kind: RejectKind::NoLiquidity,
                ..
            } => {
                self.hedge_retries += 1;
                self.log(
                    now_ms,
                    "retry",
                    "hedge found no liquidity within the slippage cap - widening".into(),
                    timing,
                );
            }
            ExecResult::Rejected {
                kind: RejectKind::Transport,
                message,
            } => {
                // It may have filled, and a second hedge would double leg B. The fill stream
                // settles it, starting from what it showed while the request was in flight.
                self.uncertain.push(UncertainIoc {
                    purpose: Purpose::Hedge,
                    cloid: request.cloid,
                    is_buy: request.is_buy,
                    sz: request.sz,
                    filled: request.early_filled,
                    cost: request.early_cost,
                    word: None,
                });
                self.log(now_ms, "sync", format!("hedge not confirmed ({message}) - asking the exchange what became of it before hedging again"), timing);
            }
            ExecResult::Rejected {
                kind: RejectKind::RateLimited | RejectKind::Blocked,
                message,
            } => {
                // never sent: no attempt used up, price not widened, just back off; held back too
                // long it fails the pair (see `maybe_hedge`)
                self.hedge_backoff += 1;
                self.hedge_retry_at = now_ms + retry_later_backoff(self.hedge_backoff);
                self.hedge_blocked_since.get_or_insert(now_ms);
                self.log(
                    now_ms,
                    "retry",
                    format!("hedge not sent: {message}"),
                    timing,
                );
            }
            ExecResult::Rejected { message, .. } => {
                self.pending_refusal = Some(format!("hedge rejected: {message}"));
            }
            other => {
                self.pending_failure = Some(format!("unexpected hedge result {other:?}"));
            }
        }
    }

    /// The hedge was refused for good: rejected, no liquidity after every retry, not sent for
    /// `HEDGE_BLOCKED_MAX_MS`, or no price on leg B to hedge at for as long. A carry holding spot
    /// sells it back rather than stay one-legged: the entry stops and both legs are closed as a
    /// taker, and the pair ends Reverted (see `drive_close`). A spread fails with its legs
    /// imbalanced, as before.
    fn hedge_refused(&mut self, refusal: String, now_ms: u64) -> Vec<ExecCmd> {
        let carry = self.cfg.kind == PairKind::Carry;
        if carry && self.state == PairState::Closing {
            // the close under way sells the spot and buys back the short anyway
            self.log(
                now_ms,
                "close",
                format!("{refusal} - the close goes on"),
                Timing::default(),
            );
            return Vec::new();
        }
        if !carry || self.a.pos <= Decimal::ZERO {
            return self.fail(format!("{refusal} - LEGS ARE IMBALANCED"), now_ms);
        }
        self.log(
            now_ms,
            "revert",
            format!("{refusal} - selling the spot back as a taker: the carry is aborted"),
            Timing::default(),
        );
        self.reverting = Some(refusal.clone());
        self.close_requested = Some(refusal);
        self.close_mode = CloseMode::Taker;
        self.state = PairState::Closing;
        self.drive_close(now_ms)
    }

    /// The unwind after a refused hedge cannot sell the spot back: the pair fails, its reason
    /// saying why and how many dollars are left unhedged (the host raises it).
    fn revert_failed(&mut self, why: String, now_ms: u64) -> Vec<ExecCmd> {
        let refusal = self.reverting.clone().unwrap_or_default();
        let unhedged = usd(self.unhedged_usd());
        self.fail(format!("{refusal} - could not sell the spot back: {why} - LEGS ARE IMBALANCED, {unhedged} unhedged"), now_ms)
    }

    fn drive_close(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = Vec::new();
        // Stop accumulating first and let any hedge in flight resolve, so the sizes are final. An
        // entry order that will not go away (cancel refused or unanswered) holds the close up for
        // ENTRY_STOP_WAIT_MS at most; after that the legs are closed as takers anyway. The entry
        // chase keeps trying to cancel, and a late fill of its order is closed as well.
        if !self.chase.is_terminal() {
            out.extend(self.chase.cancel(now_ms));
            let since = *self.entry_stop_since.get_or_insert(now_ms);
            if now_ms.saturating_sub(since) < ENTRY_STOP_WAIT_MS {
                return out;
            }
            if !self.entry_stop_overdue {
                self.entry_stop_overdue = true;
                self.close_mode = CloseMode::Taker;
                let secs = ENTRY_STOP_WAIT_MS / 1000;
                let text = format!("entry order still not confirmed canceled after {secs} s - closing the legs as takers anyway");
                self.log(now_ms, "close", text, Timing::default());
            }
        }
        // a synchronized entry's own IOCs settle first, like a hedge
        if self.hedge_inflight.is_some() || self.has_uncertain(Purpose::Hedge) || self.sync_busy() {
            return out;
        }
        // passive close being converted to a taker close: wait until its order is gone, or the
        // resting order and the IOC could both fill
        if self.close_mode == CloseMode::Taker {
            if let Some(close) = self.close_chase.as_mut().filter(|c| !c.is_terminal()) {
                out.extend(close.cancel(now_ms));
                return out;
            }
        }
        // A carry buys its perp short back before it sells the spot that short covers. In a maker
        // close the perp goes first too (as a taker, as it always did), and the spot is worked
        // passively once nothing is short any more.
        let carry = self.cfg.kind == PairKind::Carry;
        let perp_first = carry
            && self.close_mode == CloseMode::Maker
            && !self.close_fallback
            && !self.keep_spot
            && self.close_chase.is_none()
            && !self.b.is_flat();
        if self.close_mode == CloseMode::Maker
            && !self.close_fallback
            && !self.keep_spot
            && !perp_first
        {
            out.extend(self.drive_maker_close(now_ms));
            if !self.close_fallback {
                return out;
            }
        }
        // A fill of the passive close may still be on its way. Reduce-only caps a perp close at
        // what is really there; nothing caps a spot sell, so it waits until the fill stream is
        // complete past the moment that close ended.
        let spot_fills_due = match &self.close_chase {
            Some(close) if self.a.spec.spot && close.is_terminal() => {
                let ended = *self.close_ended_ms.get_or_insert(now_ms);
                self.fills_watermark_ms < ended
            }
            _ => false,
        };
        let slippage = self.cfg.hedge_slippage_bps;
        // the carry's own unwind after a refused hedge (FLATTEN ALL keeping the spot ends it)
        let reverting = self.reverting.is_some() && !self.keep_spot;
        let mut unpriced = None;
        for purpose in [Purpose::CloseA, Purpose::CloseB] {
            // A close that keeps the spot never sells it; one after a passive close waits (above);
            // a maker close of a carry sells none as a taker while the short is bought back,
            // unless that buy-back has run out of tries: the spot it covered then goes before the
            // pair fails, so the legs left are matched.
            let spot_waits = perp_first && self.b.close_retries <= MAX_RETRIES;
            if self.has_uncertain(purpose)
                || (purpose == Purpose::CloseA && (self.keep_spot || spot_fills_due || spot_waits))
            {
                continue;
            }
            let leg = if purpose == Purpose::CloseA {
                &self.a
            } else {
                &self.b
            };
            let sold_nothing = reverting && purpose == Purpose::CloseA && !self.revert_sold;
            if sold_nothing
                && leg.pos > Decimal::ZERO
                && leg.closable().is_zero()
                && self.b.is_flat()
            {
                // less than one lot was bought: there is nothing the exchange would take back
                let why = format!(
                    "the {} {} held is less than one lot",
                    px::wire(leg.pos),
                    leg.spec.coin
                );
                out.extend(self.revert_failed(why, now_ms));
                return out;
            }
            if leg.is_flat() || leg.close_inflight.is_some() || now_ms < leg.close_retry_at {
                continue;
            }
            if leg.close_retries > MAX_RETRIES {
                let coin = leg.spec.coin.clone();
                // A carry fails once the other leg has nothing in flight, so the gap it reports is
                // the one it leaves.
                let other = if purpose == Purpose::CloseA {
                    Purpose::CloseB
                } else {
                    Purpose::CloseA
                };
                let other_leg = if purpose == Purpose::CloseA {
                    &self.b
                } else {
                    &self.a
                };
                if carry && (other_leg.close_inflight.is_some() || self.has_uncertain(other)) {
                    continue;
                }
                // An IOC already built for the other leg in this pass is registered as in flight,
                // so it has to go out; dropping it would leave that leg unclosable.
                out.extend(if reverting {
                    self.revert_failed(
                        format!("{coin} not filled after {} tries", MAX_RETRIES + 1),
                        now_ms,
                    )
                } else if carry {
                    let unhedged = usd(self.unhedged_usd());
                    self.fail(
                        format!(
                            "could not close {coin} - POSITION STILL OPEN, {unhedged} unhedged"
                        ),
                        now_ms,
                    )
                } else {
                    self.fail(
                        format!("could not close {coin} - POSITION STILL OPEN"),
                        now_ms,
                    )
                });
                return out;
            }
            let is_buy = leg.pos < Decimal::ZERO;
            let mut sz = leg.closable();
            // In any close of a carry the spot sold never exceeds what the perp short still open
            // does not cover: the rest waits for the short's buy-back, so a buy-back that fails
            // leaves the legs matched, not the short naked.
            let held_back = carry && purpose == Purpose::CloseA && !self.b.is_flat();
            if held_back {
                sz = sz.min(px::round_sz(
                    (self.a.pos + self.b.pos).max(Decimal::ZERO),
                    self.a.spec.sz_decimals,
                ));
                if sz < px::lot(self.a.spec.sz_decimals) {
                    continue;
                }
            }
            let Some(mut limit) =
                leg.close_px(is_buy, sz, retry_slippage_bps(slippage, leg.close_retries))
            else {
                if reverting {
                    unpriced = Some(format!(
                        "no {} on {} to close at",
                        if is_buy { "ask" } else { "bid" },
                        leg.spec.coin
                    ));
                }
                continue;
            };
            let (coin, asset, spot) = (leg.spec.coin.clone(), leg.spec.asset_id, leg.spec.spot);
            // A full close below $10 is allowed on a perp (reduce-only), never on spot: the sell
            // is priced no lower than what keeps it worth $10, and if even the bid cannot do that,
            // what is left is dust.
            if spot {
                let floor = px::round_px(
                    px::from_f64(MIN_ORDER_NOTIONAL) / sz,
                    leg.spec.grid(),
                    Round::Up,
                );
                if leg.bid.is_none_or(|bid| floor > bid) {
                    if held_back {
                        continue; // the rest goes once the short is bought back
                    }
                    if sold_nothing {
                        // nothing sold yet: the spot bought cannot be sold back at all
                        let worth = usd(leg.bid.map_or(0.0, |bid| to_f64(sz * bid)));
                        let why = format!(
                            "the {} {coin} held is worth {worth} at the bid, below the $10 minimum",
                            px::wire(self.a.pos)
                        );
                        out.extend(self.revert_failed(why, now_ms));
                        return out;
                    }
                    let leg = if purpose == Purpose::CloseA {
                        &mut self.a
                    } else {
                        &mut self.b
                    };
                    leg.dust = true;
                    self.log(
                        now_ms,
                        "close",
                        format!(
                            "{coin}: the remaining {} is below the $10 minimum - left as dust",
                            px::wire(sz)
                        ),
                        Timing::default(),
                    );
                    continue;
                }
                limit = limit.max(floor);
            }
            let (req_id, cloid) = self.own_request(purpose, is_buy, sz);
            let leg = if purpose == Purpose::CloseA {
                &mut self.a
            } else {
                &mut self.b
            };
            leg.close_inflight = Some(req_id);
            if reverting {
                self.revert_last_ioc_ms = now_ms;
            }
            // spot has no reduce-only orders: `closable` keeps the sell within what is held
            out.push(ExecCmd::Place {
                req_id,
                coin,
                asset,
                is_buy,
                px: limit,
                sz,
                tif: Tif::Ioc,
                reduce_only: !spot,
                cloid,
            });
        }
        // An unwind does not wait for a price for ever: the spot stays unhedged meanwhile.
        match unpriced {
            Some(what) => {
                let since = *self.revert_stalled_since.get_or_insert(now_ms);
                if now_ms.saturating_sub(since) >= HEDGE_BLOCKED_MAX_MS {
                    out.extend(self.revert_failed(
                        format!("{what} for {} s", HEDGE_BLOCKED_MAX_MS / 1000),
                        now_ms,
                    ));
                    return out;
                }
            }
            None => self.revert_stalled_since = None,
        }
        let a_done = self.keep_spot || self.a.is_flat();
        if a_done
            && self.b.is_flat()
            && self.a.close_inflight.is_none()
            && self.b.close_inflight.is_none()
            && self.uncertain.is_empty()
        {
            if reverting {
                // The reason gives the net of the round trip: it waits for the fees of the last
                // IOCs, which come with their fills.
                if self.revert_last_ioc_ms > 0
                    && self.fills_watermark_ms < self.revert_last_ioc_ms + LAST_FEES_MS
                {
                    return out;
                }
                let refusal = self.reverting.clone().unwrap_or_default();
                let reason = format!(
                    "hedge refused: spot sold back, pair reverted, net {} ({refusal})",
                    signed_usd(self.net_usd())
                );
                self.finish(PairState::Reverted, reason, now_ms);
                return out;
            }
            let mut reason = self
                .close_requested
                .clone()
                .unwrap_or_else(|| "closed".into());
            if self.keep_spot && self.a.pos > Decimal::ZERO {
                reason = format!(
                    "{reason} - perp leg closed, spot kept ({} {} stays in the wallet)",
                    px::wire(self.a.pos),
                    self.cfg.leg_a
                );
            }
            // a perp's rest is refused only beside a position that is not the pair's: nobody watches it from here on
            for leg in [&self.a, &self.b] {
                if leg.dust && !leg.spec.spot && !leg.pos.is_zero() {
                    reason = format!(
                        "{reason} - {} {} is left on the account with no stop: Hyperliquid refuses an order below $10",
                        px::wire(leg.pos.abs()),
                        leg.spec.coin
                    );
                }
            }
            self.finish(PairState::Closed, reason, now_ms);
        }
        out
    }

    /// Maker close: leg A passively, leg B in step with it.
    fn drive_maker_close(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = Vec::new();
        if self.close_chase.is_none() {
            if self.a.is_flat() {
                // nothing to work out passively (e.g. close during entry, before any fill)
                self.close_fallback = true;
                return out;
            }
            self.close_a_from = self.a.pos.abs();
            self.close_a_total = self.a.closable();
            self.close_b_total = self.b.pos.abs();
            let mut cfg = ChaseConfig::new(
                self.cfg.leg_a.clone(),
                self.a.pos < Decimal::ZERO,
                self.close_a_total,
            );
            cfg.offset_ticks = self.cfg.offset_ticks;
            cfg.max_chase_bps = self.cfg.max_chase_bps;
            // a spot leg has no reduce-only orders: its size is what it holds, to the lot
            cfg.reduce_only = !self.a.spec.spot;
            cfg.fee = self.cfg.fee_a;
            cfg.reprice_mode = self.cfg.reprice_mode;
            if self.a.spec.spot {
                // `batchModify` sizes the replacement on the fills seen so far, which a fill on
                // its way can make too large (nothing caps a spot sell), and it drops the builder
                // code, which a spot sell pays
                cfg.reprice_mode = RepriceMode::CancelReplace;
            }
            cfg.shield.enabled = self.cfg.shield_enabled;
            cfg.slice_sz = self.chase.config().slice_sz;
            cfg.await_order_final = self.await_order_final;
            cfg.own_in_book = self.own_in_book;
            let mut close = MakerChase::new(self.id, cfg, self.a.spec.clone(), now_ms)
                .with_leg(LEG_A_CLOSE)
                .with_req_base(CLOSE_REQ_BASE);
            if self.spot_close_held(now_ms) {
                out.extend(close.set_paused(true, now_ms));
            }
            // start from the last real book, else the chase starts on the next update
            if let Some(book) = self.last_book_a.clone() {
                out.extend(close.on_book(&book, now_ms));
            }
            let text = format!(
                "maker close: working {} {} passively (taker after {} s)",
                px::wire(self.close_a_total),
                self.cfg.leg_a,
                self.cfg.maker_close_timeout_ms / 1000
            );
            self.log(now_ms, "close", text, Timing::default());
            self.close_chase = Some(close);
            self.close_started_ms = Some(now_ms);
        }
        out.extend(self.sync_spot_close(now_ms));

        // out of time: pull the passive order, the taker path flattens what is left
        let timed_out = self.close_started_ms.is_some_and(|started| {
            now_ms.saturating_sub(started) >= self.cfg.maker_close_timeout_ms
        });
        if timed_out && self.close_chase.as_ref().is_some_and(|c| !c.is_terminal()) {
            let secs = self.cfg.maker_close_timeout_ms / 1000;
            self.log(
                now_ms,
                "close",
                format!("maker close not done after {secs} s - finishing as taker"),
                Timing::default(),
            );
            self.close_mode = CloseMode::Taker;
            out.extend(
                self.close_chase
                    .as_mut()
                    .map(|c| c.cancel(now_ms))
                    .unwrap_or_default(),
            );
            return out;
        }

        // keep leg B in step with what has been closed on leg A
        let a_closed = (self.close_a_from - self.a.pos.abs()).max(Decimal::ZERO);
        let progress = if self.close_a_total.is_zero() {
            Decimal::ONE
        } else {
            (a_closed / self.close_a_total).min(Decimal::ONE)
        };
        let b_target = px::round_sz(self.close_b_total * progress, self.b.spec.sz_decimals);
        let b_closed = (self.close_b_total - self.b.pos.abs()).max(Decimal::ZERO);
        let due = (b_target - b_closed)
            .max(Decimal::ZERO)
            .min(self.b.pos.abs());
        if self.b.close_inflight.is_none()
            && !self.has_uncertain(Purpose::CloseB)
            && now_ms >= self.b.close_retry_at
            && due >= px::lot(self.b.spec.sz_decimals)
        {
            let is_buy = self.b.pos < Decimal::ZERO;
            let slippage = retry_slippage_bps(self.cfg.hedge_slippage_bps, self.b.close_retries);
            if let Some(limit) = self.b.close_px(is_buy, due, slippage) {
                if to_f64(due) * to_f64(limit) >= MIN_ORDER_NOTIONAL
                    || b_target >= self.close_b_total
                {
                    let (coin, asset) = (self.b.spec.coin.clone(), self.b.spec.asset_id);
                    let (req_id, cloid) = self.own_request(Purpose::CloseB, is_buy, due);
                    self.b.close_inflight = Some(req_id);
                    out.push(ExecCmd::Place {
                        req_id,
                        coin,
                        asset,
                        is_buy,
                        px: limit,
                        sz: due,
                        tif: Tif::Ioc,
                        reduce_only: true,
                        cloid,
                    });
                }
            }
        }

        let finished = self.close_chase.as_ref().is_some_and(|c| c.is_terminal());
        if finished {
            let outcome = self.close_chase.as_ref().and_then(|c| c.outcome());
            match outcome {
                Some(ChaseOutcome::Done) if self.a.is_flat() => {
                    // leg A done passively; what is left of B is finished as a taker below
                    self.close_fallback = true;
                    self.log(
                        now_ms,
                        "close",
                        "maker close of leg A complete".into(),
                        Timing::default(),
                    );
                }
                _ => {
                    self.close_fallback = true;
                    self.log(
                        now_ms,
                        "close",
                        "maker close ended early - finishing as taker".into(),
                        Timing::default(),
                    );
                }
            }
        }
        out
    }

    fn on_close_result(
        &mut self,
        request: OwnRequest,
        result: ExecResult,
        timing: Timing,
        now_ms: u64,
    ) {
        let leg = if request.purpose == Purpose::CloseA {
            &mut self.a
        } else {
            &mut self.b
        };
        leg.close_inflight = None;
        if !result.is_retry_later() {
            leg.close_backoff = 0;
        }
        let coin = leg.spec.coin.clone();
        match result {
            ExecResult::Filled {
                total_sz, avg_px, ..
            } => {
                leg.apply(request.is_buy, total_sz, to_f64(avg_px));
                self.revert_sold |= request.purpose == Purpose::CloseA
                    && self.reverting.is_some()
                    && total_sz > Decimal::ZERO;
                // Attempts count failures in a row, so a complete fill starts over (each in-step
                // close of a maker close is a new order, not a retry of the last one).
                if total_sz < request.sz {
                    leg.close_retries += 1;
                } else {
                    leg.close_retries = 0;
                }
                let text = format!(
                    "closed {} {coin} @ {}",
                    px::wire(total_sz),
                    px::wire(avg_px)
                );
                self.log(now_ms, "close", text, timing);
            }
            ExecResult::Rejected {
                kind: RejectKind::MinNotional,
                ..
            } if leg.closable() <= request.sz => {
                leg.dust = true;
                self.log(
                    now_ms,
                    "close",
                    format!("{coin}: remainder is below the $10 minimum - left as dust"),
                    timing,
                );
            }
            ExecResult::Rejected {
                kind: RejectKind::MinNotional,
                ..
            } => {
                // the position grew while that order was in flight (late fill): close what is
                // there now
                self.log(now_ms, "close", format!("{coin}: the position grew while a close below $10 was in flight - closing the rest"), timing);
            }
            ExecResult::Rejected {
                kind: RejectKind::Transport,
                message,
            } => {
                // Reduce-only, so a second close could not over-close, but the size is only known
                // once the fill stream settles it (from what it showed in flight).
                self.uncertain.push(UncertainIoc {
                    purpose: request.purpose,
                    cloid: request.cloid,
                    is_buy: request.is_buy,
                    sz: request.sz,
                    filled: request.early_filled,
                    cost: request.early_cost,
                    word: None,
                });
                self.log(now_ms, "sync", format!("close of {coin} not confirmed ({message}) - asking the exchange what became of it"), timing);
            }
            ExecResult::Rejected {
                kind: RejectKind::RateLimited | RejectKind::Blocked,
                message,
            } => {
                // never sent: back off without using up an attempt or widening the price
                leg.close_backoff += 1;
                leg.close_retry_at = now_ms + retry_later_backoff(leg.close_backoff);
                self.log(
                    now_ms,
                    "retry",
                    format!("close of {coin} not sent: {message}"),
                    timing,
                );
            }
            // Closed outside the pair, or netted away. A rest kept here would be tried again until the pair fails with
            // "POSITION STILL OPEN" over an empty account, and the next close would take what the person opens there
            // later. The other leg goes on closing.
            // A fill of the entry that came while this close was on its way may have filled after the exchange judged
            // the close (the entry's order was still resting): that much is there, and one more close asks for it.
            ExecResult::Rejected { message, .. }
                if !leg.spec.spot
                    && leg.entries == request.entries
                    && crate::is_nothing_to_reduce(&message) =>
            {
                let gone = leg.write_off();
                if gone.is_zero() {
                    return;
                }
                let what = format!(
                    "{} {coin} of the pair was not on the account any more, nothing to close there",
                    px::wire(gone)
                );
                self.close_requested = self
                    .close_requested
                    .take()
                    .map(|reason| format!("{reason} - {what}"));
                self.log(now_ms, "outside", what, timing);
            }
            ExecResult::Rejected { message, .. } => {
                leg.close_retries += 1;
                leg.close_retry_at = now_ms + 300 * leg.close_retries as u64;
                self.log(
                    now_ms,
                    "retry",
                    format!("close of {coin} not filled: {message}"),
                    timing,
                );
            }
            other => {
                leg.close_retries += 1;
                self.log(
                    now_ms,
                    "retry",
                    format!("unexpected close result {other:?}"),
                    timing,
                );
            }
        }
    }

    fn pnl_usd(&self) -> Option<f64> {
        Some(self.a.pnl()? + self.b.pnl()?)
    }

    fn pnl_pct(&self) -> Option<f64> {
        Some(self.pnl_usd()? / self.cfg.usd_per_leg * 100.0)
    }

    fn step(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = Vec::new();
        self.resolve_uncertain(now_ms);
        if let Some(reason) = self.pending_failure.take() {
            return self.fail(reason, now_ms);
        }
        if let Some(refusal) = self.pending_refusal.take() {
            return self.hedge_refused(refusal, now_ms);
        }
        match self.state {
            PairState::Opening => {
                if self.outside && !self.chase.is_terminal() {
                    // the person closed a part of it by hand: no more is bought
                    out.extend(self.chase.cancel(now_ms));
                }
                if self.cfg.entry == PairEntry::Synchronized
                    && !self.sync_sent
                    && self.close_requested.is_none()
                {
                    out.extend(self.send_sync_entry(now_ms));
                    if self.state != PairState::Opening {
                        return out;
                    }
                }
                out.extend(self.maybe_hedge(now_ms));
                if self.state != PairState::Opening {
                    return out; // the hedge failed
                }
                out.extend(self.maybe_trim(now_ms));
                if self.state != PairState::Opening {
                    return out;
                }
                let entry_finished = self.chase.is_terminal()
                    && self.hedge_inflight.is_none()
                    && !self.has_uncertain(Purpose::Hedge)
                    && !self.sync_busy();
                // What is left to hedge once the entry is over is a crumb below the minimum.
                // ...and nothing of leg B is left to take back (a synchronized entry)
                let hedged = (self.hedge_due() < px::lot(self.b.spec.sz_decimals)
                    || self
                        .b
                        .aggressive_px(self.b.buy_to_open, 0.0)
                        .is_some_and(|limit| {
                            to_f64(self.hedge_due()) * to_f64(limit) < MIN_ORDER_NOTIONAL
                        }))
                    && self.trim_due().is_zero();
                if self.close_requested.is_some() {
                    self.state = PairState::Closing;
                    out.extend(self.drive_close(now_ms));
                } else if entry_finished && hedged {
                    // leg A closed by hand, leg B not: the pair goes on with it
                    let nothing_in = self.a.pos.is_zero() && !(self.outside && !self.b.is_flat());
                    if nothing_in && self.cfg.entry == PairEntry::Synchronized {
                        let reason = format!(
                            "synchronized entry: {} took nothing within {} bps - leg B was taken back",
                            self.cfg.leg_a, self.cfg.hedge_slippage_bps
                        );
                        self.finish(PairState::Closed, reason, now_ms);
                    } else if nothing_in {
                        let reason = match self.chase.outcome() {
                            Some(ChaseOutcome::Failed) => {
                                format!("entry failed: {}", self.chase.snapshot().reason)
                            }
                            _ => "entry canceled before any fill".to_string(),
                        };
                        let state = if self.chase.outcome() == Some(ChaseOutcome::Failed) {
                            PairState::Failed
                        } else {
                            PairState::Closed
                        };
                        self.finish(state, reason, now_ms);
                    } else {
                        self.state = PairState::Open;
                        self.log(
                            now_ms,
                            "open",
                            if self.outside {
                                "the entry is stopped: the pair goes on with what is left".into()
                            } else {
                                "both legs in place".into()
                            },
                            Timing::default(),
                        );
                    }
                }
            }
            PairState::Open => {
                // a fill of the entry that arrives after the entry ended is hedged like any other
                out.extend(self.maybe_hedge(now_ms));
                if self.state != PairState::Open {
                    return out; // the hedge failed
                }
                if self.close_requested.is_none() {
                    let breach = self.pnl_pct().and_then(|pct| {
                        if self.cfg.tp_pct.is_some_and(|tp| tp > 0.0 && pct >= tp) {
                            Some((format!("take profit at {pct:+.2}%"), false))
                        } else if self.cfg.sl_pct.is_some_and(|sl| sl > 0.0 && pct <= -sl) {
                            Some((format!("stop loss at {pct:+.2}%"), true))
                        } else {
                            None
                        }
                    });
                    match breach {
                        Some((reason, is_stop)) => {
                            let since = *self.breach_since.get_or_insert(now_ms);
                            if now_ms.saturating_sub(since) >= self.cfg.trigger_confirm_ms {
                                if is_stop {
                                    // Getting out beats saving the spread.
                                    self.close_mode = CloseMode::Taker;
                                }
                                self.close_requested = Some(reason);
                            }
                        }
                        None => self.breach_since = None,
                    }
                }
                if let Some(reason) = self.close_requested.clone() {
                    self.state = PairState::Closing;
                    self.log(
                        now_ms,
                        "close",
                        format!("closing: {reason}"),
                        Timing::default(),
                    );
                    out.extend(self.drive_close(now_ms));
                }
            }
            PairState::Closing => out.extend(self.drive_close(now_ms)),
            PairState::Closed | PairState::Reverted | PairState::Failed => {}
        }
        out
    }

    /// Fails the pair and pulls the leg-A order so the imbalance cannot grow.
    fn fail(&mut self, reason: String, now_ms: u64) -> Vec<ExecCmd> {
        self.finish(PairState::Failed, reason, now_ms);
        let mut out = self.chase.cancel(now_ms);
        if let Some(close) = self.close_chase.as_mut() {
            out.extend(close.cancel(now_ms));
        }
        out
    }

    fn finish(&mut self, state: PairState, reason: String, now_ms: u64) {
        if matches!(
            self.state,
            PairState::Closed | PairState::Reverted | PairState::Failed
        ) {
            return;
        }
        self.state = state;
        self.reason = reason.clone();
        self.finished_ms = Some(now_ms);
        let kind = match state {
            PairState::Failed => "failed",
            PairState::Reverted => "reverted",
            _ => "closed",
        };
        // What a failed pair still holds may be one leg unhedged (an unwind that failed holds
        // spot), and a carry that sold its spot back is no longer running: the host raises both,
        // not only this card.
        let loud = match state {
            PairState::Failed => self.holds_position() || self.reverting.is_some(),
            PairState::Reverted => true,
            _ => false,
        };
        if loud {
            self.notes.push(EngineEvent {
                t_ms: now_ms,
                kind,
                text: reason.clone(),
                timing: Timing::default(),
            });
        }
        self.log(now_ms, kind, reason, Timing::default());
    }

    /// Cash flow plus both legs marked (see `Leg::mark_px`), net of every fee.
    fn net_usd(&self) -> f64 {
        self.a.pnl_marked() + self.b.pnl_marked()
    }

    /// Signed notional of leg A not yet covered by leg B: leg B covers `notional_b / beta` of leg
    /// A (with beta 0.6, $6 of leg B hedges $10 of leg A). A carry hedges base quantity, so its
    /// gap is the tokens held minus the tokens shorted, at the spot mid (the basis between the
    /// two prices is not exposure), or at what else there is of a spot price (`Leg::mark_px`).
    fn unhedged_usd(&self) -> f64 {
        if self.cfg.kind == PairKind::Carry {
            // the spot price is all it takes: leg B having no price yet does not make the gap $0,
            // and a spot book with a side missing does not either
            return to_f64(self.a.pos + self.b.pos) * self.a.mark_px();
        }
        let (Some(mid_a), Some(mid_b)) = (self.a.mid(), self.b.mid()) else {
            return 0.0;
        };
        let a = to_f64(self.a.pos) * mid_a;
        let b = to_f64(self.b.pos) * mid_b / self.cfg.beta;
        a + b
    }

    fn sample(&mut self, now_ms: u64) {
        let (Some(mid_a), Some(mid_b)) = (self.a.mid(), self.b.mid()) else {
            return;
        };
        let spread_pct = ((mid_a / self.a.ref_mid - 1.0)
            - self.cfg.beta * (mid_b / self.b.ref_mid - 1.0))
            * 100.0;
        let has_position = !self.a.pos.is_zero()
            || !self.b.pos.is_zero()
            || matches!(self.state, PairState::Closed | PairState::Reverted);
        if self.series.len() >= MAX_SERIES {
            self.series.pop_front();
        }
        let pnl_pct = if has_position { self.pnl_pct() } else { None };
        self.series.push_back(SpreadPoint {
            t_ms: now_ms,
            spread_pct,
            pnl_pct,
        });
    }

    fn log(&mut self, t_ms: u64, kind: &'static str, text: String, timing: Timing) {
        if self.events.len() >= MAX_EVENTS {
            self.events.pop_front();
        }
        self.events.push_back(EngineEvent {
            t_ms,
            kind,
            text,
            timing,
        });
    }

    pub fn snapshot(&self) -> PairSnapshot {
        PairSnapshot {
            id: self.id,
            config: self.cfg.clone(),
            state: self.state,
            reason: self.reason.clone(),
            leg_a: self.a.snapshot(),
            leg_b: self.b.snapshot(),
            pnl_usd: self.pnl_usd(),
            pnl_pct: self.pnl_pct(),
            funding_usd: self.funding_usd(),
            funding_payments: self.funding_payments,
            last_funding_ms: self.last_funding_ms,
            held_since_ms: self.held_since_ms,
            unhedged_usd: self.unhedged_usd(),
            hedges: self.hedges,
            last_hedge_ms: self.last_hedge_ms,
            max_hedge_ms: self.max_hedge_ms,
            last_hedge_timing: self.last_hedge_timing,
            // the pair has its own event feed; the leg's copy is never shown
            chase: without_events(self.chase.snapshot()),
            close_chase: self
                .close_chase
                .as_ref()
                .map(|c| without_events(c.snapshot())),
            close_mode: self.close_mode,
            series: view_series(
                &self.series,
                if self.is_terminal() {
                    VIEW_SERIES_FINISHED
                } else {
                    VIEW_SERIES
                },
            ),
            started_ms: self.started_ms,
            finished_ms: self.finished_ms,
            events: self.events.iter().rev().take(80).cloned().collect(),
            funding_guard: self.cfg.funding_guard.map(|config| FundingGuardView {
                config,
                net_apr_pct: self.funding.last_apr(),
                below_since_ms: self.funding.below_since(),
                tripped: self.funding.tripped(),
            }),
        }
    }
}

fn retry_later_backoff(answers_in_a_row: u32) -> u64 {
    (RETRY_LATER_STEP_MS * u64::from(answers_in_a_row)).min(RETRY_LATER_MAX_MS)
}

/// Dollars to the cent as a person reads them: `$12.34`, `-$0.40`.
fn usd(x: f64) -> String {
    let cents = (x * 100.0).round() / 100.0;
    if cents < 0.0 {
        format!("-${:.2}", -cents)
    } else {
        format!("${:.2}", cents.abs())
    }
}

/// `usd` with a plus sign on a gain: `+$0.12`, `-$0.85`.
fn signed_usd(x: f64) -> String {
    let text = usd(x);
    if text.starts_with('-') || text == "$0.00" {
        text
    } else {
        format!("+{text}")
    }
}

/// How far through the opposite best a hedge or taker close may reach after `retries` tries came
/// back unfilled or short: the configured slippage, wider with each try up to
/// `RETRY_SLIPPAGE_MAX_TIMES` times it, and never more than `MAX_SLIPPAGE_BPS`.
pub fn retry_slippage_bps(slippage_bps: f64, retries: u32) -> f64 {
    let times = retries.min(RETRY_SLIPPAGE_MAX_TIMES - 1) + 1;
    (slippage_bps.max(0.0) * f64::from(times)).min(MAX_SLIPPAGE_BPS)
}

fn without_events(mut snapshot: ChaseSnapshot) -> ChaseSnapshot {
    snapshot.events.clear();
    snapshot
}

/// Evenly thinned to `points` points (first and latest kept), percentages rounded to 5 decimals.
fn view_series(series: &VecDeque<SpreadPoint>, points: usize) -> Vec<SpreadPoint> {
    let round = |x: f64| (x * 1e5).round() / 1e5;
    let point = |p: &SpreadPoint| SpreadPoint {
        t_ms: p.t_ms,
        spread_pct: round(p.spread_pct),
        pnl_pct: p.pnl_pct.map(round),
    };
    let n = series.len();
    let points = points.max(2);
    if n <= points {
        return series.iter().map(point).collect();
    }
    (0..points)
        .map(|k| point(&series[k * (n - 1) / (points - 1)]))
        .collect()
}

#[cfg(test)]
#[path = "pairs_engine_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "pairs_sync_tests.rs"]
mod sync_tests;

#[cfg(test)]
#[path = "pairs_engine_fuzz.rs"]
mod fuzz;
