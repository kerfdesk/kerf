// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Smart Maker: works an order passively. A post-only (`Alo`) limit order rests at the best bid
//! (buy) or best ask (sell) and is re-priced as the book moves, until the whole size is filled or
//! the user cancels.
//!
//! * Never takes liquidity. The target price stays at least one tick inside the opposite best. If
//!   the exchange still rejects the post (the book moved under us), the order steps one tick
//!   further back and retries; after four rejects in a row it waits for a fresh snapshot.
//! * Re-quotes only on a real BBO move. The target is computed from the book without our own
//!   resting order, so the chase never follows itself. Re-quotes are throttled, and the interval
//!   doubles while the book flickers (address rate limits are finite).
//! * Which order in the book is ours. A snapshot carries no order ids, so "the level at our price
//!   is our order alone" is a judgement, and an equal size is not enough for it: a level of
//!   exactly our size is as well somebody else's order in a snapshot formed before ours arrived
//!   (the exchange's answer can outrun the book), and leaving it is a retreat from a touch that
//!   is still held. The chase remembers what that level showed before its order went there
//!   (`OwnTrace`). The level is ours alone when it holds one order of exactly our remaining size
//!   AND a snapshot received since the request left has shown the level change - so it is not
//!   the picture from before the order - or the order has rested there for `OWN_ECHO_MS`. A
//!   level of two orders or more is never ours alone, whatever its size. Where the book never
//!   shows the desk's orders (paper: `ChaseConfig::own_in_book` off) nothing in it is ours.
//! * `max_chase_bps` caps how far from the arrival mid the order follows. Past it the order parks
//!   at the limit instead of chasing a runaway market.
//! * Iceberg: only `slice_sz` is shown at a time; the next slice goes up when the current one is
//!   filled.
//! * Shield. A resting passive order gets picked off just before the market moves through it. On
//!   every book / oracle update the shield checks three signals: depth on our side collapsing,
//!   the opposite side piling up, the oracle ticking against us. On any of them the order steps
//!   `retreat_ticks` back for a short cooldown, then returns to the BBO. A few seconds after each
//!   retreat the shield records how far the price actually moved, so the user can see which
//!   retreats were real and which were false alarms. A retreat only gets the order out of the way
//!   of the first part of a move; it does not promise there is no fill, and the verdict reports
//!   the price move, nothing more.
//! * One request in flight. A new command goes out only after the previous one is answered, and
//!   after a cancel or a failed modify the chase waits for late fills before re-posting.
//! * Cancel retries. A cancel that is refused or unanswered is retried with a growing back-off,
//!   and the order it targets is not forgotten. Rate limits, local refusals and lost answers are
//!   retried for as long as they last. A refusal the chase does not recognise is counted; after
//!   `MAX_CANCEL_REFUSALS` of them the order counts as gone, the log says it may still rest, and
//!   the chase ends without posting again (the host's re-sync, orphan sweep and dead man's switch
//!   take it from there). So a user cancel or a pair's close is never held up for good.
//! * Final order status. With `ChaseConfig::await_order_final` (the desk sets it live and in
//!   paper, whose exchange reports final statuses too), when an order goes away the chase waits,
//!   with bounds, for the exchange's final status of it (which says how much it filled) and for
//!   those fills to arrive. Fills a final status reports count before they arrive, so a fill in
//!   transit cannot over-fill the task. Without final statuses the wait is a fixed pause
//!   (`SETTLE_AFTER_CANCEL_MS`); a late fill is then caught as an over-size and the resting order
//!   is shrunk or pulled.
//! * Re-pricing. `batchModify` has one race it cannot avoid: the exchange gives the replacement
//!   the size in the request, decided on the fills seen at the time. A fill of the old order in
//!   transit then, or made before the exchange applies the request, is not in it; if the
//!   replacement then fills before that fill or the old order's final status arrives, the task
//!   over-fills by that much. Cancel + replace has no such race (the next order waits for the
//!   final status), so live (`await_order_final`) the chase re-prices that way whenever the old
//!   order may be filling: a public trade print at or through its price that its accounted
//!   fills do not explain (`on_trade`), a final status reporting fills not seen yet, the order at
//!   the touch (nobody else better on its side, or the other side at its price), the book moving
//!   onto it (the re-price steps back), or the order an earlier `batchModify` replaced still
//!   without its final status (a re-price that can wait for it does, bounded, so two unknowns
//!   never stack). So `batchModify` is what chases a market moving away from the order; it also
//!   stays when even full fills of the orders in doubt could not over-fill (an iceberg slice with
//!   room behind it). A replacement found too large is canceled, not shrunk by another
//!   `batchModify`, when it may be filling, and at once even while a refused request backs off.
//!   What remains: the old order, behind the touch in the last book, filled just before the move
//!   (its fill, print and final status all still on the way) or is swept during the modify's
//!   flight. The over-fill is then less than that order's unfilled size: at most one iceberg
//!   slice, or the remaining size without one.
//! * Strict Zero-Overfill (`ChaseConfig::zero_overfill`). No `batchModify` unless full fills of
//!   every order in doubt could not over-fill the task (an iceberg slice with room); every other
//!   re-price is a cancel, the wait for the final status, and a new order. An order whose final
//!   status is late (`FINAL_WAIT_MS`) keeps its unfilled size counted as filled until it reports,
//!   its fills cover it, or `STRICT_HOLD_MS` of unpaused time have passed (the stale-data guard
//!   pauses the chase while the stream that would bring them is down), so the next order is
//!   never sized on fills that may still be on their way.
//! * Clock steps. Every wait (settle window, back-off, stealth pause, re-quote throttle, shield
//!   cooldown, final-status wait) is clamped to its own length from the current time, so a clock
//!   that steps back cannot freeze the chase. A clock that jumps forward (a time sync, a machine
//!   back from sleep) does not end the waits for fills: they advance by at most a second per
//!   step, or the next order would go out while a fill of the last one is still on its way.

use crate::edge::{EdgeConfig, EdgeState, EdgeStats, MAX_LEAD_TICKS};
use crate::microstructure::{BookSide, FlowSignals};
use crate::queue_model::{FlowMeter, Forecast, Model, QueuePos};
use crate::savings::{SavingsSnapshot, SavingsTracker};
use crate::urgency::{Urgency, UrgencyPlan};
use crate::{
    make_cloid, BoundedSet, Cloid, EngineEvent, ExecCmd, ExecResult, Fill, MarketSpec, RejectKind,
    Tif, Timing, MIN_ORDER_NOTIONAL,
};
use hl_core::book::{L2Book, Level};
use hl_core::builder::{FeeStamp, FeeTier};
use hl_core::px::{self, to_f64, Round};
use hl_core::ws::Trade;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

/// How a resting order is moved to a new price.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RepriceMode {
    /// One `batchModify` request. Fastest, but the action cannot carry a builder code.
    Modify,
    /// `cancel`, then a fresh `order` (which carries the builder code). Two requests.
    CancelReplace,
}

/// Toxic-flow shield settings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ShieldConfig {
    pub enabled: bool,
    /// Trip when the top-3 depth on our side (excluding our own order) falls this many percent
    /// below its maximum over the last `depth_window_ms`.
    pub depth_drop_pct: f64,
    pub depth_window_ms: u64,
    /// Trip when top-3 depth on the opposite side exceeds ours by this ratio (crossing upwards).
    pub imbalance_ratio: f64,
    /// Trip when the oracle price moves against our side by more than this, tick to tick.
    pub oracle_shift_bps: f64,
    /// How many ticks to step back on a trip.
    pub retreat_ticks: i32,
    /// How long to stay back before returning to the BBO.
    pub cooldown_ms: u64,
    /// When to judge a retreat: how far the price moved this long after it.
    pub verdict_after_ms: u64,
}

impl Default for ShieldConfig {
    fn default() -> Self {
        ShieldConfig {
            enabled: true,
            depth_drop_pct: 70.0,
            depth_window_ms: 500,
            imbalance_ratio: 5.0,
            oracle_shift_bps: 3.0,
            retreat_ticks: 2,
            cooldown_ms: 1_000,
            verdict_after_ms: 3_000,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ShieldStats {
    /// total retreats
    pub retreats: u32,
    pub depth_shocks: u32,
    pub imbalances: u32,
    pub oracle_shifts: u32,
    /// retreats already judged
    pub verdicts: u32,
    /// the price moved against our side by more than half a bp: the toxic flow was real
    pub confirmed: u32,
    pub false_alarms: u32,
    /// sum over verdicts of the adverse move in bps (positive = moved against our side)
    pub adverse_bps_sum: f64,
    /// Estimated adverse selection avoided: per confirmed retreat, the move against us times the
    /// notional resting when the shield stepped back (left at the touch it would have filled and
    /// been marked down by that move).
    pub saved_usd_est: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ShieldSnapshot {
    pub enabled: bool,
    /// until when the order stays stepped back, if a retreat is active
    pub active_until_ms: Option<u64>,
    pub stats: ShieldStats,
}

struct RetreatMark {
    at_ms: u64,
    mid: f64,
    /// notional resting at the touch when the shield stepped back
    notional: f64,
}

/// Toxicity Guard: while the flow is one-sided (VPIN high) and the book leans against the order
/// (weighted imbalance toward the other side), the order steps back a tick; when the flow is
/// very one-sided it is taken off the book until the flow calms down, so the move the informed
/// flow was ahead of does not fill it. An absorption on its own side brings it straight back.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ToxicityConfig {
    pub enabled: bool,
    /// VPIN at or above this, the book against the order: `retreat_ticks` back
    pub vpin_high: f64,
    /// VPIN at or above this, the book against the order: the order is taken off the book
    pub vpin_pause: f64,
    /// The weighted imbalance counts as against the order from this far toward the other side
    /// (a buy: the asks outweigh the bids by this share).
    pub obi_against: f64,
    pub retreat_ticks: i32,
    /// A step back or a pause holds at least this long after the last reading that called for
    /// it, and beyond that while VPIN stays at or above `vpin_high - vpin_release` and the book
    /// still leans at least half `obi_against` against the order.
    pub hold_ms: u64,
    pub vpin_release: f64,
    /// An absorption on the order's own side (the bid of a buy) ends a step back or a pause.
    pub absorption_returns: bool,
}

/// Off unless asked for: on the informed-flow market of the engine's simulation the guard keeps
/// the order out of part of every adverse move, but its signals build up over the first seconds
/// of the move, after the most adverse fills, so the fills it gives up are the milder ones at the
/// end and its markout was not better than the plain chaser's (see `toxicity_sim.rs`).
impl Default for ToxicityConfig {
    fn default() -> Self {
        ToxicityConfig {
            enabled: false,
            vpin_high: 0.6,
            vpin_pause: 0.8,
            obi_against: 0.3,
            retreat_ticks: 1,
            hold_ms: 1_500,
            vpin_release: 0.1,
            absorption_returns: true,
        }
    }
}

impl ToxicityConfig {
    /// The settings as given, or why they cannot be used: both VPIN levels and the imbalance are
    /// shares above 0 and at most 1, the pause level is not under the step-back level, a step back
    /// is 1 to 10 ticks and a hold 0.25 to 30 s.
    pub fn checked(self) -> Result<Self, String> {
        let share = |value: f64| value.is_finite() && value > 0.0 && value <= 1.0;
        if !share(self.vpin_high) || !share(self.vpin_pause) || !share(self.obi_against) {
            return Err(
                "Toxicity Guard: VPIN levels and book imbalance must be above 0 and at most 1"
                    .into(),
            );
        }
        if self.vpin_pause < self.vpin_high {
            return Err(
                "Toxicity Guard: the pause level must not be under the step-back level".into(),
            );
        }
        if !(self.vpin_release.is_finite()
            && self.vpin_release >= 0.0
            && self.vpin_release < self.vpin_high)
        {
            return Err("Toxicity Guard: the release margin must be at least 0 and under the step-back level".into());
        }
        if !(1..=10).contains(&self.retreat_ticks) {
            return Err("Toxicity Guard: a step back is 1 to 10 ticks".into());
        }
        if !(250..=30_000).contains(&self.hold_ms) {
            return Err("Toxicity Guard: hold 0.25 to 30 s".into());
        }
        Ok(self)
    }
}

/// While the flow stays one-sided, a step back is held this much past each reading.
const STEP_BACK_TICK_MS: u64 = 250;

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ToxicityStats {
    /// steps back of `retreat_ticks`
    pub retreats: u32,
    /// times the order was taken off the book
    pub pauses: u32,
    /// returns to the touch on an absorption of the order's own side
    pub absorption_returns: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ToxicitySnapshot {
    pub enabled: bool,
    /// `none`, `retreat` (a step back) or `pause` (off the book)
    pub state: &'static str,
    /// ticks behind the touch the guard holds the order now
    pub ticks: i32,
    pub until_ms: Option<u64>,
    pub vpin: Option<f64>,
    pub obi: Option<f64>,
    pub stats: ToxicityStats,
}

/// How far the Toxicity Guard holds the order back.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord)]
enum ToxicLevel {
    #[default]
    None,
    Retreat,
    Pause,
}

#[derive(Debug, Clone, Default)]
struct ToxicityState {
    level: ToxicLevel,
    until: u64,
    vpin: Option<f64>,
    obi: Option<f64>,
    stats: ToxicityStats,
}

/// Stealth: each iceberg slice is the configured slice times a factor in
/// `1 +- STEALTH_SIZE_JITTER`...
pub const STEALTH_SIZE_JITTER: f64 = 0.15;
/// ...and the next slice is shown after a pause in this range (ms).
pub const STEALTH_PAUSE_MS: (u64, u64) = (100, 400);

/// SplitMix64. Not cryptographic, just enough to jitter slice sizes; seeded per task so a test
/// can replay a sequence.
pub(crate) fn splitmix64(state: &mut u64) -> u64 {
    *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

#[derive(Default)]
struct ShieldState {
    /// (time, same-side top-3 depth excluding our own order)
    depth_history: VecDeque<(u64, f64)>,
    /// opposite / same ratio at the previous sample; `None` right after a baseline reset
    last_ratio: Option<f64>,
    last_oracle: Option<f64>,
    retreat_until: Option<u64>,
    marks: Vec<RetreatMark>,
    /// a retreat just fired: the next requote bypasses the throttle
    urgent: bool,
    stats: ShieldStats,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ChaseConfig {
    pub coin: String,
    pub is_buy: bool,
    pub total_sz: Decimal,
    /// Ticks behind the best price: `0` joins the best bid/ask, `1`/`2` rest deeper,
    /// negative values step in front of the queue (never crossing the spread).
    pub offset_ticks: i32,
    /// Maximum adverse distance from the arrival mid we will chase, in basis points.
    pub max_chase_bps: f64,
    /// Visible size per order (iceberg). `None` shows the whole remaining size.
    pub slice_sz: Option<Decimal>,
    pub reduce_only: bool,
    pub min_requote_ms: u64,
    /// Upper bound of the adaptive requote interval.
    pub max_requote_ms: u64,
    pub reprice_mode: RepriceMode,
    /// KERF fee on this market: every order carries it, and savings are computed net of it.
    pub fee: FeeStamp,
    pub shield: ShieldConfig,
    /// Toxicity Guard (reads the flow signals the host hands over with `on_flow`).
    pub toxicity: ToxicityConfig,
    /// Stealth Randomization (iceberg only): slice sizes vary by +-15 % (on the lot grid, never
    /// below $10) and the next slice waits 100-400 ms.
    pub stealth: bool,
    /// Randomization seed: unpredictable from the host, a constant in tests.
    pub seed: u64,
    /// After an order goes away (canceled, found gone, not placed after all), post nothing until
    /// the exchange's final status of it is in (`on_order_final`) and the fills it reports are
    /// counted, bounded by `FINAL_WAIT_MS` / `FINAL_FILLS_WAIT_MS`. A fixed pause can be outrun
    /// by a fill in transit. The desk sets it live and in paper (its exchange reports them too).
    pub await_order_final: bool,
    /// Strict Zero-Overfill (see the module notes): no `batchModify` that a fill on its way
    /// could turn into an over-fill, and nothing posted on fills a late final status may still
    /// add to. Needs final statuses: it turns `await_order_final` on.
    pub zero_overfill: bool,
    /// A price the order never rests beyond, on top of `max_chase_bps`: a cap for a buy, a floor
    /// for a sell (the Price Guard of a TWAP or a split order).
    pub price_limit: Option<Decimal>,
    /// Owned by an engine that resizes it (`set_total_sz`): with nothing left to work it idles
    /// instead of finishing, until it is given more size or canceled.
    pub standing: bool,
    /// The book the chase is given shows the desk's own resting orders: the exchange's book,
    /// live. Off where it never does - paper, whose orders rest in the desk and not in the
    /// market data it reads: then nothing at any level is ours, whatever its size.
    pub own_in_book: bool,
    /// How hard the order pushes for its fill (`urgency.rs`): whether it steps in front of the
    /// queue, and when it takes what is left through the spread. Passive: never, as in 1.2. An
    /// order owned by another engine (`standing`) is always passive.
    pub urgency: UrgencyPlan,
    /// What the order does with the pressure it can read (`edge.rs`): every rule is off unless
    /// the host asks for it.
    pub edge: EdgeConfig,
}

impl ChaseConfig {
    pub fn new(coin: impl Into<String>, is_buy: bool, total_sz: Decimal) -> Self {
        ChaseConfig {
            coin: coin.into(),
            is_buy,
            total_sz,
            offset_ticks: 0,
            max_chase_bps: 50.0,
            slice_sz: None,
            reduce_only: false,
            min_requote_ms: 200,
            max_requote_ms: 3_000,
            reprice_mode: RepriceMode::Modify,
            fee: FeeStamp::published(FeeTier::Standard),
            shield: ShieldConfig::default(),
            toxicity: ToxicityConfig::default(),
            stealth: false,
            seed: 0,
            await_order_final: false,
            zero_overfill: false,
            price_limit: None,
            standing: false,
            own_in_book: true,
            urgency: UrgencyPlan::default(),
            edge: EdgeConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChaseOutcome {
    Done,
    Canceled,
    Failed,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ChaseStats {
    pub placed: u32,
    pub requotes: u32,
    pub alo_rejects: u32,
    pub cancels: u32,
    pub fills: u32,
    pub slices_done: u32,
    /// Live: re-prices sent as cancel + replace instead of `batchModify` because a fill of the
    /// order may be in flight (a trade print, see `on_trade`; the order at the touch or the book
    /// moving onto it; the order an earlier re-price replaced still without its final status).
    pub cancel_reprices: u32,
    /// orders that took liquidity (urgency, or the user's "take now") and matched
    pub takes: u32,
    /// steps one tick in front of the queue (urgency)
    pub steps_in: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ChaseSnapshot {
    pub id: u32,
    pub coin: String,
    pub is_buy: bool,
    pub total_sz: String,
    pub filled_sz: String,
    pub progress: f64,
    /// placing | resting | requoting | canceling | settling | parked | waiting | paused | taking | done | canceled | failed
    pub phase: &'static str,
    pub outcome: Option<ChaseOutcome>,
    pub reason: String,
    pub resting_px: Option<String>,
    pub resting_sz: Option<String>,
    pub limit_px: Option<String>,
    pub offset_ticks: i32,
    pub max_chase_bps: f64,
    pub slice_sz: Option<String>,
    /// iceberg slices are randomized (Stealth Randomization)
    pub stealth: bool,
    pub reduce_only: bool,
    pub reprice_mode: RepriceMode,
    /// Strict Zero-Overfill is on
    pub zero_overfill: bool,
    pub requote_interval_ms: u64,
    pub builder_lost_on_modify: bool,
    pub stats: ChaseStats,
    pub shield: ShieldSnapshot,
    pub toxicity: ToxicitySnapshot,
    pub savings: SavingsSnapshot,
    pub started_ms: u64,
    pub finished_ms: Option<u64>,
    pub events: Vec<EngineEvent>,
    /// passive | normal | urgent | now
    pub urgency: &'static str,
    /// when the urgency takes what is left, at the latest (`None`: it never does)
    pub take_at_ms: Option<u64>,
    /// why what is left is being (or was) taken through the spread; `None`: a maker all the way
    pub taking: Option<String>,
    /// what the post-only orders filled, and what the taking orders did
    pub maker_sz: String,
    pub taker_sz: String,
    /// the queue model's view of the resting order (`None`: nothing rests, or too little tape)
    pub forecast: Option<Forecast>,
    /// the lead rule of `edge.rs` is on: the lab's reading, no part of the desk's state
    #[serde(skip)]
    pub lead: bool,
    /// how often each rule of `edge.rs` acted on the order: the lab's too
    #[serde(skip)]
    pub edge: EdgeStats,
}

/// The price our order last left, and what it showed there.
#[derive(Debug, Clone, Copy)]
struct Departed {
    px: Decimal,
    sz: Decimal,
    until_ms: u64,
}

/// What the book showed at a price just before our order went there, and whether a snapshot
/// since has shown the order (see `MakerChase::own_alone`).
#[derive(Debug, Clone, Copy)]
struct OwnTrace {
    px: Decimal,
    /// the level at `px` in the last snapshot received before the request left, as (size,
    /// orders); `None`: no such level among those the chase keeps
    base: Option<(Decimal, u32)>,
    /// a snapshot received after the request left showed that level changed and able to hold
    /// the order
    shown: bool,
    /// when the exchange answered that the order rests there
    rests_ms: u64,
}

#[derive(Debug, Clone)]
struct Slice {
    cloid: Cloid,
    oid: Option<u64>,
    px: Decimal,
    sz: Decimal,
    /// when the order (or its last re-price) was sent: older trade prints cannot be its fills
    sent_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum PendingKind {
    Place,
    Modify,
    Cancel,
    /// cancel-by-client-id of an order whose placement was never confirmed
    CancelUncertain,
    /// an IOC through the spread for what is left (urgency, or the user's "take now")
    Take,
}

#[derive(Debug, Clone)]
struct Pending {
    req_id: u64,
    kind: PendingKind,
    cloid: Cloid,
    px: Decimal,
    sz: Decimal,
    sent_ms: u64,
    /// the size shown at the price when the request left: the queue the order joins
    ahead: f64,
}

/// A public trade print of our market (`on_trade`).
#[derive(Debug, Clone)]
struct Print {
    px: Decimal,
    tid: u64,
    /// exchange time (the time it arrived when the exchange gave none)
    time_ms: u64,
    received_ms: u64,
}

/// Recent trade prints kept for the re-price decision.
const MAX_PRINTS: usize = 64;

/// How a resting order that must move or resize is moved this time (live, see `reprice_way`).
#[derive(Debug, Clone, Copy, PartialEq)]
enum Reprice {
    Modify,
    /// cancel + replace, and why
    Cancel(&'static str),
    /// hold the re-price until the final status of the order the last one replaced is in
    Wait,
}

/// An order that went away; its final status and the fills it reports are awaited before
/// anything new is posted (`ChaseConfig::await_order_final`).
#[derive(Debug, Clone)]
struct AwaitFinal {
    cloid: Cloid,
    /// its size, when known: seen filled in full, it cannot fill any more
    sz: Option<Decimal>,
    /// when it went away: its final status is awaited `FINAL_WAIT_MS` from here
    since_ms: u64,
    /// when its final status arrived: its fills are awaited `FINAL_FILLS_WAIT_MS` from here
    final_at: Option<u64>,
}

/// Bounds of the de-duplication sets of a long-running chase (one entry per order / fill).
const RECENT_CLOIDS: usize = 1_024;
const RECENT_TIDS: usize = 4_096;
/// Settle window after a confirmed cancel when final statuses are not awaited: fills made before
/// the cancel usually arrive within this, a later one is handled as an over-size.
const SETTLE_AFTER_CANCEL_MS: u64 = 250;
const SETTLE_AFTER_MISSING_MS: u64 = 1_500;
/// Live: how long the final status of an order that went away is awaited. Without one (a
/// stalled order stream) the chase goes on with the fills it has seen.
const FINAL_WAIT_MS: u64 = 2_000;
/// Live: how long the fills reported by a final status are awaited; after that they count as
/// filled anyway (the exchange said so).
const FINAL_FILLS_WAIT_MS: u64 = 5_000;
/// Strict Zero-Overfill: how long (unpaused) the unfilled size of an order whose final status is
/// late stays counted as filled. Longer than a reconnect with its fill snapshot; the stale-data
/// guard pauses the chase while the stream is down, which stops this clock.
pub const STRICT_HOLD_MS: u64 = 10_000;
/// Refusals of a cancel that the chase does not recognise (not "order gone", a rate limit, a
/// local refusal or a lost answer) after which it stops retrying that cancel.
const MAX_CANCEL_REFUSALS: u32 = 5;
/// The waits for fills advance by at most this per step, however far the clock moved.
const MAX_CLOCK_STEP_MS: u64 = 1_000;
/// How long after our order left a price a book snapshot may still show it there (a snapshot
/// formed before the exchange moved the order can arrive after the acknowledgement).
const OWN_ECHO_MS: u64 = 1_000;
const MAX_REJECT_SHIFT: i32 = 5;
/// A storm of post-only rejects (a price that runs faster than the book reaches the desk): from
/// the fourth reject in a row the next attempt waits, and the wait doubles with every further
/// reject - 250 ms, 500 ms, 1 s ... up to `ALO_BACKOFF_MAX_MS`. A reject costs a request of the
/// address's budget (`userRateLimit`) like any other order.
pub const ALO_BACKOFF_FROM: u32 = 4;
pub const ALO_BACKOFF_BASE_MS: u64 = 250;
pub const ALO_BACKOFF_MAX_MS: u64 = 8_000;
/// And never more than this many rejects within one second, whatever the streak says.
pub const MAX_ALO_REJECTS_PER_SEC: usize = 5;
/// A taking order that found nothing to match within its limit looks again after this long...
const TAKE_RETRY_MS: u64 = 250;
/// ...and the task gives up after this many in a row (the price is running away faster than
/// the limit follows it).
pub const MAX_TAKE_MISSES: u32 = 8;
/// The drift is weighed against the cost of taking only once the order has worked this long.
const DRIFT_MIN_WORK_MS: u64 = 3_000;
const MAX_EVENTS: usize = 200;

pub struct MakerChase {
    id: u32,
    cfg: ChaseConfig,
    spec: MarketSpec,
    /// leg tag written into client order ids (lets a parent engine tell its orders apart)
    leg: u8,

    filled: Decimal,
    fills_by_cloid: HashMap<Cloid, Decimal>,
    /// What the exchange's final status says each of our finished orders filled.
    finals: HashMap<Cloid, Decimal>,
    /// Fills those final statuses report beyond what the fill stream showed (sum of the positive
    /// differences, kept current as both arrive). Counted as filled when the next order is sized,
    /// so a fill in transit cannot over-fill the task.
    unseen_filled: Decimal,
    /// Orders that went away whose final status is awaited (live).
    awaiting: Vec<AwaitFinal>,
    /// Live: orders a `batchModify` replaced whose final status has not arrived. What they filled
    /// before the exchange applied the re-price is unknown until then: no `batchModify` that this
    /// could over-fill goes out meanwhile, and an order that goes away waits for them too.
    replaced: Vec<AwaitFinal>,
    /// Strict Zero-Overfill: orders that went away and whose final status did not come within
    /// `FINAL_WAIT_MS`. What they have left unfilled is not posted again (`held_back`) until they
    /// report, their fills cover them, or `STRICT_HOLD_MS` of unpaused time have passed (counted
    /// from `since_ms`, which pauses push forward).
    unconfirmed: Vec<AwaitFinal>,
    /// Orders a request of which got no answer. What becomes of one is the exchange's word only: nothing takes its
    /// place until its final status is in, however long that takes (`unknown_orders`, the host asks for it by client id).
    lost: BoundedSet<Cloid>,
    /// Recent public trade prints of the market (live, `on_trade`).
    prints: VecDeque<Print>,
    /// Exchange time of the latest fill accounted for, per order.
    fill_times: HashMap<Cloid, u64>,
    oid_to_cloid: HashMap<u64, Cloid>,
    modified_cloids: BoundedSet<Cloid>,
    seen_tids: BoundedSet<u64>,
    /// the client order ids this chase used recently: fills of other orders are never ours
    own_cloids: BoundedSet<Cloid>,

    slice: Option<Slice>,
    pending: Option<Pending>,
    /// A placement or re-price that got no definite answer (network error): the order may be on
    /// the book. It is canceled by client id before anything new is posted, so a lost answer
    /// cannot double the size.
    uncertain: Option<Pending>,
    /// After a cancel / failed modify: do nothing until this time, so late fills can land.
    settle_until: Option<u64>,
    /// length of the settle window that ends at `settle_until` (bounds it after a clock step back)
    settle_len_ms: u64,
    /// the time of the last step (to tell a clock that jumped forward)
    seen_ms: u64,
    /// how far the clock was set back since the start (and not forward again): the time worked
    /// is not lost with it
    clock_back_ms: u64,

    bids: Vec<Level>,
    asks: Vec<Level>,
    /// where our order rested until its last move or cancel (see `drop_departed`)
    departed: Option<Departed>,
    /// what the book showed at the resting order's price before the order went there
    trace: Option<OwnTrace>,
    /// the same for the placement or the re-price in flight
    trace_next: Option<OwnTrace>,
    arrival_mid: Option<f64>,
    limit_px: Option<Decimal>,
    parked: bool,

    reject_shift: i32,
    reject_streak: u32,
    wait_for_book: bool,
    /// no new post-only order before this (the back-off of a reject storm)
    alo_hold_until: u64,
    /// when the last post-only rejects came, within the last second
    alo_reject_times: VecDeque<u64>,
    retry_at: u64,
    /// length of the wait that ends at `retry_at`
    retry_len_ms: u64,
    error_streak: u32,
    /// refusals of the cancel in progress that the chase does not recognise
    cancel_refusals: u32,
    /// Size of orders whose cancel was given up on: they may still rest and fill.
    stranded: Decimal,
    /// `set_total_sz` raised the total while an order rested: it is re-posted at the new size.
    grown: bool,
    /// A cancel was given up on: the order may still rest, so once the settle window is over the
    /// chase ends instead of posting next to it. Holds the reason.
    abandoned: Option<String>,

    requote_interval_ms: u64,
    last_requote_ms: u64,
    requote_times: VecDeque<u64>,

    seq: u64,
    next_req: u64,
    cancel_requested: bool,
    paused: bool,
    fail_after_cancel: Option<String>,
    /// Set when a failed modify left the fate of the original order unknown.
    force_cancel_pending: bool,
    outcome: Option<ChaseOutcome>,
    reason: String,
    builder_lost_on_modify: bool,

    savings: Option<SavingsTracker>,
    stats: ChaseStats,
    shield: ShieldState,
    toxicity: ToxicityState,
    events: VecDeque<EngineEvent>,
    /// events the host should mirror into its execution log (shield retreats and verdicts)
    notes: Vec<EngineEvent>,
    started_ms: u64,
    finished_ms: Option<u64>,
    /// when the task stopped working as a maker and nothing else: it began to take, its cancel
    /// was asked for, or it ended
    maker_until_ms: Option<u64>,
    /// Stealth Randomization: generator state, and when the next slice may be shown
    rng: u64,
    next_slice_at: u64,

    /// The tape as the queue model reads it: how fast takers trade against our side, how fast
    /// its best level is canceled, where the mid drifts.
    flow: FlowMeter,
    model: Model,
    /// The resting order's place in the queue at its price.
    queue: Option<QueuePos>,
    /// The first forecast the queue model made of the task's resting order, and when.
    first_forecast: Option<(u64, Forecast)>,
    /// Urgency: why what is left is taken through the spread (set once, then it stays).
    taking: Option<String>,
    /// the user asked for it: the chase limit does not hold it back (a Price Guard still does)
    take_manual: bool,
    /// the market is beyond the price the taking order may pay: said once
    take_blocked: bool,
    /// taking orders in a row that found nothing to match
    take_misses: u32,
    taker_cloids: BoundedSet<Cloid>,
    /// filled by the taking orders (part of `filled`)
    taken: Decimal,
    /// Urgency: the order steps one tick in front of the best price of its side.
    step_in: bool,
    /// the price the last step in front went to, and when it was made
    step_px: Option<Decimal>,
    last_step_ms: u64,
    /// what the rules of `edge.rs` remember
    edge: EdgeState,
}

impl MakerChase {
    pub fn new(id: u32, cfg: ChaseConfig, spec: MarketSpec, now_ms: u64) -> Self {
        let requote_interval_ms = cfg.min_requote_ms;
        let mut chase = MakerChase {
            id,
            cfg,
            spec,
            leg: 0,
            filled: Decimal::ZERO,
            fills_by_cloid: HashMap::new(),
            finals: HashMap::new(),
            unseen_filled: Decimal::ZERO,
            awaiting: Vec::new(),
            replaced: Vec::new(),
            unconfirmed: Vec::new(),
            prints: VecDeque::new(),
            fill_times: HashMap::new(),
            oid_to_cloid: HashMap::new(),
            modified_cloids: BoundedSet::new(RECENT_CLOIDS),
            seen_tids: BoundedSet::new(RECENT_TIDS),
            own_cloids: BoundedSet::new(RECENT_CLOIDS),
            lost: BoundedSet::new(RECENT_CLOIDS),
            slice: None,
            pending: None,
            uncertain: None,
            settle_until: None,
            settle_len_ms: 0,
            seen_ms: now_ms,
            clock_back_ms: 0,
            bids: Vec::new(),
            asks: Vec::new(),
            departed: None,
            trace: None,
            trace_next: None,
            arrival_mid: None,
            limit_px: None,
            parked: false,
            reject_shift: 0,
            reject_streak: 0,
            wait_for_book: false,
            alo_hold_until: 0,
            alo_reject_times: VecDeque::new(),
            retry_at: 0,
            retry_len_ms: 0,
            error_streak: 0,
            cancel_refusals: 0,
            stranded: Decimal::ZERO,
            grown: false,
            abandoned: None,
            requote_interval_ms,
            last_requote_ms: 0,
            requote_times: VecDeque::new(),
            seq: 0,
            next_req: 1,
            cancel_requested: false,
            paused: false,
            fail_after_cancel: None,
            force_cancel_pending: false,
            outcome: None,
            reason: String::new(),
            builder_lost_on_modify: false,
            savings: None,
            stats: ChaseStats::default(),
            shield: ShieldState::default(),
            toxicity: ToxicityState::default(),
            events: VecDeque::new(),
            notes: Vec::new(),
            started_ms: now_ms,
            finished_ms: None,
            maker_until_ms: None,
            rng: 0,
            next_slice_at: 0,
            flow: FlowMeter::new(),
            model: Model::FITTED,
            queue: None,
            first_forecast: None,
            taking: None,
            take_manual: false,
            take_blocked: false,
            take_misses: 0,
            taker_cloids: BoundedSet::new(RECENT_CLOIDS),
            taken: Decimal::ZERO,
            step_in: false,
            edge: EdgeState::default(),
            step_px: None,
            last_step_ms: 0,
        };
        chase.rng = chase.cfg.seed ^ (u64::from(id) << 32) ^ 0xD1B5_4A32_D192_ED03;
        // Spot has no reduce-only orders; what bounds a spot sell is the tokens held.
        chase.cfg.reduce_only &= !chase.spec.spot;
        // Strict mode re-posts on final statuses: without them it could not tell what filled.
        chase.cfg.await_order_final |= chase.cfg.zero_overfill;
        // an order another engine owns and resizes is that engine's to hurry
        if chase.cfg.standing {
            chase.cfg.urgency = UrgencyPlan::default();
        }
        chase.step_in = chase.cfg.urgency.step_in_below.is_some_and(|p| p >= 1.0);
        let side = if chase.cfg.is_buy { "BUY" } else { "SELL" };
        let text = format!(
            "start {side} {} {}",
            px::wire(chase.cfg.total_sz),
            chase.cfg.coin
        );
        chase.log(now_ms, "start", text, Timing::default());
        chase
    }

    /// Leg tag for client order ids (the pairs engine sets it).
    pub fn with_leg(mut self, leg: u8) -> Self {
        self.leg = leg;
        self
    }

    /// Starts request ids at `base`, so two chases owned by one engine never collide.
    pub fn with_req_base(mut self, base: u64) -> Self {
        self.next_req = base;
        self
    }

    /// Hands the chase the tape its host has read so far, so its first order has a forecast (a
    /// chase reads the tape itself from then on).
    pub fn with_flow(mut self, flow: FlowMeter) -> Self {
        self.flow = flow;
        self
    }

    /// The user's "take it now": the resting order is pulled and what is left is taken with an
    /// IOC through the spread. The task stays the same task - same id, same engine tag in its
    /// client ids - so its exchange stop and take-profit go on. An order another engine owns,
    /// or one that is being canceled, is left as it is.
    pub fn take_now(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if self.outcome.is_none() && !self.cancel_requested && !self.cfg.standing {
            if self.taking.is_none() {
                self.start_taking("asked to take now".into(), now_ms);
            }
            self.take_manual = true;
        }
        self.drive(now_ms)
    }

    /// A price nothing rests or takes beyond, from now on.
    pub fn set_price_limit(&mut self, limit: Option<Decimal>) {
        self.cfg.price_limit = limit;
        // the chase limit was the tighter of the band around the arrival and the old one
        if let Some(mid) = self.arrival_mid {
            self.anchor(mid);
        }
    }

    /// The price the order was given as its limit, on the price grid, never beyond it.
    fn given_limit(&self) -> Option<Decimal> {
        let given = self.cfg.price_limit.filter(|p| *p > Decimal::ZERO)?;
        let way = if self.cfg.is_buy {
            Round::Down
        } else {
            Round::Up
        };
        Some(px::round_px(given, self.spec.grid(), way))
    }

    /// The price nothing rests or takes beyond: the chase limit, and from the first order on the
    /// given one (the chase limit waits for a book with two sides, the given one does not).
    fn bound(&self) -> Option<Decimal> {
        match (self.limit_px, self.given_limit()) {
            (Some(chase), Some(given)) if self.cfg.is_buy => Some(chase.min(given)),
            (Some(chase), Some(given)) => Some(chase.max(given)),
            (chase, given) => chase.or(given),
        }
    }

    /// Whether what is left is being taken through the spread (and why).
    pub fn taking(&self) -> Option<&str> {
        self.taking.as_deref()
    }

    /// What the taking orders filled (part of [`MakerChase::filled`]).
    /// When the task started, and when it ended (`None` while it works).
    pub fn span_ms(&self) -> (u64, Option<u64>) {
        (self.started_ms, self.finished_ms)
    }

    pub fn taken(&self) -> Decimal {
        self.taken
    }

    pub fn urgency(&self) -> Urgency {
        self.cfg.urgency.urgency
    }

    /// The queue model's view of the resting order: the size ahead of it, the speeds of the
    /// tape, the chance of a complete fill within 10, 30 and 60 s. `None` with nothing resting
    /// or too little tape read.
    pub fn forecast(&self, now_ms: u64) -> Option<Forecast> {
        let slice = self.slice.as_ref().filter(|s| s.oid.is_some())?;
        let queue = self.queue.filter(|q| q.px == to_f64(slice.px))?;
        let left = (self.cfg.total_sz - self.filled_total()).max(Decimal::ZERO);
        // how far behind the market's own best price the order rests (0 at it or in front)
        let behind_bps = self.market_top(self.cfg.is_buy).map_or(0.0, |(best, _)| {
            let way = if self.cfg.is_buy { 1.0 } else { -1.0 };
            let (best, own) = (to_f64(best), to_f64(slice.px));
            if own > 0.0 {
                ((best - own) * way / own * 10_000.0).max(0.0)
            } else {
                0.0
            }
        });
        self.flow.forecast(
            self.cfg.is_buy,
            self.front_sz(slice.px) + queue.ahead,
            to_f64(left),
            behind_bps,
            now_ms,
            &self.model,
        )
    }

    /// The market's own best price and size on one side: our resting order is left out.
    fn market_top(&self, bids: bool) -> Option<(Decimal, Decimal)> {
        let own = self
            .slice
            .as_ref()
            .filter(|s| s.oid.is_some() && self.cfg.own_in_book && bids == self.cfg.is_buy)
            .map(|s| (s.px, self.slice_remaining()));
        let levels = if bids { &self.bids } else { &self.asks };
        levels.iter().find_map(|l| {
            let sz = match own {
                Some((px, sz)) if px == l.px => l.sz - sz,
                _ => l.sz,
            };
            (sz > Decimal::ZERO).then_some((l.px, sz))
        })
    }

    /// The first forecast made of the task's resting order (when it came to rest, or as soon
    /// after as enough tape was read), and when that was.
    pub fn first_forecast(&self) -> Option<(u64, Forecast)> {
        self.first_forecast
    }

    /// The queue model the task's forecasts are made with: the desk's own fit of it
    /// (`crate::queue_fit`), given before the task's first order.
    pub fn set_queue_model(&mut self, model: Model) {
        self.model = model;
    }

    /// A finished task as a sample for the desk's fit of the queue model: what its first
    /// forecast read, when that was, and how the task went from there. `None` while it works,
    /// and for a task that never had a forecast (it never rested, or the tape was too short).
    pub fn queue_sample(&self) -> Option<(u64, crate::queue_fit::Sample)> {
        let (at, forecast) = self.first_forecast?;
        let finished = self.finished_ms?;
        let seconds = |until: u64| until.saturating_sub(at) as f64 / 1_000.0;
        let as_maker = self.outcome == Some(ChaseOutcome::Done)
            && self.taken.is_zero()
            && self.taking.is_none();
        Some((
            at,
            crate::queue_fit::Sample {
                expected_s: forecast.expected_s?,
                behind_bps: forecast.behind_bps,
                vol_bps: forecast.vol_bps,
                event_rate: forecast.event_rate,
                said: [forecast.p10, forecast.p30, forecast.p60],
                filled_s: as_maker.then(|| seconds(finished)),
                worked_s: seconds(self.maker_until_ms.unwrap_or(finished).min(finished)),
            },
        ))
    }

    /// The size at prices better than `px` on our side: it trades before anything at `px` does.
    fn front_sz(&self, px: Decimal) -> f64 {
        let levels = if self.cfg.is_buy {
            &self.bids
        } else {
            &self.asks
        };
        levels
            .iter()
            .filter(|l| {
                if self.cfg.is_buy {
                    l.px > px
                } else {
                    l.px < px
                }
            })
            .map(|l| to_f64(l.sz))
            .sum()
    }

    /// The size shown at `px` on our side without the order of ours that rests there; `None`
    /// when the book kept cannot say (a snapshot from before the order, a price deeper than the
    /// levels kept).
    fn level_without_own(&self, px: Decimal) -> Option<f64> {
        let levels = if self.cfg.is_buy {
            &self.bids
        } else {
            &self.asks
        };
        let own = self
            .slice
            .as_ref()
            .filter(|s| s.oid.is_some() && s.px == px && self.cfg.own_in_book)
            .map_or(Decimal::ZERO, |_| self.slice_remaining());
        match levels.iter().find(|l| l.px == px) {
            Some(level) if level.sz >= own => Some(to_f64(level.sz - own)),
            Some(_) => None,
            None => {
                let deeper = levels.len() >= 3
                    && levels.last().is_some_and(|worst| {
                        if self.cfg.is_buy {
                            px < worst.px
                        } else {
                            px > worst.px
                        }
                    });
                (!deeper && own.is_zero() && !levels.is_empty()).then_some(0.0)
            }
        }
    }

    /// The book just received, read by the queue model.
    fn read_tape_book(&mut self, now_ms: u64) {
        let resting = self
            .slice
            .as_ref()
            .filter(|s| s.oid.is_some())
            .map(|s| s.px);
        // the market's own best prices: our order is not part of the tape it is measured by
        let top = |side: Option<(Decimal, Decimal)>| side.map(|(px, sz)| (to_f64(px), to_f64(sz)));
        let (bid, ask) = (top(self.market_top(true)), top(self.market_top(false)));
        self.flow.on_book(now_ms, bid, ask);
        let shown = resting.and_then(|px| self.level_without_own(px));
        if let (Some(px), Some(shown), Some(queue)) = (resting, shown, self.queue.as_mut()) {
            if queue.px == to_f64(px) {
                queue.on_level(shown);
            }
        }
        if self.first_forecast.is_none() {
            self.first_forecast = self.forecast(now_ms).map(|f| (now_ms, f));
        }
    }

    /// An order of ours came to rest at `px` behind `ahead`.
    fn queue_joined(&mut self, px: Decimal, ahead: f64, now_ms: u64) {
        self.queue = Some(QueuePos::new(self.cfg.is_buy, to_f64(px), ahead, now_ms));
        if self.first_forecast.is_none() {
            self.first_forecast = self.forecast(now_ms).map(|f| (now_ms, f));
        }
    }

    /// What is left is taken from now on, and why.
    fn start_taking(&mut self, why: String, now_ms: u64) {
        let text = format!("taking what is left: {why}");
        self.taking = Some(why);
        self.maker_until_ms.get_or_insert(now_ms);
        self.log(now_ms, "take", text.clone(), Timing::default());
        self.notes.push(EngineEvent {
            t_ms: now_ms,
            kind: "take",
            text,
            timing: Timing::default(),
        });
    }

    /// Urgency: whether what is left should be taken now, and why. The time is up, the price has
    /// moved away, or waiting is expected to cost more than taking.
    fn take_due(&mut self, now_ms: u64) -> Option<String> {
        let plan = self.cfg.urgency;
        if self.cfg.standing || !plan.takes() {
            return None;
        }
        if self.cfg.total_sz - self.filled_total() < self.lot() {
            return None;
        }
        let worked = now_ms
            .saturating_add(self.clock_back_ms)
            .saturating_sub(self.started_ms);
        match plan.take_after_ms {
            Some(0) => return Some("urgency Now".into()),
            Some(after) if worked >= after => {
                return Some(format!("not filled in {} s", after / 1_000));
            }
            _ => {}
        }
        let (mid, arrival) = (self.book_mid()?, self.arrival_mid?);
        let side = if self.cfg.is_buy { 1.0 } else { -1.0 };
        let away = (mid - arrival) / arrival * 10_000.0 * side;
        if plan.take_adverse_bps.is_some_and(|limit| away >= limit) {
            return Some(format!("the price moved {away:.1} bps away"));
        }
        let weight = plan.drift_weight?;
        if worked < DRIFT_MIN_WORK_MS {
            return None;
        }
        // only an order that rests has a wait to weigh
        let forecast = self.forecast(now_ms)?;
        let drift = self.flow.drift_bps_per_s(now_ms)? * side;
        if !(drift > 0.0) {
            return None;
        }
        let left_s = plan.take_after_ms.map_or(f64::INFINITY, |after| {
            after.saturating_sub(worked) as f64 / 1_000.0
        });
        let wait_s = forecast.median_s.unwrap_or(f64::INFINITY).min(left_s);
        let spread_bps =
            (to_f64(self.asks.first()?.px) - to_f64(self.bids.first()?.px)) / mid * 10_000.0;
        let fees_bps = (self.spec.taker_fee
            - self.spec.maker_fee
            - self.spec.builder_rate(self.cfg.fee, self.cfg.is_buy))
            * 10_000.0;
        let taking = fees_bps + spread_bps;
        let waiting = weight * drift * wait_s;
        (wait_s.is_finite() && waiting > taking).then(|| {
            format!("waiting is expected to cost {waiting:.1} bps, taking {taking:.1} bps")
        })
    }

    /// The limit of the taking order: past the best opposite price by the plan's reach, never
    /// beyond the price this order may follow the market to. `None`: nothing to take there.
    fn take_limit(&self) -> Option<Decimal> {
        let grid = self.spec.grid();
        let opposite = if self.cfg.is_buy {
            self.asks.first()?.px
        } else {
            self.bids.first()?.px
        };
        let slip = self.cfg.urgency.take_slip_bps.clamp(0.0, 500.0) / 10_000.0;
        let reach = opposite
            .checked_mul(px::from_f64(slip))
            .unwrap_or(Decimal::ZERO);
        let mut limit = if self.cfg.is_buy {
            px::round_px(opposite + reach, grid, Round::Down).max(opposite)
        } else {
            px::round_px(opposite - reach, grid, Round::Up).min(opposite)
        };
        // a take the user asked for is held by the Price Guard alone; one the urgency decided,
        // by the chase limit too
        let bound = if self.take_manual {
            self.given_limit()
        } else {
            self.bound()
        };
        if let Some(bound) = bound {
            limit = if self.cfg.is_buy {
                limit.min(bound)
            } else {
                limit.max(bound)
            };
        }
        let reaches = if self.cfg.is_buy {
            limit >= opposite
        } else {
            limit <= opposite
        };
        (reaches && limit > Decimal::ZERO).then_some(limit)
    }

    /// One step of a task that takes what is left: the resting order goes first, and once
    /// everything of it is accounted for (the caller waited for that) an IOC takes the rest.
    fn drive_take(
        &mut self,
        limit: Decimal,
        remaining: Decimal,
        resting: bool,
        held: Decimal,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        let mut out = Vec::new();
        if resting {
            out.extend(self.cancel_cmd());
            return out;
        }
        let sz = px::round_sz(remaining, self.spec.sz_decimals);
        if self.notional(sz, limit) < MIN_ORDER_NOTIONAL {
            if held <= Decimal::ZERO {
                self.finish_dust(remaining, limit, now_ms);
            }
            return out;
        }
        let req_id = self.next_req_id();
        let cloid = self.next_cloid();
        self.taker_cloids.insert(cloid);
        self.queue = None;
        self.pending = Some(Pending {
            req_id,
            kind: PendingKind::Take,
            cloid,
            px: limit,
            sz,
            sent_ms: now_ms,
            ahead: 0.0,
        });
        out.push(ExecCmd::Place {
            req_id,
            coin: self.cfg.coin.clone(),
            asset: self.spec.asset_id,
            is_buy: self.cfg.is_buy,
            px: limit,
            sz,
            tif: Tif::Ioc,
            reduce_only: self.cfg.reduce_only,
            cloid,
        });
        out
    }

    /// What is left is too small for the exchange to take as an order: the task ends.
    fn finish_dust(&mut self, remaining: Decimal, at: Decimal, now_ms: u64) {
        let usd = self.notional(remaining, at);
        let reason = if self.filled_total().is_zero() {
            format!(
                "order is below the exchange's $10 minimum ({} ~ ${usd:.2})",
                px::wire(remaining)
            )
        } else {
            format!(
                "finished: the remaining {} (~ ${usd:.2}) is below the exchange's $10 minimum",
                px::wire(remaining)
            )
        };
        let outcome = if self.filled_total().is_zero() {
            ChaseOutcome::Failed
        } else {
            ChaseOutcome::Done
        };
        self.finish(outcome, reason, now_ms);
    }

    /// Urgency: `base` (the price the order would join), or one tick in front of it while the
    /// plan has the order step in. Never across the spread, never while the shield or a reject
    /// holds the order back, and a new step at most once per the plan's interval: between
    /// steps the order stays where its last step put it, or joins `base`.
    fn stepped_in(
        &mut self,
        base: Decimal,
        held_back: bool,
        no_cross: Decimal,
        now_ms: u64,
    ) -> Decimal {
        if !self.step_in || held_back {
            return base;
        }
        let toward: i32 = if self.cfg.is_buy { 1 } else { -1 };
        let ahead = px::step_px(base, toward, self.spec.grid());
        let ahead = if self.cfg.is_buy {
            ahead.min(no_cross)
        } else {
            ahead.max(no_cross)
        };
        let better = if self.cfg.is_buy {
            ahead > base
        } else {
            ahead < base
        };
        if !better {
            return base; // a spread of one tick has no room in front
        }
        if self.step_px == Some(ahead) {
            return ahead;
        }
        let due = self.last_step_ms == 0
            || now_ms
                >= self
                    .last_step_ms
                    .saturating_add(self.cfg.urgency.step_in_every_ms);
        if due {
            self.step_px = Some(ahead);
            self.last_step_ms = now_ms;
            self.stats.steps_in += 1;
            return ahead;
        }
        base
    }

    /// Sets [`ChaseConfig::await_order_final`]; the pairs engine turns it on for its passive legs.
    /// Strict Zero-Overfill keeps it on.
    pub fn set_await_order_final(&mut self, on: bool) {
        self.cfg.await_order_final = on || self.cfg.zero_overfill;
    }

    /// Sets [`ChaseConfig::own_in_book`]: off for a desk whose book never shows its orders.
    pub fn set_own_in_book(&mut self, on: bool) {
        self.cfg.own_in_book = on;
    }

    /// Events the host should mirror into its execution log (drained on each call).
    pub fn take_notes(&mut self) -> Vec<EngineEvent> {
        std::mem::take(&mut self.notes)
    }

    pub fn shield_stats(&self) -> &ShieldStats {
        &self.shield.stats
    }

    /// How often each rule of `edge.rs` acted on this order.
    pub fn edge_stats(&self) -> EdgeStats {
        self.edge.stats
    }

    pub fn id(&self) -> u32 {
        self.id
    }

    pub fn coin(&self) -> &str {
        &self.cfg.coin
    }

    pub fn config(&self) -> &ChaseConfig {
        &self.cfg
    }

    pub fn filled(&self) -> Decimal {
        self.filled
    }

    /// Fills seen plus fills a final status reported that have not arrived yet.
    pub fn filled_bound(&self) -> Decimal {
        self.filled_total()
    }

    pub fn total_sz(&self) -> Decimal {
        self.cfg.total_sz
    }

    /// The most this chase can end up filled with what it has on the exchange right now: its
    /// fills plus the order that rests. `None` while that is in doubt (a request in flight, an
    /// unconfirmed order, late fills awaited, a replaced order without its final status).
    pub fn committed_sz(&self) -> Option<Decimal> {
        let doubt = self.pending.is_some()
            || self.uncertain.is_some()
            || self.force_cancel_pending
            || self.settle_until.is_some()
            || !self.awaiting.is_empty()
            || !self.replaced.is_empty();
        if doubt && self.outcome.is_none() {
            return None;
        }
        let resting = if self.outcome.is_none() {
            self.slice_remaining()
        } else {
            Decimal::ZERO
        };
        Some(self.filled_total() + resting + self.stranded + self.held_back())
    }

    /// Changes the size to work. Lower than what rests: the order is shrunk or pulled on the next
    /// step. Higher: the difference is posted (a resting order is re-posted at the new size).
    pub fn set_total_sz(&mut self, total: Decimal, now_ms: u64) -> Vec<ExecCmd> {
        let total = total.max(Decimal::ZERO);
        if self.outcome.is_some() || total == self.cfg.total_sz {
            return Vec::new();
        }
        self.grown |= total > self.cfg.total_sz;
        self.cfg.total_sz = total;
        self.drive(now_ms)
    }

    pub fn is_paused(&self) -> bool {
        self.paused
    }

    pub fn reason(&self) -> &str {
        &self.reason
    }

    pub fn stats(&self) -> &ChaseStats {
        &self.stats
    }

    /// What the stored top of the book offers on the other side at `limit` or better: the most
    /// an IOC of ours with that limit could take right now.
    pub fn takeable_within(&self, limit: Decimal) -> Decimal {
        let (levels, is_buy) = (
            if self.cfg.is_buy {
                &self.asks
            } else {
                &self.bids
            },
            self.cfg.is_buy,
        );
        levels
            .iter()
            .filter(|l| if is_buy { l.px <= limit } else { l.px >= limit })
            .map(|l| l.sz)
            .sum()
    }

    /// Price and unfilled size of the order that rests, if one does.
    pub fn resting(&self) -> Option<(Decimal, Decimal)> {
        self.slice
            .as_ref()
            .filter(|s| s.oid.is_some() && self.outcome.is_none())
            .map(|s| (s.px, self.slice_remaining()))
    }

    pub fn is_terminal(&self) -> bool {
        self.outcome.is_some()
    }

    pub fn outcome(&self) -> Option<ChaseOutcome> {
        self.outcome
    }

    /// How long the request in flight (a placement, a re-price, a cancel) has waited for the
    /// exchange's answer; `None` with nothing in flight.
    pub fn unanswered_ms(&self, now_ms: u64) -> Option<u64> {
        self.pending
            .as_ref()
            .filter(|p| p.sent_ms > 0)
            .map(|p| now_ms.saturating_sub(p.sent_ms))
    }

    /// The link is back after a stall: what the engine backed off for is acted on now rather
    /// than when the back-off it took in the dark runs out. Sends nothing by itself.
    pub fn link_is_back(&mut self, now_ms: u64) {
        if self.outcome.is_none() && self.retry_at > now_ms {
            self.retry_at = now_ms;
        }
    }

    pub fn builder_lost_on_modify(&self) -> bool {
        self.builder_lost_on_modify
    }

    /// The desk found that `batchModify` drops the builder code (a fill of another engine's
    /// modified order paid none): from now on this one moves its order by cancel + a new order.
    pub fn use_cancel_replace(&mut self) {
        self.cfg.reprice_mode = RepriceMode::CancelReplace;
    }

    pub fn savings(&self) -> SavingsSnapshot {
        self.savings
            .as_ref()
            .map(|s| s.snapshot())
            .unwrap_or_default()
    }

    pub fn on_book(&mut self, book: &L2Book, now_ms: u64) -> Vec<ExecCmd> {
        if book.coin != self.cfg.coin {
            return Vec::new();
        }
        self.bids = book.bids.iter().take(3).cloned().collect();
        self.asks = book.asks.iter().take(3).cloned().collect();
        self.note_own_shown();
        if self.departed.is_some() {
            self.drop_departed(now_ms);
        }
        self.read_tape_book(now_ms);
        // a post-only reject means our view was stale; the extra back-off only lasts until a
        // fresh snapshot arrives
        self.wait_for_book = false;
        self.reject_shift = 0;
        self.shield_on_book(now_ms);
        self.edge_on_book(now_ms);

        if self.arrival_mid.is_none() {
            if let Some(mid) = book.mid() {
                self.anchor(mid);
                if self.savings.is_none() {
                    self.savings = SavingsTracker::new(
                        self.cfg.is_buy,
                        self.cfg.total_sz,
                        book,
                        self.spec.taker_fee,
                        self.spec.maker_fee,
                        self.cfg.fee,
                    );
                }
            }
        }
        // a standing chase starts without a size: its benchmark is taken once it has one
        if self.cfg.standing && self.savings.is_none() && self.cfg.total_sz > Decimal::ZERO {
            self.savings = SavingsTracker::new(
                self.cfg.is_buy,
                self.cfg.total_sz,
                book,
                self.spec.taker_fee,
                self.spec.maker_fee,
                self.cfg.fee,
            );
        }
        self.drive(now_ms)
    }

    /// Sets the arrival mid and the price the order never follows the market beyond.
    fn anchor(&mut self, mid: f64) {
        self.arrival_mid = Some(mid);
        let mid = px::from_f64(mid);
        // Bounded like the host bounds it (NaN = no chase): a huge setting must not overflow the
        // decimal arithmetic below.
        let max_bps = self.cfg.max_chase_bps.clamp(0.0, 10_000.0);
        let band = mid
            .checked_mul(px::from_f64(max_bps / 10_000.0))
            .unwrap_or(Decimal::ZERO);
        let limit = if self.cfg.is_buy {
            px::round_px(
                mid.checked_add(band).unwrap_or(mid),
                self.spec.grid(),
                Round::Down,
            )
        } else {
            px::round_px(mid - band, self.spec.grid(), Round::Up)
        };
        self.limit_px = Some(limit);
        self.limit_px = self.bound();
    }

    /// Measures `max_chase_bps` from the current mid again (each slice of a TWAP gets its own
    /// band; over an hour the first one would be far away).
    pub fn re_anchor(&mut self) {
        match self.book_mid() {
            Some(mid) => self.anchor(mid),
            None => self.arrival_mid = None,
        }
    }

    /// Clock tick; call every 50-100 ms so throttled requotes and settle windows make progress.
    pub fn on_tick(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if self.last_requote_ms > 0 && now_ms.saturating_sub(self.last_requote_ms) > 3_000 {
            self.requote_interval_ms = self.cfg.min_requote_ms;
        }
        self.shield_verdicts(now_ms);
        self.drive(now_ms)
    }

    /// Oracle / mark update for our market (feeds the shield's oracle-shift signal).
    pub fn on_ctx(&mut self, oracle_px: f64, now_ms: u64) -> Vec<ExecCmd> {
        // NaN / infinite is refused too: as a baseline it would skip the next oracle-shift check
        if !(oracle_px > 0.0) || !oracle_px.is_finite() || self.outcome.is_some() {
            return Vec::new();
        }
        if let Some(last) = self.shield.last_oracle {
            let move_bps = (oracle_px - last) / last * 10_000.0;
            let against = if self.cfg.is_buy { -move_bps } else { move_bps };
            if self.cfg.shield.enabled && against >= self.cfg.shield.oracle_shift_bps {
                self.shield.stats.oracle_shifts += 1;
                let text = format!("oracle moved {against:.1} bps against the order");
                self.shield_trip(text, now_ms);
            }
        }
        self.shield.last_oracle = Some(oracle_px);
        self.drive(now_ms)
    }

    fn book_mid(&self) -> Option<f64> {
        Some((to_f64(self.bids.first()?.px) + to_f64(self.asks.first()?.px)) / 2.0)
    }

    /// Top-3 depth on both sides, with our own resting size removed from our side.
    fn shield_depths(&self) -> (f64, f64) {
        let (same, opposite) = if self.cfg.is_buy {
            (&self.bids, &self.asks)
        } else {
            (&self.asks, &self.bids)
        };
        let own = self
            .slice
            .as_ref()
            .filter(|s| s.oid.is_some() && self.cfg.own_in_book)
            .map(|s| (s.px, self.slice_remaining()));
        let same_depth: f64 = same
            .iter()
            .map(|l| match own {
                Some((px, sz)) if px == l.px => to_f64((l.sz - sz).max(Decimal::ZERO)),
                _ => to_f64(l.sz),
            })
            .sum();
        let opposite_depth: f64 = opposite.iter().map(|l| to_f64(l.sz)).sum();
        (same_depth, opposite_depth)
    }

    /// Forgets the depth / imbalance baseline whenever our own order changes (placed, moved,
    /// canceled, filled). Until the exchange confirms it the book may or may not show our order,
    /// so "depth excluding our order" jumps across these events and the shield would react to
    /// our own actions.
    fn shield_reset_baseline(&mut self) {
        self.shield.depth_history.clear();
        self.shield.last_ratio = None;
    }

    fn shield_on_book(&mut self, now_ms: u64) {
        self.shield_verdicts(now_ms);
        let cfg = &self.cfg.shield;
        if !cfg.enabled || self.outcome.is_some() {
            return;
        }
        if self.pending.is_some() {
            // a request is in flight: can't tell whether the book already includes it
            self.shield_reset_baseline();
            return;
        }
        let (same, opposite) = self.shield_depths();
        let window = cfg.depth_window_ms;
        let history = &mut self.shield.depth_history;
        while history
            .front()
            .is_some_and(|(t, _)| now_ms.saturating_sub(*t) > window)
        {
            history.pop_front();
        }
        let recent_max = history.iter().map(|(_, d)| *d).fold(0.0_f64, f64::max);
        history.push_back((now_ms, same));

        let ratio = if same > 0.0 {
            opposite / same
        } else if opposite > 0.0 {
            f64::INFINITY
        } else {
            0.0
        };
        let last_ratio = self.shield.last_ratio.replace(ratio);
        let (depth_drop, imbalance_ratio) = (cfg.depth_drop_pct, cfg.imbalance_ratio);

        if recent_max > 0.0 && same < recent_max * (1.0 - depth_drop / 100.0) {
            self.shield.stats.depth_shocks += 1;
            let drop = (1.0 - same / recent_max) * 100.0;
            self.shield_trip(
                format!("depth on our side collapsed {drop:.0}% within {window} ms"),
                now_ms,
            );
        } else if ratio >= imbalance_ratio && last_ratio.is_some_and(|last| last < imbalance_ratio)
        {
            self.shield.stats.imbalances += 1;
            let shown = if ratio.is_finite() {
                format!("{ratio:.1}:1")
            } else {
                "inf:1".to_string()
            };
            self.shield_trip(format!("book imbalance {shown} against the order"), now_ms);
        }
    }

    /// Steps the order back for the cooldown. A trip while nothing rests or is about to be
    /// posted is counted but changes nothing.
    fn shield_trip(&mut self, why: String, now_ms: u64) {
        if self.cancel_requested || self.paused {
            return;
        }
        let already_active = self
            .shield
            .retreat_until
            .is_some_and(|until| now_ms < until);
        self.shield.retreat_until = Some(now_ms.saturating_add(self.cfg.shield.cooldown_ms));
        if already_active {
            return; // extend the cooldown, do not double-count
        }
        self.shield.stats.retreats += 1;
        self.shield.urgent = true;
        let notional = self
            .slice
            .as_ref()
            .filter(|s| s.oid.is_some())
            .map(|s| to_f64(s.px))
            .unwrap_or(0.0)
            * to_f64(self.slice_remaining());
        if let Some(mid) = self.book_mid() {
            self.shield.marks.push(RetreatMark {
                at_ms: now_ms,
                mid,
                notional,
            });
        }
        let text = format!(
            "toxic retreat #{}: {why} - {} tick(s) back for {} ms",
            self.shield.stats.retreats, self.cfg.shield.retreat_ticks, self.cfg.shield.cooldown_ms
        );
        self.log(now_ms, "shield", text.clone(), Timing::default());
        self.notes.push(EngineEvent {
            t_ms: now_ms,
            kind: "shield",
            text,
            timing: Timing::default(),
        });
    }

    /// Judges retreats that are old enough: did the price go through our old level?
    fn shield_verdicts(&mut self, now_ms: u64) {
        if self.shield.marks.is_empty() {
            return;
        }
        let Some(mid) = self.book_mid() else { return };
        let after = self.cfg.shield.verdict_after_ms;
        let is_buy = self.cfg.is_buy;
        let due: Vec<RetreatMark> = {
            let (ready, pending): (Vec<_>, Vec<_>) = self
                .shield
                .marks
                .drain(..)
                .partition(|m| now_ms.saturating_sub(m.at_ms) >= after);
            self.shield.marks = pending;
            ready
        };
        for mark in due {
            // Positive = the market moved against the side we were resting on, i.e. through us.
            let adverse_bps = if is_buy {
                (mark.mid - mid) / mark.mid
            } else {
                (mid - mark.mid) / mark.mid
            } * 10_000.0;
            self.shield.stats.verdicts += 1;
            self.shield.stats.adverse_bps_sum += adverse_bps;
            let secs = now_ms.saturating_sub(mark.at_ms) as f64 / 1000.0;
            let text = if adverse_bps >= 0.5 {
                self.shield.stats.confirmed += 1;
                self.shield.stats.saved_usd_est += adverse_bps / 10_000.0 * mark.notional;
                format!("retreat verdict: price moved {adverse_bps:+.1} bps against the order in {secs:.0} s - toxic move confirmed")
            } else {
                self.shield.stats.false_alarms += 1;
                format!("retreat verdict: price moved {adverse_bps:+.1} bps in {secs:.0} s - false alarm")
            };
            self.log(now_ms, "shield", text.clone(), Timing::default());
            self.notes.push(EngineEvent {
                t_ms: now_ms,
                kind: "shield",
                text,
                timing: Timing::default(),
            });
        }
    }

    /// The market's flow signals, handed over before the book they belong with: the Toxicity
    /// Guard decides from them whether the order rests at the touch, a tick behind it, or not at
    /// all for a while.
    pub fn on_flow(&mut self, flow: &FlowSignals, now_ms: u64) {
        self.toxicity.vpin = flow.vpin;
        self.toxicity.obi = flow.obi;
        let cfg = &self.cfg.toxicity;
        if !cfg.enabled || self.outcome.is_some() || self.cancel_requested {
            return;
        }
        let own = if self.cfg.is_buy {
            BookSide::Bid
        } else {
            BookSide::Ask
        };
        if cfg.absorption_returns && flow.absorbing == Some(own) {
            let shield_back = self.shield.retreat_until.is_some_and(|u| now_ms < u);
            if self.toxicity.level != ToxicLevel::None || shield_back {
                self.toxicity.level = ToxicLevel::None;
                self.toxicity.until = 0;
                self.shield.retreat_until = None;
                self.shield.urgent = true;
                self.toxicity.stats.absorption_returns += 1;
                let side = if self.cfg.is_buy { "bid" } else { "ask" };
                self.toxicity_note(
                    now_ms,
                    format!("absorption on the {side}: back to the best {side}"),
                );
            }
            return;
        }
        let against = flow
            .obi
            .map_or(0.0, |obi| if self.cfg.is_buy { -obi } else { obi });
        let vpin = flow.vpin.unwrap_or(0.0);
        // A step back or a pause holds while the flow stays one-sided and the book still leans
        // against the order. VPIN lags the move (its buckets keep the move's volume for a while):
        // the book leveling out is what says the move is over, and the order goes back for the
        // fills at the end of it.
        if self.toxicity.level != ToxicLevel::None
            && vpin >= cfg.vpin_high - cfg.vpin_release
            && against >= cfg.obi_against * 0.5
        {
            self.toxicity.until = self
                .toxicity
                .until
                .max(now_ms.saturating_add(STEP_BACK_TICK_MS));
        }
        let want = if against < cfg.obi_against {
            ToxicLevel::None
        } else if vpin >= cfg.vpin_pause {
            ToxicLevel::Pause
        } else if vpin >= cfg.vpin_high {
            ToxicLevel::Retreat
        } else {
            ToxicLevel::None
        };
        if want == ToxicLevel::None {
            return;
        }
        self.toxicity.until = self.toxicity.until.max(now_ms.saturating_add(cfg.hold_ms));
        if want > self.toxicity.level {
            let text = match want {
                ToxicLevel::Pause => {
                    self.toxicity.stats.pauses += 1;
                    format!("toxicity: VPIN {vpin:.2}, book {against:+.2} against the order - off the book until the flow calms down")
                }
                _ => {
                    self.toxicity.stats.retreats += 1;
                    format!(
                        "toxicity: VPIN {vpin:.2}, book {against:+.2} against the order - {} tick(s) back",
                        cfg.retreat_ticks
                    )
                }
            };
            self.toxicity.level = want;
            self.shield.urgent = true;
            self.toxicity_note(now_ms, text);
        }
    }

    fn toxicity_note(&mut self, now_ms: u64, text: String) {
        self.log(now_ms, "toxicity", text.clone(), Timing::default());
        self.notes.push(EngineEvent {
            t_ms: now_ms,
            kind: "toxicity",
            text,
            timing: Timing::default(),
        });
    }

    /// How far the Toxicity Guard holds the order back now (its hold ended: not at all).
    fn toxic_level(&mut self, now_ms: u64) -> ToxicLevel {
        if self.toxicity.level != ToxicLevel::None && now_ms >= self.toxicity.until {
            self.toxicity.level = ToxicLevel::None;
            self.shield.urgent = true;
        }
        self.toxicity.level
    }

    /// Ticks behind the touch the Toxicity Guard holds the order now.
    fn toxicity_offset(&mut self, now_ms: u64) -> i32 {
        match self.toxic_level(now_ms) {
            ToxicLevel::None => 0,
            _ => self.cfg.toxicity.retreat_ticks.max(0),
        }
    }

    /// The lean of the book (`edge.rs`), read on every snapshot while no request is in flight
    /// (until its answer is in, the book may or may not show our own order).
    fn edge_on_book(&mut self, now_ms: u64) {
        let cfg = self.cfg.edge;
        if cfg.lean_against.is_none() || self.outcome.is_some() || self.pending.is_some() {
            return;
        }
        let (with, against) = if cfg.lean_levels <= 1 {
            let top = |bids: bool| self.market_top(bids).map_or(0.0, |(_, sz)| to_f64(sz));
            (top(self.cfg.is_buy), top(!self.cfg.is_buy))
        } else {
            self.shield_depths()
        };
        if self.edge.on_depths(&cfg, with, against) {
            let text = format!(
                "the book leans against the order ({against:.4} against {with:.4}) - a tick back"
            );
            self.log(now_ms, "edge", text, Timing::default());
        }
    }

    /// The leading venue moved `against_bps` against the order within `edge.lead_window_ms`
    /// (the host reads the move off the venue's quotes: `ref_move`). At the limit or beyond it
    /// the order steps back by that move, before the market here follows it.
    pub fn on_lead_move(&mut self, against_bps: f64, now_ms: u64) -> Vec<ExecCmd> {
        let cfg = self.cfg.edge;
        let Some(limit) = cfg.lead_limit_bps(self.flow.vol_bps(now_ms), self.tick_bps()) else {
            return Vec::new();
        };
        if self.outcome.is_some() || self.cancel_requested || self.paused || !(against_bps >= limit)
        {
            return Vec::new();
        }
        let ticks = self
            .ticks_of_bps(against_bps)
            .saturating_add(1)
            .clamp(1, MAX_LEAD_TICKS);
        let until = now_ms.saturating_add(cfg.lead_hold_ms);
        if self.edge.step_back(ticks, until, now_ms) {
            self.edge.stats.leads += 1;
            let text = format!(
                "the leading venue moved {against_bps:.1} bps against the order - {ticks} tick(s) back for {} ms",
                cfg.lead_hold_ms
            );
            self.log(now_ms, "edge", text, Timing::default());
        }
        self.shield.urgent = true;
        self.drive(now_ms)
    }

    /// One tick of this market at the best price of the order's side, in bps.
    fn tick_bps(&self) -> Option<f64> {
        let (best, _) = self.market_top(self.cfg.is_buy)?;
        let tick = (px::step_px(best, 1, self.spec.grid()) - best).abs();
        let (best, tick) = (to_f64(best), to_f64(tick));
        (best > 0.0 && tick > 0.0).then(|| tick / best * 10_000.0)
    }

    /// How many ticks of this market `bps` is at the best price of the order's side, rounded up.
    fn ticks_of_bps(&self, bps: f64) -> i32 {
        let Some((best, _)) = self.market_top(self.cfg.is_buy) else {
            return 1;
        };
        let tick = (px::step_px(best, 1, self.spec.grid()) - best).abs();
        let (best, tick) = (to_f64(best), to_f64(tick));
        if !(best > 0.0 && tick > 0.0 && bps.is_finite()) {
            return 1;
        }
        (bps / 10_000.0 * best / tick)
            .ceil()
            .clamp(1.0, f64::from(MAX_LEAD_TICKS)) as i32
    }

    /// A burst of trades against the order's side (`edge.rs`): a tick back until it has passed.
    fn edge_on_print(&mut self, buyer: bool, now_ms: u64) {
        let cfg = self.cfg.edge;
        let Some(ratio) = cfg.burst_ratio else {
            return;
        };
        if buyer == self.cfg.is_buy || self.cancel_requested || self.paused {
            return; // a print with the order, not against it
        }
        let Some(burst) = self
            .flow
            .burst(self.cfg.is_buy, now_ms)
            .filter(|b| *b >= ratio)
        else {
            return;
        };
        let until = now_ms.saturating_add(cfg.burst_hold_ms);
        if self.edge.step_back(1, until, now_ms) {
            self.edge.stats.bursts += 1;
            let text = format!(
                "a burst of trades against the order ({burst:.0} usual seconds within one) - a tick back for {} ms",
                cfg.burst_hold_ms
            );
            self.log(now_ms, "edge", text, Timing::default());
        }
        self.shield.urgent = true;
    }

    /// Extra passive ticks while a retreat is active.
    fn shield_offset(&mut self, now_ms: u64) -> i32 {
        match self.shield.retreat_until {
            Some(until) if now_ms < until => self.cfg.shield.retreat_ticks.max(0),
            Some(_) => {
                self.shield.retreat_until = None;
                0
            }
            None => 0,
        }
    }

    pub fn on_exec_result(
        &mut self,
        req_id: u64,
        result: ExecResult,
        timing: Timing,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        let Some(pending) = self.pending.take_if(|p| p.req_id == req_id) else {
            return Vec::new();
        };
        // what the book showed where this request sends the order (a refused one leaves none)
        let traced = self.trace_next.take().map(|trace| OwnTrace {
            rests_ms: now_ms,
            ..trace
        });
        self.shield_reset_baseline();
        // Only a definite success ends an error streak. Resetting on a refusal kept every retry
        // of a refused cancel at the first back-off step.
        if !matches!(result, ExecResult::Rejected { .. }) {
            self.error_streak = 0;
        }
        match (pending.kind, result) {
            (PendingKind::Place, ExecResult::Resting { oid })
            | (PendingKind::Place, ExecResult::Filled { oid, .. }) => {
                // back at the price it left: what a snapshot shows there is the new order
                if self.departed.is_some_and(|gone| gone.px == pending.px) {
                    self.departed = None;
                }
                self.trace = traced;
                self.oid_to_cloid.insert(oid, pending.cloid);
                self.slice = Some(Slice {
                    cloid: pending.cloid,
                    oid: Some(oid),
                    px: pending.px,
                    sz: pending.sz,
                    sent_ms: pending.sent_ms,
                });
                self.queue_joined(pending.px, pending.ahead, now_ms);
                self.reject_streak = 0;
                self.stats.placed += 1;
                let text = format!(
                    "post {} @ {}",
                    px::wire(pending.sz),
                    self.fmt_px(pending.px)
                );
                self.log(now_ms, "place", text, timing);
            }
            (PendingKind::Modify, ExecResult::Resting { oid })
            | (PendingKind::Modify, ExecResult::Filled { oid, .. }) => {
                self.forget_own_level(Some(pending.px), now_ms);
                self.trace = traced;
                // what the replaced order filled before the exchange applied this is known only
                // from its final status (unless that is in already)
                let old = self.slice.as_ref().map(|s| (s.cloid, s.sz));
                if let Some((cloid, sz)) =
                    old.filter(|(c, _)| self.cfg.await_order_final && !self.finals.contains_key(c))
                {
                    self.replaced.push(AwaitFinal {
                        cloid,
                        sz: Some(sz),
                        since_ms: now_ms,
                        final_at: None,
                    });
                }
                let from = self
                    .slice
                    .as_ref()
                    .map(|s| self.fmt_px(s.px))
                    .unwrap_or_default();
                self.oid_to_cloid.insert(oid, pending.cloid);
                self.modified_cloids.insert(pending.cloid);
                self.slice = Some(Slice {
                    cloid: pending.cloid,
                    oid: Some(oid),
                    px: pending.px,
                    sz: pending.sz,
                    sent_ms: pending.sent_ms,
                });
                self.queue_joined(pending.px, pending.ahead, now_ms);
                self.reject_streak = 0;
                self.stats.requotes += 1;
                let text = format!(
                    "requote {from} -> {} ({})",
                    self.fmt_px(pending.px),
                    px::wire(pending.sz)
                );
                self.log(now_ms, "requote", text, timing);
            }
            (
                PendingKind::Take,
                ExecResult::Filled {
                    oid,
                    total_sz,
                    avg_px,
                },
            ) => {
                self.oid_to_cloid.insert(oid, pending.cloid);
                self.slice = Some(Slice {
                    cloid: pending.cloid,
                    oid: Some(oid),
                    px: pending.px,
                    sz: pending.sz,
                    sent_ms: pending.sent_ms,
                });
                self.take_misses = 0;
                self.stats.takes += 1;
                // an IOC is over when it is answered: what it filled is the exchange's word
                // already, and its fills are awaited like those of any order that went away
                self.final_reported(&pending.cloid, total_sz, now_ms);
                self.order_went_away(
                    Some(pending.cloid),
                    Some(pending.sz),
                    now_ms,
                    SETTLE_AFTER_CANCEL_MS,
                );
                let text = format!(
                    "took {} @ {} (limit {})",
                    px::wire(total_sz),
                    self.fmt_px(avg_px),
                    self.fmt_px(pending.px)
                );
                self.log(now_ms, "take", text, timing);
            }
            (PendingKind::Take, ExecResult::Resting { oid }) => {
                // an IOC never rests; one that somehow does is pulled before anything else
                self.oid_to_cloid.insert(oid, pending.cloid);
                self.slice = Some(Slice {
                    cloid: pending.cloid,
                    oid: Some(oid),
                    px: pending.px,
                    sz: pending.sz,
                    sent_ms: pending.sent_ms,
                });
                self.force_cancel_pending = true;
                self.log(
                    now_ms,
                    "sync",
                    "the taking order came to rest - canceling it".into(),
                    timing,
                );
            }
            (PendingKind::Cancel, ExecResult::Canceled) => {
                self.stats.cancels += 1;
                self.cancel_refusals = 0;
                self.forget_own_level(None, now_ms);
                let (cloid, sz) = self.slice_ident();
                self.order_went_away(cloid, sz, now_ms, SETTLE_AFTER_CANCEL_MS);
                self.log(now_ms, "cancel", "order canceled".into(), timing);
            }
            (PendingKind::CancelUncertain, ExecResult::Canceled) => {
                // it was on the book after all; what it filled arrives on the fill stream
                let sz = self.uncertain_sz();
                self.uncertain = None;
                self.cancel_refusals = 0;
                self.stats.cancels += 1;
                self.order_went_away(Some(pending.cloid), sz, now_ms, SETTLE_AFTER_MISSING_MS);
                self.log(
                    now_ms,
                    "sync",
                    "the unconfirmed order was resting - canceled it before re-posting".into(),
                    timing,
                );
            }
            (
                kind,
                ExecResult::Rejected {
                    kind: reject,
                    message,
                },
            ) => {
                self.on_reject(kind, &pending, reject, message, timing, now_ms);
            }
            (kind, other) => {
                // should never happen; fail closed
                self.fail_after_cancel = Some(format!("unexpected result {other:?} for {kind:?}"));
                self.settle(now_ms, SETTLE_AFTER_MISSING_MS);
            }
        }
        self.drive(now_ms)
    }

    fn on_reject(
        &mut self,
        kind: PendingKind,
        sent: &Pending,
        reject: RejectKind,
        message: String,
        timing: Timing,
        now_ms: u64,
    ) {
        let cloid = sent.cloid;
        match (kind, reject) {
            // answer lost: the order may be resting, clear the doubt first
            (
                PendingKind::Place | PendingKind::Modify | PendingKind::Take,
                RejectKind::Transport,
            ) => {
                // its size is kept: until the doubt is cleared it may rest and fill
                let pending = Pending {
                    req_id: 0,
                    kind,
                    cloid,
                    px: Decimal::ZERO,
                    sz: sent.sz,
                    sent_ms: 0,
                    ahead: 0.0,
                };
                self.uncertain = Some(pending);
                self.lost.insert(cloid);
                if kind == PendingKind::Modify {
                    // the original or its replacement rests: cancel both, then re-post
                    self.force_cancel_pending = true;
                    self.lost_slice();
                }
                self.error_streak += 1;
                self.retry_after(now_ms, 300);
                self.log(now_ms, "sync", format!("{message} - order not confirmed; canceling it by client id before re-posting"), timing);
            }
            (PendingKind::CancelUncertain, RejectKind::MissingOrder) => {
                // never rested, or already fully filled (fills are on the way)
                let sz = self.uncertain_sz();
                self.uncertain = None;
                self.cancel_refusals = 0;
                self.order_went_away(Some(cloid), sz, now_ms, SETTLE_AFTER_MISSING_MS);
                self.log(
                    now_ms,
                    "sync",
                    "the unconfirmed order is not on the book - waiting for fills, then re-posting"
                        .into(),
                    timing,
                );
            }
            (PendingKind::CancelUncertain, reject) => {
                // Refused or unanswered (rate limit, lost answer, a nonce clash): the unconfirmed
                // order may still rest. Cancel it by client id again after a back-off, post
                // nothing meanwhile.
                self.lost.insert(cloid);
                if self.cancel_refused(reject, &message, timing, now_ms) {
                    self.uncertain = None;
                    return;
                }
                let backoff = self.back_off(now_ms);
                self.log(
                    now_ms,
                    "sync",
                    format!("{message} - clearing the unconfirmed order again in {backoff} ms"),
                    timing,
                );
            }
            (PendingKind::Cancel, RejectKind::MissingOrder) => {
                // gone: fully filled (fills may still be in flight) or canceled elsewhere; wait
                // for the fill stream before deciding what is left to do
                self.cancel_refusals = 0;
                self.forget_own_level(None, now_ms);
                let (cloid, sz) = self.slice_ident();
                self.order_went_away(cloid, sz, now_ms, SETTLE_AFTER_MISSING_MS);
                self.log(
                    now_ms,
                    "sync",
                    "order no longer open - waiting for fills".into(),
                    timing,
                );
            }
            (PendingKind::Cancel, reject) => {
                // Not canceled (rate limit, lost answer, a nonce clash): the order may still rest.
                // Cancel again after a back-off. No settle window expires while the cancel is
                // owed, so a live order is never forgotten and doubled (see `cancel_refused` for
                // the one exception).
                if reject == RejectKind::Transport {
                    self.lost_slice();
                }
                if self.cancel_refused(reject, &message, timing, now_ms) {
                    return;
                }
                self.force_cancel_pending = true;
                let backoff = self.back_off(now_ms);
                self.log(
                    now_ms,
                    "error",
                    format!("cancel not confirmed: {message} - retry in {backoff} ms"),
                    timing,
                );
            }
            (_, RejectKind::RateLimited | RejectKind::Blocked) => {
                // placement or re-price not sent or not accepted: nothing changed on the
                // exchange, back off and retry (lost answers are handled above)
                let backoff = self.back_off(now_ms);
                self.log(
                    now_ms,
                    "error",
                    format!("{message} - retry in {backoff} ms"),
                    timing,
                );
            }
            (PendingKind::Place, RejectKind::WouldCross) => {
                self.note_alo_reject(now_ms, timing);
            }
            (PendingKind::Take, RejectKind::NoLiquidity) => {
                // nothing to match within the limit: the price ran. Look again shortly, a
                // bounded number of times.
                self.take_misses += 1;
                if self.take_misses >= MAX_TAKE_MISSES {
                    let text = format!(
                        "could not take what is left: nothing to match within {} bps of the best price, {} times in a row",
                        self.cfg.urgency.take_slip_bps, self.take_misses
                    );
                    self.finish(ChaseOutcome::Failed, text, now_ms);
                } else {
                    self.retry_after(now_ms, TAKE_RETRY_MS);
                    self.log(
                        now_ms,
                        "take",
                        "nothing to match within the limit - looking again".into(),
                        timing,
                    );
                }
            }
            (PendingKind::Place | PendingKind::Take, RejectKind::MinNotional) => {
                let remaining = self.cfg.total_sz - self.filled_total();
                let text = format!(
                    "finished: the remaining {} is below the exchange's $10 minimum order value",
                    px::wire(remaining)
                );
                let outcome = if self.filled_total().is_zero() {
                    ChaseOutcome::Failed
                } else {
                    ChaseOutcome::Done
                };
                self.finish(outcome, text, now_ms);
            }
            (PendingKind::Place | PendingKind::Take, _) => {
                self.finish(ChaseOutcome::Failed, message, now_ms);
            }
            (PendingKind::Modify, RejectKind::MissingOrder) => {
                // gone, same as for a cancel
                let (cloid, sz) = self.slice_ident();
                self.order_went_away(cloid, sz, now_ms, SETTLE_AFTER_MISSING_MS);
                self.log(
                    now_ms,
                    "sync",
                    "order no longer open - waiting for fills".into(),
                    timing,
                );
            }
            (PendingKind::Modify, RejectKind::WouldCross) => {
                // The replacement was rejected and it is unclear whether the original survived:
                // cancel it explicitly (a no-op if it is gone) and re-post.
                self.note_alo_reject(now_ms, timing);
                self.force_cancel_pending = true;
            }
            (PendingKind::Modify, _) => {
                self.fail_after_cancel = Some(message);
                self.force_cancel_pending = true;
            }
        }
    }

    /// Exponential back-off after a refusal or a lost answer; returns its length (ms).
    fn back_off(&mut self, now_ms: u64) -> u64 {
        self.error_streak += 1;
        let backoff = (500u64 << self.error_streak.min(5)).min(10_000);
        self.retry_after(now_ms, backoff);
        backoff
    }

    /// Nothing new is sent before `now_ms + len_ms`.
    fn retry_after(&mut self, now_ms: u64, len_ms: u64) {
        self.retry_at = now_ms.saturating_add(len_ms);
        self.retry_len_ms = len_ms;
    }

    /// Opens or extends (never shortens) the window in which nothing new is posted, so the fills
    /// of an order that just went away can land first.
    fn settle(&mut self, now_ms: u64, len_ms: u64) {
        let until = now_ms.saturating_add(len_ms);
        if self.settle_until.is_none_or(|current| until >= current) {
            self.settle_until = Some(until);
            self.settle_len_ms = len_ms;
        }
    }

    /// An order of ours went away (canceled, found gone, never placed after all); its late fills
    /// must land before anything new is posted. Live (`await_order_final`) that means until its
    /// final status is in and the fills it reports (bounded, see `finals_in`); otherwise a fixed
    /// pause of `settle_ms`. Orders earlier re-prices replaced whose final status is still out
    /// are awaited with it: the next order is sized on what they filled too.
    fn order_went_away(
        &mut self,
        cloid: Option<Cloid>,
        sz: Option<Decimal>,
        now_ms: u64,
        settle_ms: u64,
    ) {
        self.await_replaced();
        match cloid.filter(|_| self.cfg.await_order_final) {
            Some(cloid) if self.awaiting.iter().any(|a| a.cloid == cloid) => {}
            Some(cloid) => {
                let final_at = self.finals.contains_key(&cloid).then_some(now_ms);
                self.awaiting.push(AwaitFinal {
                    cloid,
                    sz,
                    since_ms: now_ms,
                    final_at,
                });
            }
            None => self.settle(now_ms, settle_ms),
        }
    }

    /// The orders earlier re-prices replaced whose final status is still out are awaited like one that went away.
    fn await_replaced(&mut self) {
        for replaced in std::mem::take(&mut self.replaced) {
            if !self.awaiting.iter().any(|a| a.cloid == replaced.cloid) {
                self.awaiting.push(replaced);
            }
        }
    }

    /// Drops awaited orders that are settled: the final status arrived and every fill it reports
    /// is in (or the order was seen filled in full), or the bounded wait is over. Then what the
    /// final status reported counts as filled, seen or not; with no final status at all the chase
    /// goes on with the fills it has seen. True when none is left.
    fn finals_in(&mut self, now_ms: u64) -> bool {
        if self.awaiting.is_empty() {
            return true;
        }
        let mut notes = Vec::new();
        for awaited in std::mem::take(&mut self.awaiting) {
            let seen = self.seen_of(&awaited.cloid);
            let final_at = awaited
                .final_at
                .or(self.finals.contains_key(&awaited.cloid).then_some(now_ms));
            let settled = match (self.finals.get(&awaited.cloid), final_at) {
                _ if awaited.sz.is_some_and(|sz| seen >= sz) => true,
                (Some(filled), _) if seen >= *filled => true,
                (Some(filled), Some(at)) if now_ms.saturating_sub(at) >= FINAL_FILLS_WAIT_MS => {
                    notes.push(format!(
                        "the exchange reported {} filled on an order whose fills ({} so far) did not all arrive in {} s - counted as filled",
                        px::wire(*filled),
                        px::wire(seen),
                        FINAL_FILLS_WAIT_MS / 1_000
                    ));
                    true
                }
                // a request of it got no answer: only the exchange's word on it ends the wait
                (None, _) if self.waits_for_word(&awaited.cloid) => false,
                (None, _)
                    if now_ms.saturating_sub(awaited.since_ms) >= FINAL_WAIT_MS
                        && self.cfg.zero_overfill =>
                {
                    // its fills may still be on their way with the final status: what it has left
                    // is not posted again until it reports
                    let held = awaited
                        .sz
                        .map_or(Decimal::ZERO, |sz| (sz - seen).max(Decimal::ZERO));
                    notes.push(format!(
                        "no final status of the order within {} s - its unfilled {} stays counted as filled until it reports (Strict Zero-Overfill)",
                        FINAL_WAIT_MS / 1_000,
                        px::wire(held)
                    ));
                    self.unconfirmed.push(AwaitFinal {
                        cloid: awaited.cloid,
                        sz: awaited.sz,
                        since_ms: now_ms,
                        final_at: None,
                    });
                    true
                }
                (None, _) if now_ms.saturating_sub(awaited.since_ms) >= FINAL_WAIT_MS => {
                    notes.push(format!(
                        "no final status of the order within {} s - going on with the fills seen",
                        FINAL_WAIT_MS / 1_000
                    ));
                    true
                }
                _ => false,
            };
            if !settled {
                self.awaiting.push(AwaitFinal {
                    final_at,
                    ..awaited
                });
            }
        }
        for text in notes {
            self.log(now_ms, "sync", text, Timing::default());
        }
        self.awaiting.is_empty()
    }

    /// The order on the book is one a request of which got no answer.
    fn lost_slice(&mut self) {
        if let Some(cloid) = self.slice.as_ref().map(|s| s.cloid) {
            self.lost.insert(cloid);
        }
    }

    /// Whether what this order did is asked of the exchange. A task its user has canceled posts nothing more and does
    /// not wait for it; a venue of a router does, as the router gives what it had left to another one.
    fn waits_for_word(&self, cloid: &Cloid) -> bool {
        self.lost.contains(cloid)
            && !self.finals.contains_key(cloid)
            && (self.cfg.standing || !self.cancel_requested)
    }

    /// Orders whose fate only the exchange can tell: the host asks for their status by client id and answers with
    /// [`Self::on_order_final`] (what it filled; zero when it was never placed) or [`Self::on_order_open`].
    pub fn unknown_orders(&self) -> Vec<Cloid> {
        if self.outcome.is_some() {
            return Vec::new();
        }
        self.awaiting
            .iter()
            .filter(|a| self.waits_for_word(&a.cloid))
            .map(|a| a.cloid)
            .collect()
    }

    /// An order of [`Self::unknown_orders`] rests on the book after all (it arrived after the cancel): it is canceled
    /// by client id again before anything takes its place.
    pub fn on_order_open(&mut self, cloid: &Cloid, now_ms: u64) -> Vec<ExecCmd> {
        let free = self.pending.is_none() && self.uncertain.is_none() && self.outcome.is_none();
        let at = self.awaiting.iter().position(|a| a.cloid == *cloid);
        if let Some(at) = at.filter(|_| free && self.waits_for_word(cloid)) {
            let awaited = self.awaiting.remove(at);
            self.uncertain = Some(Pending {
                req_id: 0,
                kind: PendingKind::Place,
                cloid: *cloid,
                px: Decimal::ZERO,
                sz: awaited.sz.unwrap_or(Decimal::ZERO),
                sent_ms: 0,
                ahead: 0.0,
            });
            self.log(
                now_ms,
                "sync",
                "the unconfirmed order rests on the exchange after all - canceling it by client id"
                    .into(),
                Timing::default(),
            );
        }
        self.drive(now_ms)
    }

    fn slice_ident(&self) -> (Option<Cloid>, Option<Decimal>) {
        (
            self.slice.as_ref().map(|s| s.cloid),
            self.slice.as_ref().map(|s| s.sz),
        )
    }

    /// The size of the unconfirmed order: seen filled in full, it needs no other word.
    fn uncertain_sz(&self) -> Option<Decimal> {
        self.uncertain
            .as_ref()
            .map(|u| u.sz)
            .filter(|sz| *sz > Decimal::ZERO)
    }

    /// Strict Zero-Overfill: what orders with a late final status may still have filled unseen.
    fn held_back(&self) -> Decimal {
        self.unconfirmed
            .iter()
            .map(|u| {
                u.sz.map_or(Decimal::ZERO, |sz| {
                    (sz - self.seen_of(&u.cloid)).max(Decimal::ZERO)
                })
            })
            .sum()
    }

    /// Releases held-back orders: their final status came (what it reports counts from then on),
    /// their fills cover them, or `STRICT_HOLD_MS` of unpaused time passed.
    fn release_unconfirmed(&mut self, now_ms: u64) {
        if self.unconfirmed.is_empty() {
            return;
        }
        let mut expired = 0;
        let (finals, fills) = (&self.finals, &self.fills_by_cloid);
        self.unconfirmed.retain(|u| {
            let seen = fills.get(&u.cloid).copied().unwrap_or(Decimal::ZERO);
            let settled = finals.contains_key(&u.cloid) || u.sz.is_none_or(|sz| seen >= sz);
            let late = now_ms.saturating_sub(u.since_ms) >= STRICT_HOLD_MS;
            expired += usize::from(!settled && late);
            !settled && !late
        });
        if expired > 0 {
            let text = format!("no final status within {} s more - going on with the fills seen (Strict Zero-Overfill)", STRICT_HOLD_MS / 1_000);
            self.log(now_ms, "sync", text, Timing::default());
        }
    }

    /// Fills of order `cloid` seen on the fill stream.
    fn seen_of(&self, cloid: &Cloid) -> Decimal {
        self.fills_by_cloid
            .get(cloid)
            .copied()
            .unwrap_or(Decimal::ZERO)
    }

    /// Fills the final status of `cloid` reports beyond those seen.
    fn outstanding(&self, cloid: &Cloid) -> Decimal {
        self.finals.get(cloid).map_or(Decimal::ZERO, |filled| {
            (*filled - self.seen_of(cloid)).max(Decimal::ZERO)
        })
    }

    /// What has filled, counting fills reported by final statuses that have not arrived yet: what
    /// the next order is sized on.
    fn filled_total(&self) -> Decimal {
        self.filled + self.unseen_filled
    }

    /// Live: whether a fill of the resting order may be in transit. That is a trade print at or
    /// through its price, received since it was sent, that is not one of its accounted fills
    /// (by trade id) and is newer than the latest of them; or a final status reporting fills not
    /// seen yet. A `batchModify` would then size the replacement on stale fills.
    fn fill_may_be_in_flight(&self) -> bool {
        let Some(slice) = self.slice.as_ref().filter(|_| self.cfg.await_order_final) else {
            return false;
        };
        let last_fill = self.fill_times.get(&slice.cloid).copied();
        let at_or_through = |p: &Print| {
            if self.cfg.is_buy {
                p.px <= slice.px
            } else {
                p.px >= slice.px
            }
        };
        self.outstanding(&slice.cloid) > Decimal::ZERO
            || self.prints.iter().any(|p| {
                at_or_through(p)
                    && p.received_ms >= slice.sent_ms
                    && !self.seen_tids.contains(&p.tid)
                    && last_fill.is_none_or(|t| p.time_ms > t)
            })
    }

    /// Whether the resting order can fill at any moment: nobody else rests better on its side
    /// (it is alone in front or tied at the best price), or the other side has come to its price.
    /// An order behind the touch fills only once the market reaches it.
    fn at_touch(&self, now_ms: u64) -> bool {
        let Some(px) = self
            .slice
            .as_ref()
            .filter(|s| s.oid.is_some())
            .map(|s| s.px)
        else {
            return false;
        };
        let is_buy = self.cfg.is_buy;
        let opposite = if is_buy {
            self.asks.first()
        } else {
            self.bids.first()
        };
        let through = opposite.is_some_and(|l| if is_buy { l.px <= px } else { l.px >= px });
        let front = self.best_same_side_ex_own(now_ms).is_none_or(|best| {
            if is_buy {
                px >= best
            } else {
                px <= best
            }
        });
        through || front
    }

    /// Live: how to move the resting order to `target` and `new_sz`. A `batchModify` sizes the
    /// replacement on the fills known now, so it goes out only when it cannot over-fill the task:
    /// even full fills of the orders in doubt (this one, and those earlier re-prices replaced
    /// without a final status yet) would leave room; or every replaced order has reported and no
    /// fill of this one can be in flight (no unexplained print at its price, no unseen fills in a
    /// final status, not at the touch, and the book not moving onto it, which is what a move to
    /// a more passive price follows). Otherwise it is a cancel + replace, except that a plain
    /// re-price waits (bounded) for the final status of a replaced order. Strict Zero-Overfill
    /// keeps only the first case: anything else is a cancel + replace.
    fn reprice_way(
        &self,
        target: Decimal,
        new_sz: Decimal,
        oversized: bool,
        urgent: bool,
        now_ms: u64,
    ) -> Reprice {
        if !self.cfg.await_order_final {
            // no final statuses: nothing tells a fill in transit apart, the size is all there is
            return Reprice::Modify;
        }
        // what held-back orders may still report filled is not there to post either
        let remaining = self.cfg.total_sz - self.filled_total() - self.held_back();
        // the most the replaced orders can have filled unseen: what they had left
        let doubt: Decimal = self
            .replaced
            .iter()
            .filter_map(|r| {
                r.sz.map(|sz| (sz - self.seen_of(&r.cloid)).max(Decimal::ZERO))
            })
            .sum();
        // a modify that succeeds leaves at most the old order's unfilled size minus a lot unseen
        if new_sz + self.slice_remaining() + doubt <= remaining + self.lot() {
            return Reprice::Modify;
        }
        if self.cfg.zero_overfill {
            return Reprice::Cancel("Strict Zero-Overfill: a fill of the order on its way could over-fill a batchModify");
        }
        if let Some(oldest) = self.replaced.iter().map(|r| r.since_ms).min() {
            if oversized || urgent || now_ms.saturating_sub(oldest) >= FINAL_WAIT_MS {
                return Reprice::Cancel("the order it replaced has not reported its fills yet");
            }
            return Reprice::Wait;
        }
        if self.fill_may_be_in_flight() {
            return Reprice::Cancel("a trade at the order's price may have filled it");
        }
        if self.at_touch(now_ms) {
            return Reprice::Cancel(
                "the order is at the touch and could fill before a batchModify lands",
            );
        }
        let current = self.slice.as_ref().map_or(target, |s| s.px);
        if if self.cfg.is_buy {
            target < current
        } else {
            target > current
        } {
            return Reprice::Cancel(
                "the book moved toward the order, which could fill before a batchModify lands",
            );
        }
        Reprice::Modify
    }

    /// A cancel was refused (`reject` is never "order gone" here). Rate limits, local refusals and
    /// lost answers are retried for as long as they last. Any other refusal is counted; after
    /// `MAX_CANCEL_REFUSALS` of them the cancel is given up: the order counts as gone, the log
    /// says it may still rest, and once the settle window is over the chase ends instead of
    /// posting next to it (the host's re-sync, orphan sweep and dead man's switch take it from
    /// there). Returns whether it gave up.
    fn cancel_refused(
        &mut self,
        reject: RejectKind,
        message: &str,
        timing: Timing,
        now_ms: u64,
    ) -> bool {
        if matches!(
            reject,
            RejectKind::RateLimited | RejectKind::Blocked | RejectKind::Transport
        ) {
            return false;
        }
        self.cancel_refusals += 1;
        if self.cancel_refusals < MAX_CANCEL_REFUSALS {
            return false;
        }
        self.cancel_refusals = 0;
        self.stranded += self
            .slice_remaining()
            .max(self.uncertain.as_ref().map_or(Decimal::ZERO, |u| u.sz));
        self.settle(now_ms, SETTLE_AFTER_MISSING_MS);
        let why = format!("its cancel was refused {MAX_CANCEL_REFUSALS} times ({message}), so the order may still rest on the book");
        self.log(
            now_ms,
            "error",
            format!("cancel given up: {why} - nothing more is posted"),
            timing,
        );
        self.abandoned = Some(why);
        true
    }

    /// The wall clock can step back (time sync). No wait may outlast its own length from the
    /// current time, or a step back would freeze the chase until the old time came round again.
    /// A no-op while the clock only moves forward, a tick at a time. After a jump forward the
    /// waits for fills (the settle window, the awaited final statuses) keep what they had left.
    fn clamp_waits(&mut self, now_ms: u64) {
        let step = now_ms.saturating_sub(self.seen_ms);
        let jump = step.saturating_sub(MAX_CLOCK_STEP_MS);
        self.clock_back_ms = self
            .clock_back_ms
            .saturating_add(self.seen_ms.saturating_sub(now_ms))
            .saturating_sub(jump);
        self.seen_ms = now_ms;
        if jump > 0 {
            self.settle_until = self.settle_until.map(|until| until.saturating_add(jump));
            for awaited in self.awaiting.iter_mut().chain(self.replaced.iter_mut()) {
                awaited.since_ms = awaited.since_ms.saturating_add(jump);
                awaited.final_at = awaited.final_at.map(|at| at.saturating_add(jump));
            }
        }
        // the hold of a late final status counts unpaused time only (a pause is the stale-data
        // guard waiting out the very stream that would bring it), and no clock jump
        let frozen = if self.paused { step } else { jump };
        for held in &mut self.unconfirmed {
            held.since_ms = held.since_ms.saturating_add(frozen);
        }
        if let Some(until) = self.settle_until {
            self.settle_until = Some(until.min(now_ms.saturating_add(self.settle_len_ms)));
        }
        self.retry_at = self.retry_at.min(now_ms.saturating_add(self.retry_len_ms));
        self.next_slice_at = self
            .next_slice_at
            .min(now_ms.saturating_add(STEALTH_PAUSE_MS.1));
        self.last_requote_ms = self.last_requote_ms.min(now_ms);
        self.last_step_ms = self.last_step_ms.min(now_ms);
        self.edge.ahead_since = self.edge.ahead_since.map(|since| since.min(now_ms));
        for at in self
            .requote_times
            .iter_mut()
            .chain(self.alo_reject_times.iter_mut())
        {
            *at = (*at).min(now_ms);
        }
        self.alo_hold_until = self
            .alo_hold_until
            .min(now_ms.saturating_add(ALO_BACKOFF_MAX_MS));
        self.toxicity.until = self
            .toxicity
            .until
            .min(now_ms.saturating_add(self.cfg.toxicity.hold_ms.max(STEP_BACK_TICK_MS)));
        if let Some(gone) = &mut self.departed {
            gone.until_ms = gone.until_ms.min(now_ms.saturating_add(OWN_ECHO_MS));
        }
        if let Some(trace) = &mut self.trace {
            trace.rests_ms = trace.rests_ms.min(now_ms);
        }
        if let Some(until) = self.shield.retreat_until {
            self.shield.retreat_until =
                Some(until.min(now_ms.saturating_add(self.cfg.shield.cooldown_ms)));
        }
        for awaited in self
            .awaiting
            .iter_mut()
            .chain(self.replaced.iter_mut())
            .chain(self.unconfirmed.iter_mut())
        {
            awaited.since_ms = awaited.since_ms.min(now_ms);
            awaited.final_at = awaited.final_at.map(|at| at.min(now_ms));
        }
    }

    fn note_alo_reject(&mut self, now_ms: u64, timing: Timing) {
        self.stats.alo_rejects += 1;
        self.reject_streak += 1;
        self.reject_shift = (self.reject_shift + 1).min(MAX_REJECT_SHIFT);
        if self.reject_streak >= 4 {
            // our view of the book is clearly stale; stop guessing until it refreshes
            self.wait_for_book = true;
            self.reject_shift = 0;
        }
        // the storm guard: an exponential wait from the fourth reject in a row, and a ceiling on
        // rejects per second whatever the streak
        while self
            .alo_reject_times
            .front()
            .is_some_and(|at| at.saturating_add(1_000) <= now_ms)
        {
            self.alo_reject_times.pop_front();
        }
        self.alo_reject_times.push_back(now_ms);
        let mut hold_ms = 0;
        if self.reject_streak >= ALO_BACKOFF_FROM {
            let doublings = (self.reject_streak - ALO_BACKOFF_FROM).min(16);
            hold_ms = (ALO_BACKOFF_BASE_MS << doublings).min(ALO_BACKOFF_MAX_MS);
        }
        if self.alo_reject_times.len() >= MAX_ALO_REJECTS_PER_SEC {
            let oldest = self.alo_reject_times.front().copied().unwrap_or(now_ms);
            hold_ms = hold_ms.max(oldest.saturating_add(1_000).saturating_sub(now_ms));
        }
        if hold_ms > 0 {
            self.alo_hold_until = self.alo_hold_until.max(now_ms.saturating_add(hold_ms));
        }
        let text = if hold_ms > 0 {
            format!(
                "post-only rejected {} times in a row - next attempt in {hold_ms} ms (back-off)",
                self.reject_streak
            )
        } else {
            format!(
                "post-only rejected - stepping back {} tick(s)",
                self.reject_shift.max(1)
            )
        };
        self.log(now_ms, "reject", text, timing);
    }

    pub fn on_fill(&mut self, fill: &Fill, now_ms: u64) -> Vec<ExecCmd> {
        if fill.coin != self.cfg.coin || fill.is_buy != self.cfg.is_buy {
            return Vec::new();
        }
        // Only fills of orders this chase placed count. Another order on the same market and side
        // (a taker close sharing the leg tag, a manual order) must not move our books.
        let cloid = fill
            .cloid
            .or_else(|| self.oid_to_cloid.get(&fill.oid).copied());
        if !cloid.is_some_and(|c| self.own_cloids.contains(&c)) || !self.seen_tids.insert(fill.tid)
        {
            return Vec::new();
        }
        self.shield_reset_baseline();
        self.filled += fill.sz;
        let taker = cloid.is_some_and(|c| self.taker_cloids.contains(&c));
        if taker {
            self.taken += fill.sz;
        }
        if let Some(cloid) = cloid {
            // a fill its final status had already reported is no longer "unseen"
            let before = self.outstanding(&cloid);
            *self.fills_by_cloid.entry(cloid).or_insert(Decimal::ZERO) += fill.sz;
            self.unseen_filled -= before - self.outstanding(&cloid);
            let at = if fill.time_ms > 0 {
                fill.time_ms
            } else {
                now_ms
            };
            let latest = self.fill_times.entry(cloid).or_insert(at);
            *latest = (*latest).max(at);
        }
        self.stats.fills += 1;
        if let Some(savings) = self.savings.as_mut() {
            savings.on_fill_as(
                to_f64(fill.px),
                to_f64(fill.sz),
                fill.fee,
                fill.builder_fee,
                taker,
            );
        }
        let text = format!("fill {} @ {}", px::wire(fill.sz), self.fmt_px(fill.px));
        self.log(now_ms, "fill", text, Timing::default());

        // A fill of a modified order that paid no builder fee means `batchModify` dropped the
        // builder code: switch to cancel + replace so the next orders carry it. A spot buy never
        // pays one, so it tells nothing.
        let fee_reported = fill.fee.is_some();
        let builder_paid = fill.builder_fee.unwrap_or(0.0) > 0.0;
        if self.spec.builder_rate(self.cfg.fee, fill.is_buy) > 0.0
            && fee_reported
            && !builder_paid
            && !self.builder_lost_on_modify
            && cloid.is_some_and(|c| self.modified_cloids.contains(&c))
        {
            self.builder_lost_on_modify = true;
            self.cfg.reprice_mode = RepriceMode::CancelReplace;
            self.log(
                now_ms,
                "warn",
                "fill after modify carried no builder fee - switching to cancel+replace".into(),
                Timing::default(),
            );
        }
        self.drive(now_ms)
    }

    /// User cancel: pull the resting order and stop.
    pub fn cancel(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if self.outcome.is_none() && !self.cancel_requested {
            self.cancel_requested = true;
            self.maker_until_ms.get_or_insert(now_ms);
            self.log(
                now_ms,
                "cancel",
                "cancel requested".into(),
                Timing::default(),
            );
        }
        self.drive(now_ms)
    }

    /// Pause (pull the resting order, post nothing) or resume. Used by the HIP-3 guard and the
    /// stale-data guard.
    pub fn set_paused(&mut self, paused: bool, now_ms: u64) -> Vec<ExecCmd> {
        self.set_paused_because(paused, now_ms, "guard or stale market data")
    }

    /// [`MakerChase::set_paused`] with the reason the event log gives (an Anti-Snipe hold names its
    /// rule). The same flag, read in the same places: nothing is added to a quote's decision.
    pub fn set_paused_because(&mut self, paused: bool, now_ms: u64, why: &str) -> Vec<ExecCmd> {
        if self.paused != paused && self.outcome.is_none() {
            self.paused = paused;
            let text = if paused {
                format!("paused ({why})")
            } else {
                "resumed".to_string()
            };
            self.log(now_ms, "pause", text, Timing::default());
        }
        self.drive(now_ms)
    }

    /// Client ids of the orders this chase owns or may own right now (resting, in flight, or
    /// unconfirmed): anything else of ours on the book is an orphan.
    pub fn claimed_cloids(&self) -> Vec<Cloid> {
        let mut out = Vec::new();
        if self.outcome.is_some() {
            return out;
        }
        out.extend(self.slice.as_ref().map(|s| s.cloid));
        out.extend(
            self.pending
                .as_ref()
                .filter(|p| p.kind != PendingKind::Cancel)
                .map(|p| p.cloid),
        );
        out.extend(self.uncertain.as_ref().map(|u| u.cloid));
        out
    }

    /// Client ids of the orders this chase believes are resting.
    pub fn resting_cloids(&self) -> Vec<Cloid> {
        match (&self.slice, &self.pending) {
            (Some(slice), None) if slice.oid.is_some() && self.outcome.is_none() => {
                vec![slice.cloid]
            }
            _ => Vec::new(),
        }
    }

    /// One of our resting orders is no longer open (the host found it missing at a re-sync, or
    /// the paper exchange removed it). Handled like a missing order: wait for its fills, then
    /// post again.
    pub fn on_order_gone(&mut self, cloid: Cloid, now_ms: u64) -> Vec<ExecCmd> {
        let ours = self.pending.is_none()
            && self
                .slice
                .as_ref()
                .is_some_and(|s| s.cloid == cloid && s.oid.is_some());
        if ours && self.outcome.is_none() {
            let sz = self.slice.as_ref().map(|s| s.sz);
            self.order_went_away(Some(cloid), sz, now_ms, SETTLE_AFTER_MISSING_MS);
            self.log(
                now_ms,
                "sync",
                "order is no longer on the book - waiting for its fills, then re-posting".into(),
                Timing::default(),
            );
        }
        self.drive(now_ms)
    }

    /// The exchange's final status of one of our orders (`orderUpdates`: filled, canceled,
    /// marginCanceled, rejected, ...); `filled` is original size minus remaining size. That is
    /// what the order counts as filled from now on, even before its fills arrive, and the next
    /// order is sized on it. An order that went away is awaited until its fills are in (bounded).
    /// If the exchange ended the order we thought was resting, it is treated as gone.
    pub fn on_order_final(&mut self, cloid: &Cloid, filled: Decimal, now_ms: u64) -> Vec<ExecCmd> {
        if !self.own_cloids.contains(cloid) {
            return Vec::new();
        }
        let first = self.final_reported(cloid, filled, now_ms);
        // still believed to rest, i.e. not already going away (cancel answered, settle window
        // open, final awaited)
        let known_gone =
            self.settle_until.is_some() || self.awaiting.iter().any(|a| a.cloid == *cloid);
        let resting = self.pending.is_none()
            && !known_gone
            && self
                .slice
                .as_ref()
                .is_some_and(|s| s.cloid == *cloid && s.oid.is_some());
        if first && resting && self.outcome.is_none() {
            let sz = self.slice.as_ref().map(|s| s.sz);
            self.order_went_away(Some(*cloid), sz, now_ms, SETTLE_AFTER_MISSING_MS);
            let text = format!(
                "the exchange ended the order ({} filled) - waiting for its fills, then re-posting",
                px::wire(filled)
            );
            self.log(now_ms, "sync", text, Timing::default());
        }
        self.drive(now_ms)
    }

    /// The exchange said what order `cloid` filled in all: counted from now on, seen or not.
    /// Returns whether this is the first word on that order.
    fn final_reported(&mut self, cloid: &Cloid, filled: Decimal, now_ms: u64) -> bool {
        let before = self.outstanding(cloid);
        let first = self
            .finals
            .insert(*cloid, filled.max(Decimal::ZERO))
            .is_none();
        self.unseen_filled += self.outstanding(cloid) - before;
        for awaited in self.awaiting.iter_mut().filter(|a| a.cloid == *cloid) {
            awaited.final_at.get_or_insert(now_ms);
        }
        // a replaced order that reported: what it filled now counts, seen or not
        self.replaced.retain(|r| r.cloid != *cloid);
        first
    }

    /// A public trade print of our market (`trades` stream). Live (`await_order_final`), a print
    /// at or through the resting order's price that none of its accounted fills explains means a
    /// fill of it may be in transit, so the next re-price goes as cancel + replace (exact once
    /// the final status is in) instead of a `batchModify` with a stale size. Ignored otherwise.
    ///
    /// Every print is also read by the queue model: it is the speed takers trade at, and at the
    /// resting order's price it shortens the queue ahead.
    pub fn on_trade(&mut self, trade: &Trade, now_ms: u64) {
        if trade.coin != self.cfg.coin || self.outcome.is_some() {
            return;
        }
        let buyer = trade.side == "B";
        let (print_px, print_sz) = (to_f64(trade.px), to_f64(trade.sz));
        self.flow.on_trade(now_ms, print_px, print_sz, buyer);
        self.edge_on_print(buyer, now_ms);
        let own_left = to_f64(self.slice_remaining());
        if let Some(queue) = self.queue.as_mut() {
            queue.on_trade(print_px, print_sz, buyer, own_left);
        }
        if !self.cfg.await_order_final {
            return;
        }
        if self.prints.len() >= MAX_PRINTS {
            self.prints.pop_front();
        }
        let time_ms = if trade.time > 0 { trade.time } else { now_ms };
        self.prints.push_back(Print {
            px: trade.px,
            tid: trade.tid,
            time_ms,
            received_ms: now_ms,
        });
    }

    fn lot(&self) -> Decimal {
        px::lot(self.spec.sz_decimals)
    }

    /// What the current order has filled: the fills seen, or what its final status says if more.
    fn slice_filled(&self) -> Decimal {
        self.slice.as_ref().map_or(Decimal::ZERO, |s| {
            self.seen_of(&s.cloid)
                .max(self.finals.get(&s.cloid).copied().unwrap_or(Decimal::ZERO))
        })
    }

    /// Unfilled size of the order currently (believed to be) resting.
    fn slice_remaining(&self) -> Decimal {
        match &self.slice {
            Some(slice) => (slice.sz - self.slice_filled()).max(Decimal::ZERO),
            None => Decimal::ZERO,
        }
    }

    /// Best price on our side of the book, ignoring our own resting order.
    fn best_same_side_ex_own(&self, now_ms: u64) -> Option<Decimal> {
        let levels = if self.cfg.is_buy {
            &self.bids
        } else {
            &self.asks
        };
        let own = self
            .slice
            .as_ref()
            .filter(|s| s.oid.is_some() && self.cfg.own_in_book)
            .map(|s| (s.px, self.slice_remaining()));
        let first = levels.first()?;
        if let Some((own_px, own_sz)) = own {
            if first.px == own_px && self.own_alone(first, own_sz, now_ms) {
                return levels.get(1).map(|l| l.px);
            }
        }
        Some(first.px)
    }

    /// Whether `level`, at the price our order rests at, is that order and nothing else.
    ///
    /// The size alone does not say it. A smaller level is from a snapshot that predates our
    /// order (everything there is someone else's) and a larger one has others queued with us -
    /// but a level of exactly our size is ours alone OR somebody else's order of that size in a
    /// snapshot formed before ours arrived. The exchange's answer can reach the desk before the
    /// book that shows both; taken for our echo, that level sends the order a tick away from a
    /// touch another trader still holds. So:
    ///
    /// * two orders or more at the level are never ours alone (the count is the exchange's);
    /// * one order of our size is ours once a snapshot received since the request left has shown
    ///   the level change (`OwnTrace::shown`): what the chase holds is then not the picture from
    ///   before the order;
    /// * with no such snapshot - the level looks exactly as it did before we came - it is taken
    ///   for the other trader's until the order has rested for `OWN_ECHO_MS`: by then the
    ///   snapshot with both would have arrived, so the other one left as ours came.
    fn own_alone(&self, level: &Level, own_sz: Decimal, now_ms: u64) -> bool {
        if level.sz != own_sz || level.n > 1 {
            return false;
        }
        match self.trace.filter(|trace| trace.px == level.px) {
            Some(trace) => trace.shown || now_ms >= trace.rests_ms.saturating_add(OWN_ECHO_MS),
            // an order the chase did not trace to its price: by its size, as before
            None => true,
        }
    }

    /// What the book shows at `px` now, before an order of ours goes there (`OwnTrace`).
    fn trace_to(&self, px: Decimal) -> OwnTrace {
        // a re-size at the price the order rests at: the level was traced when it went there
        let resting_there = self
            .slice
            .as_ref()
            .is_some_and(|s| s.oid.is_some() && s.px == px);
        if let Some(trace) = self.trace.filter(|t| resting_there && t.px == px) {
            return trace;
        }
        let levels = if self.cfg.is_buy {
            &self.bids
        } else {
            &self.asks
        };
        OwnTrace {
            px,
            base: levels.iter().find(|l| l.px == px).map(|l| (l.sz, l.n)),
            shown: false,
            rests_ms: 0,
        }
    }

    /// A snapshot just arrived: does it show the level at our order's price changed since the
    /// order went there, and able to hold the order? Then it is not the picture from before the
    /// order, and neither is any that follows it.
    fn note_own_shown(&mut self) {
        if self.trace.is_none() && self.trace_next.is_none() {
            return;
        }
        let resting = self.slice_remaining();
        let flying = self.pending.as_ref().map_or(Decimal::ZERO, |p| p.sz);
        let levels = if self.cfg.is_buy {
            &self.bids
        } else {
            &self.asks
        };
        for (trace, own_sz) in [(&mut self.trace, resting), (&mut self.trace_next, flying)] {
            let Some(trace) = trace.as_mut().filter(|trace| !trace.shown) else {
                continue;
            };
            let level = levels
                .iter()
                .find(|l| l.px == trace.px)
                .map(|l| (l.sz, l.n));
            trace.shown = level != trace.base && level.is_some_and(|(sz, _)| sz >= own_sz);
        }
    }

    /// Our order left its price (canceled, moved to `moved_to`, gone), but the stored top of
    /// book still shows it until the next snapshot. Taken out here, or the next price would be
    /// derived from our own old order: re-posted next to it, and pulled again once a book shows
    /// it alone. The price is remembered for the snapshots still to come (`drop_departed`).
    fn forget_own_level(&mut self, moved_to: Option<Decimal>, now_ms: u64) {
        let Some((px, sz)) = self
            .slice
            .as_ref()
            .filter(|s| s.oid.is_some() && self.cfg.own_in_book)
            .map(|s| (s.px, self.slice_remaining()))
        else {
            return;
        };
        // a re-size at the same price leaves nothing behind
        self.departed = (moved_to != Some(px) && sz > Decimal::ZERO).then_some(Departed {
            px,
            sz,
            until_ms: now_ms.saturating_add(OWN_ECHO_MS),
        });
        if moved_to != Some(px) {
            self.take_out_of_own_side(px, sz);
        }
    }

    /// Takes `sz` of ours out of the stored level at `px`, if the level can hold it. A level
    /// smaller than the order is from a snapshot that does not show the order at all: all of it
    /// is somebody else's and stays. Returns whether the level showed the order.
    fn take_out_of_own_side(&mut self, px: Decimal, sz: Decimal) -> bool {
        let levels = if self.cfg.is_buy {
            &mut self.bids
        } else {
            &mut self.asks
        };
        let Some(i) = levels
            .iter()
            .position(|l| l.px == px)
            .filter(|i| levels[*i].sz >= sz)
        else {
            return false;
        };
        levels[i].sz -= sz;
        if levels[i].sz <= Decimal::ZERO {
            levels.remove(i);
        }
        true
    }

    /// A snapshot formed before the exchange moved our order can arrive after the
    /// acknowledgement and still show the order at the price it left. Counted as somebody
    /// else's bid, it would pull the order back to its own old price (and, a snapshot later,
    /// away again), and its disappearance would look like a collapse of the depth to the shield.
    /// For a second after the move the old order is taken out of that level, once per snapshot;
    /// a snapshot that cannot hold it there ends the watch at once.
    fn drop_departed(&mut self, now_ms: u64) {
        let Some(gone) = self.departed else { return };
        if now_ms >= gone.until_ms || !self.take_out_of_own_side(gone.px, gone.sz) {
            self.departed = None;
        }
    }

    /// Where the order should rest right now. Also updates the `parked` flag.
    fn target_px(&mut self, now_ms: u64) -> Option<Decimal> {
        let grid = self.spec.grid();
        let retreat = self
            .shield_offset(now_ms)
            .max(self.toxicity_offset(now_ms))
            .max(self.edge.offset(now_ms));
        let opposite = if self.cfg.is_buy {
            self.asks.first()?.px
        } else {
            self.bids.first()?.px
        };
        let passive: i32 = if self.cfg.is_buy { -1 } else { 1 };
        // The most aggressive price that still cannot match: one tick inside the opposite best.
        let no_cross = px::step_px(opposite, passive, grid);

        let mut target = match self.best_same_side_ex_own(now_ms) {
            Some(best) => {
                let joined = self.join_px(best);
                let thin = joined != best;
                if thin && !self.edge.thin {
                    self.edge.stats.thins += 1;
                }
                self.edge.thin = thin;
                // the Chase price: a tick inside, unless a guard holds the order back, or it was given
                // a place of its own or
                // joins a deeper level; `no_cross` below keeps it out of a spread of one tick
                let inside = i32::from(
                    self.cfg.urgency.inside && self.cfg.offset_ticks == 0 && retreat == 0 && !thin,
                );
                let base = px::step_px(
                    joined,
                    passive * (self.cfg.offset_ticks - inside + self.reject_shift + retreat),
                    grid,
                );
                let held_back = retreat > 0 || self.reject_shift > 0 || thin;
                self.stepped_in(base, held_back, no_cross, now_ms)
            }
            // Our side is empty apart from us: stay as passive as the spread allows.
            None => self.slice.as_ref().map(|s| s.px).unwrap_or(no_cross),
        };
        target = if self.cfg.is_buy {
            target.min(no_cross)
        } else {
            target.max(no_cross)
        };

        self.parked = false;
        if let Some(limit) = self.bound() {
            if (self.cfg.is_buy && target > limit) || (!self.cfg.is_buy && target < limit) {
                target = limit;
                self.parked = true;
            }
        }
        (target > Decimal::ZERO).then_some(target)
    }

    /// Edge, thin: the price to join when the best price of the order's side holds less than
    /// `edge.thin_touch` times what the order has left - the first price behind it that holds
    /// as much, of the three the chase sees (the last of them when none does). An order that
    /// already rests at the best price stays there: the rule is about joining, not leaving.
    fn join_px(&self, best: Decimal) -> Decimal {
        let Some(times) = self.cfg.edge.thin_touch else {
            return best;
        };
        if self.slice.as_ref().is_some_and(|s| s.px == best) {
            return best;
        }
        let need = to_f64((self.cfg.total_sz - self.filled_total()).max(Decimal::ZERO)) * times;
        let own = self
            .slice
            .as_ref()
            .filter(|s| s.oid.is_some() && self.cfg.own_in_book)
            .map(|s| (s.px, self.slice_remaining()));
        let levels = if self.cfg.is_buy {
            &self.bids
        } else {
            &self.asks
        };
        let mut last = best;
        for level in levels {
            let behind = if self.cfg.is_buy {
                level.px <= best
            } else {
                level.px >= best
            };
            let sz = match own {
                Some((px, sz)) if px == level.px => level.sz - sz,
                _ => level.sz,
            };
            if !behind || sz <= Decimal::ZERO {
                continue;
            }
            last = level.px;
            if to_f64(sz) >= need {
                return level.px;
            }
        }
        last
    }

    fn notional(&self, sz: Decimal, at: Decimal) -> f64 {
        to_f64(sz) * to_f64(at)
    }

    /// Size of the next order to show, or zero if what is left is untradeable dust. `factor`
    /// scales an iceberg slice (Stealth Randomization; 1.0 otherwise).
    fn next_slice_sz(&self, remaining: Decimal, at: Decimal, factor: f64) -> Decimal {
        let szd = self.spec.sz_decimals;
        let remaining = px::round_sz(remaining, szd);
        if self.notional(remaining, at) < MIN_ORDER_NOTIONAL {
            return Decimal::ZERO;
        }
        let mut sz = match self.cfg.slice_sz {
            Some(slice) if slice > Decimal::ZERO => {
                let shown = if factor.is_finite() && factor > 0.0 && factor != 1.0 {
                    px::from_f64(to_f64(slice) * factor)
                } else {
                    slice
                };
                px::round_sz(shown.min(remaining), szd)
            }
            _ => remaining,
        };
        // a slice below the $10 minimum shows the smallest tradeable size instead of ending the
        // task as "dust"
        if self.notional(sz, at) < MIN_ORDER_NOTIONAL {
            sz = self.min_tradeable_sz(at).min(remaining);
        }
        // don't leave a tail too small to trade on its own
        if self.notional(remaining - sz, at) < MIN_ORDER_NOTIONAL {
            sz = remaining;
        }
        sz
    }

    /// Whether Stealth Randomization applies (it needs an iceberg slice to vary).
    fn stealth_active(&self) -> bool {
        self.cfg.stealth && self.cfg.slice_sz.is_some_and(|s| s > Decimal::ZERO)
    }

    /// A uniform number in [0, 1).
    fn next_random(&mut self) -> f64 {
        (splitmix64(&mut self.rng) >> 11) as f64 / (1u64 << 53) as f64
    }

    /// Size factor of the next slice: 1 +- 15 % in stealth mode, exactly 1 otherwise.
    fn stealth_factor(&mut self) -> f64 {
        if !self.stealth_active() {
            return 1.0;
        }
        1.0 - STEALTH_SIZE_JITTER + 2.0 * STEALTH_SIZE_JITTER * self.next_random()
    }

    fn stealth_pause(&mut self, now_ms: u64) {
        if !self.stealth_active() {
            return;
        }
        let (low, high) = STEALTH_PAUSE_MS;
        let pause = low + (self.next_random() * (high - low + 1) as f64) as u64;
        self.next_slice_at = now_ms.saturating_add(pause.min(high));
    }

    /// The smallest whole number of lots worth the exchange's $10 minimum at `at`.
    fn min_tradeable_sz(&self, at: Decimal) -> Decimal {
        let szd = self.spec.sz_decimals;
        let lot = px::lot(szd);
        if at <= Decimal::ZERO {
            return lot;
        }
        let mut sz = px::round_sz(px::from_f64(MIN_ORDER_NOTIONAL / to_f64(at)), szd);
        // Rounding down lost less than one lot; two steps cover any float noise.
        for _ in 0..2 {
            if self.notional(sz, at) >= MIN_ORDER_NOTIONAL {
                break;
            }
            sz += lot;
        }
        sz.max(lot)
    }

    fn next_req_id(&mut self) -> u64 {
        let id = self.next_req;
        self.next_req += 1;
        id
    }

    fn next_cloid(&mut self) -> Cloid {
        self.seq += 1;
        let cloid = make_cloid(self.id, self.leg, self.seq);
        self.own_cloids.insert(cloid);
        // Forget order ids and fill totals of orders replaced long ago. Pruned at twice the bound
        // so it is one pass per ~1,000 orders; at exactly the bound the map refilled with every
        // new order and was scanned on every call.
        if self.oid_to_cloid.len() > 2 * RECENT_CLOIDS {
            let own = &self.own_cloids;
            self.oid_to_cloid.retain(|_, c| own.contains(c));
        }
        // fill totals and final statuses go together (the unseen-fills credit pairs them up)
        if self.fills_by_cloid.len() > 2 * RECENT_CLOIDS
            || self.finals.len() > 2 * RECENT_CLOIDS
            || self.fill_times.len() > 2 * RECENT_CLOIDS
        {
            let own = &self.own_cloids;
            self.fills_by_cloid.retain(|c, _| own.contains(c));
            self.finals.retain(|c, _| own.contains(c));
            self.fill_times.retain(|c, _| own.contains(c));
            self.unseen_filled = self.finals.keys().map(|c| self.outstanding(c)).sum();
        }
        cloid
    }

    /// A price with the number of decimals of the tick at that price (130.50, never 130.5).
    fn fmt_px(&self, value: Decimal) -> String {
        format!(
            "{:.*}",
            px::px_decimals_at(value, self.spec.grid()) as usize,
            value
        )
    }

    fn cancel_cmd(&mut self) -> Option<ExecCmd> {
        let oid = self.slice.as_ref()?.oid?;
        let req_id = self.next_req_id();
        self.pending = Some(Pending {
            req_id,
            kind: PendingKind::Cancel,
            cloid: Cloid([0; 16]),
            px: Decimal::ZERO,
            sz: Decimal::ZERO,
            sent_ms: self.seen_ms,
            ahead: 0.0,
        });
        Some(ExecCmd::Cancel {
            req_id,
            coin: self.cfg.coin.clone(),
            asset: self.spec.asset_id,
            oid,
        })
    }

    fn note_requote(&mut self, now_ms: u64) {
        self.last_requote_ms = now_ms;
        self.requote_times.push_back(now_ms);
        while self
            .requote_times
            .front()
            .is_some_and(|t| now_ms.saturating_sub(*t) > 2_000)
        {
            self.requote_times.pop_front();
        }
        // more than four requotes in two seconds: the book is flickering, slow down
        if self.requote_times.len() > 4 {
            self.requote_interval_ms = (self.requote_interval_ms * 2)
                .min(self.cfg.max_requote_ms.max(self.cfg.min_requote_ms));
            self.requote_times.clear();
        }
    }

    fn drive(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = Vec::new();
        if self.outcome.is_some() {
            return out;
        }
        // every step, a request in flight or not: the clock is watched for jumps
        self.clamp_waits(now_ms);
        if self.pending.is_some() {
            return out;
        }

        // An order whose placement was never confirmed: cancel it by client id first. Nothing
        // else is posted until that is answered (a user cancel waits too).
        if let Some(cloid) = self.uncertain.as_ref().map(|u| u.cloid) {
            if now_ms < self.retry_at {
                return out;
            }
            let req_id = self.next_req_id();
            self.pending = Some(Pending {
                req_id,
                kind: PendingKind::CancelUncertain,
                cloid,
                px: Decimal::ZERO,
                sz: Decimal::ZERO,
                sent_ms: now_ms,
                ahead: 0.0,
            });
            out.push(ExecCmd::CancelByCloid {
                req_id,
                coin: self.cfg.coin.clone(),
                asset: self.spec.asset_id,
                cloid,
            });
            return out;
        }

        // A modify failed and the original may have survived, or a cancel was refused: cancel it
        // explicitly (harmless if it is gone) after the refusal's back-off, before anything
        // else. Nothing below runs until then, so a settle window cannot expire and drop an order
        // that may still rest.
        if self.force_cancel_pending {
            if now_ms < self.retry_at {
                return out;
            }
            self.force_cancel_pending = false;
            if let Some(cmd) = self.cancel_cmd() {
                out.push(cmd);
                return out;
            }
        }

        // Nothing rests, the last order filled whole, and one it had replaced has not said yet what it filled: the
        // next order is sized on that word too.
        if self.slice.is_none() {
            self.await_replaced();
        }

        // The order is gone or going: give its late fills time to arrive. Live, until its final
        // status and fills are in (bounded); otherwise the settle window, cut short when the
        // order is seen filled in full.
        if self.settle_until.is_some() || !self.awaiting.is_empty() {
            let slice_done = self.slice.is_some() && self.slice_remaining() < self.lot();
            let window_over = slice_done || self.settle_until.is_none_or(|until| now_ms >= until);
            let finals_in = self.finals_in(now_ms);
            if !(window_over && finals_in) {
                return out;
            }
            self.settle_until = None;
            if slice_done {
                self.stats.slices_done += 1;
                self.stealth_pause(now_ms);
            }
            self.slice = None;
            if let Some(message) = self.fail_after_cancel.take() {
                self.finish(ChaseOutcome::Failed, message, now_ms);
                return out;
            }
        }

        // A standing chase whose cancel was given up on ends here, whatever its size or pause: its
        // owner must take the venue out (the order may still rest).
        if self.cfg.standing && !self.cancel_requested {
            if let Some(why) = self.abandoned.take() {
                self.finish(ChaseOutcome::Failed, format!("stopped: {why}"), now_ms);
                return out;
            }
        }

        let lot = self.lot();
        // fills reported by final statuses but still in transit count as filled already
        let remaining = self.cfg.total_sz - self.filled_total();
        let resting = self.slice.as_ref().is_some_and(|s| s.oid.is_some());

        if remaining < lot {
            // fully filled; anything still resting is excess and must go
            if resting && self.slice_remaining() >= lot {
                out.extend(self.cancel_cmd());
            } else if self.cfg.standing && !self.cancel_requested && self.abandoned.is_none() {
                if self.slice.take().is_some() {
                    self.stats.slices_done += 1;
                }
            } else {
                if self.slice.take().is_some() {
                    self.stats.slices_done += 1;
                }
                let reason = match self.abandoned.take() {
                    Some(why) => format!("filled, but {why}"),
                    None if self.taken > Decimal::ZERO => format!(
                        "filled ({} of it taken: {})",
                        px::wire(self.taken),
                        self.taking.as_deref().unwrap_or("asked to take")
                    ),
                    None => "filled".into(),
                };
                self.finish(ChaseOutcome::Done, reason, now_ms);
            }
            return out;
        }

        // urgency: the time is up, the price has moved away, or waiting costs more than taking
        if self.taking.is_none() && !self.cancel_requested && !self.paused {
            if let Some(why) = self.take_due(now_ms) {
                self.start_taking(why, now_ms);
            }
        }
        // the Toxicity Guard's pause takes the order off the book the way a pause of the host
        // does (a task that takes what is left has nothing resting to protect)
        let toxic_pause = self.taking.is_none() && self.toxic_level(now_ms) == ToxicLevel::Pause;
        if self.cancel_requested || self.paused || toxic_pause {
            if resting {
                out.extend(self.cancel_cmd());
            } else if self.cancel_requested {
                let reason = match self.abandoned.take() {
                    Some(why) => format!("canceled by user, but {why}"),
                    None => "canceled by user".into(),
                };
                self.finish(ChaseOutcome::Canceled, reason, now_ms);
            } else if let Some(why) = self.abandoned.take() {
                // paused, and the cancel was given up on: no answer will move it on any more
                self.finish(ChaseOutcome::Failed, format!("stopped: {why}"), now_ms);
            }
            return out;
        }

        // a cancel was given up on: that order may still rest, so nothing is posted next to it
        if let Some(why) = self.abandoned.take() {
            self.finish(ChaseOutcome::Failed, format!("stopped: {why}"), now_ms);
            return out;
        }

        // Strict Zero-Overfill: what orders with a late final status may still report filled is
        // not posted again (zero otherwise)
        self.release_unconfirmed(now_ms);
        let held = self.held_back();
        let remaining = remaining - held;

        if now_ms < self.retry_at {
            // An order larger than what is left does not wait out the back-off of a refused
            // request: it could over-fill the task meanwhile. A cancel always goes out.
            if resting && self.slice_remaining() > remaining && self.slice_remaining() >= lot {
                self.log(
                    now_ms,
                    "sync",
                    "the order is larger than what is left - canceling it now".into(),
                    Timing::default(),
                );
                out.extend(self.cancel_cmd());
            }
            return out;
        }
        if self.taking.is_some() {
            match self.take_limit() {
                Some(limit) => {
                    self.take_blocked = false;
                    return self.drive_take(limit, remaining, resting, held, now_ms);
                }
                // the market is beyond the price this order may pay: it goes on as a maker at
                // that price (parked) and takes once the market is back within it
                None if !self.take_blocked && !self.asks.is_empty() && !self.bids.is_empty() => {
                    self.take_blocked = true;
                    self.log(
                        now_ms,
                        "take",
                        "the market is beyond this order's price limit - resting at the limit instead of taking".into(),
                        Timing::default(),
                    );
                }
                None => {}
            }
        }
        // urgency: an order whose chance of a fill within 30 s is low steps in front
        if !self.step_in && resting {
            if let Some(below) = self.cfg.urgency.step_in_below {
                self.step_in = self.forecast(now_ms).is_some_and(|f| f.p30 < below);
            }
        }
        let Some(target) = self.target_px(now_ms) else {
            return out;
        };

        if !resting {
            if self.wait_for_book || now_ms < self.next_slice_at || now_ms < self.alo_hold_until {
                return out;
            }
            let factor = self.stealth_factor();
            let sz = self.next_slice_sz(remaining, target, factor);
            if sz.is_zero() && self.cfg.standing {
                return out; // dust: the owner takes it back or adds to it
            }
            if sz.is_zero() && held > Decimal::ZERO {
                return out; // what is left may be filled already: wait until the late order reports
            }
            if sz.is_zero() {
                // untradeable dust: finish instead of retrying an order the exchange would refuse
                self.finish_dust(remaining, target, now_ms);
                return out;
            }
            let req_id = self.next_req_id();
            let cloid = self.next_cloid();
            self.trace_next = Some(self.trace_to(target));
            let ahead = self.level_without_own(target).unwrap_or(0.0);
            self.pending = Some(Pending {
                req_id,
                kind: PendingKind::Place,
                cloid,
                px: target,
                sz,
                sent_ms: now_ms,
                ahead,
            });
            out.push(ExecCmd::Place {
                req_id,
                coin: self.cfg.coin.clone(),
                asset: self.spec.asset_id,
                is_buy: self.cfg.is_buy,
                px: target,
                sz,
                tif: Tif::Alo,
                reduce_only: self.cfg.reduce_only,
                cloid,
            });
            return out;
        }

        let slice_px = self.slice.as_ref().map(|s| s.px).unwrap_or(target);
        let slice_remaining = self.slice_remaining();
        if slice_remaining < lot {
            // slice complete: show the next one (after a short random pause in stealth mode)
            self.stats.slices_done += 1;
            self.slice = None;
            self.stealth_pause(now_ms);
            return self.drive(now_ms);
        }

        let oversized = slice_remaining > remaining;
        // the total was raised: show the new size (an iceberg slice stays as it is)
        let undersized =
            self.grown && self.cfg.slice_sz.is_none() && remaining - slice_remaining >= lot;
        if slice_px == target && !oversized && !undersized {
            self.shield.urgent = false;
            self.grown = false;
            self.edge.holding = false;
            self.edge.ahead_since = None;
            return out;
        }
        // edge: a new price is the end of a new queue - an order that still has a good chance of
        // a fill where it rests keeps its place when the best price steps ahead of it
        if let Some(hold) = self.cfg.edge.hold_above {
            let ahead = if self.cfg.is_buy {
                target > slice_px
            } else {
                target < slice_px
            };
            if ahead
                && !oversized
                && !undersized
                && self.forecast(now_ms).is_some_and(|f| f.p30 >= hold)
            {
                if !self.edge.holding {
                    self.edge.holding = true;
                    self.edge.stats.holds += 1;
                }
                return out;
            }
        }
        self.edge.holding = false;
        // edge: a best price that has just stepped ahead is followed once it has stood a while
        let ahead = if self.cfg.is_buy {
            target > slice_px
        } else {
            target < slice_px
        };
        match self.cfg.edge.follow_after_ms {
            Some(wait) if ahead && !oversized && !undersized => {
                let since = match self.edge.ahead_since {
                    Some(since) => since,
                    None => {
                        self.edge.ahead_since = Some(now_ms);
                        self.edge.stats.settles += 1;
                        now_ms
                    }
                };
                if now_ms < since.saturating_add(wait) {
                    return out;
                }
            }
            _ => self.edge.ahead_since = None,
        }
        let urgent = std::mem::take(&mut self.shield.urgent);
        if !oversized
            && !urgent
            && now_ms
                < self
                    .last_requote_ms
                    .saturating_add(self.requote_interval_ms)
        {
            self.shield.urgent = urgent;
            return out; // throttled; `on_tick` will retry
        }

        let new_sz = if undersized {
            remaining
        } else {
            slice_remaining.min(remaining)
        };
        let too_small = self.notional(new_sz, target) < MIN_ORDER_NOTIONAL;
        let way = if too_small || self.cfg.reprice_mode == RepriceMode::CancelReplace {
            None
        } else {
            Some(self.reprice_way(target, new_sz, oversized, urgent, now_ms))
        };
        if way == Some(Reprice::Wait) {
            return out; // the replaced order's final status (or its bounded wait) re-runs this
        }
        self.grown = false;
        self.note_requote(now_ms);
        if let Some(Reprice::Cancel(why)) = way {
            // a fill of this order may be in flight, so a `batchModify` would size the
            // replacement on stale fills; cancel + replace waits for the final status instead
            self.stats.cancel_reprices += 1;
            self.log(
                now_ms,
                "requote",
                format!("{why} - re-pricing with cancel + replace"),
                Timing::default(),
            );
            out.extend(self.cancel_cmd());
        } else if way.is_none() {
            out.extend(self.cancel_cmd());
        } else if let Some(oid) = self.slice.as_ref().and_then(|s| s.oid) {
            let req_id = self.next_req_id();
            let cloid = self.next_cloid();
            // Known as a modified order from the moment it is sent: a taker can fill it before
            // the answer to the modify arrives, and that fill is what tells whether the builder
            // code survived the modify.
            self.modified_cloids.insert(cloid);
            self.trace_next = Some(self.trace_to(target));
            // a re-price goes to the back of the queue at its price, at the price it had too
            let ahead = self.level_without_own(target).unwrap_or(0.0);
            self.pending = Some(Pending {
                req_id,
                kind: PendingKind::Modify,
                cloid,
                px: target,
                sz: new_sz,
                sent_ms: now_ms,
                ahead,
            });
            out.push(ExecCmd::Modify {
                req_id,
                coin: self.cfg.coin.clone(),
                asset: self.spec.asset_id,
                oid,
                is_buy: self.cfg.is_buy,
                px: target,
                sz: new_sz,
                reduce_only: self.cfg.reduce_only,
                tif: Tif::Alo,
                cloid,
            });
        }
        out
    }

    fn finish(&mut self, outcome: ChaseOutcome, reason: String, now_ms: u64) {
        if self.outcome.is_some() {
            return;
        }
        self.outcome = Some(outcome);
        self.reason = reason.clone();
        self.finished_ms = Some(now_ms);
        self.maker_until_ms.get_or_insert(now_ms);
        let kind = match outcome {
            ChaseOutcome::Done => "done",
            ChaseOutcome::Canceled => "canceled",
            ChaseOutcome::Failed => "failed",
        };
        self.log(now_ms, kind, reason, Timing::default());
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

    fn phase(&self) -> &'static str {
        match self.outcome {
            Some(ChaseOutcome::Done) => return "done",
            Some(ChaseOutcome::Canceled) => return "canceled",
            Some(ChaseOutcome::Failed) => return "failed",
            None => {}
        }
        match self.pending.as_ref().map(|p| p.kind) {
            Some(PendingKind::Place) => return "placing",
            Some(PendingKind::Modify) => return "requoting",
            // the pull that comes before a take is a part of the take
            Some(PendingKind::Cancel)
                if self.taking.is_some() && !self.cancel_requested && !self.paused =>
            {
                return "taking"
            }
            Some(PendingKind::Cancel) => return "canceling",
            Some(PendingKind::CancelUncertain) => return "checking",
            Some(PendingKind::Take) => return "taking",
            None => {}
        }
        if self.uncertain.is_some() {
            "checking"
        } else if self.taking.is_some() && !self.take_blocked && !self.paused {
            "taking"
        } else if self.settle_until.is_some()
            || !self.awaiting.is_empty()
            || (self.slice.is_none() && !self.unconfirmed.is_empty())
        {
            "settling"
        } else if self.paused {
            "paused"
        } else if self.toxicity.level == ToxicLevel::Pause {
            "retreat"
        } else if self.slice.is_some() {
            if self.parked {
                "parked"
            } else if self.shield.retreat_until.is_some() || self.toxicity.level != ToxicLevel::None
            {
                "retreat"
            } else {
                "resting"
            }
        } else {
            "waiting"
        }
    }

    pub fn snapshot(&self) -> ChaseSnapshot {
        let total = to_f64(self.cfg.total_sz);
        let resting = self.slice.as_ref().filter(|s| s.oid.is_some());
        ChaseSnapshot {
            id: self.id,
            coin: self.cfg.coin.clone(),
            is_buy: self.cfg.is_buy,
            total_sz: px::wire(self.cfg.total_sz),
            filled_sz: px::wire(self.filled),
            progress: if total > 0.0 {
                (to_f64(self.filled) / total).min(1.0)
            } else {
                0.0
            },
            phase: self.phase(),
            outcome: self.outcome,
            reason: self.reason.clone(),
            resting_px: resting.map(|s| self.fmt_px(s.px)),
            resting_sz: resting.map(|_| px::wire(self.slice_remaining())),
            limit_px: self.limit_px.map(|p| self.fmt_px(p)),
            offset_ticks: self.cfg.offset_ticks,
            max_chase_bps: self.cfg.max_chase_bps,
            slice_sz: self.cfg.slice_sz.map(px::wire),
            stealth: self.stealth_active(),
            reduce_only: self.cfg.reduce_only,
            reprice_mode: self.cfg.reprice_mode,
            zero_overfill: self.cfg.zero_overfill,
            requote_interval_ms: self.requote_interval_ms,
            builder_lost_on_modify: self.builder_lost_on_modify,
            stats: self.stats.clone(),
            shield: ShieldSnapshot {
                enabled: self.cfg.shield.enabled,
                active_until_ms: self.shield.retreat_until,
                stats: self.shield.stats.clone(),
            },
            toxicity: ToxicitySnapshot {
                enabled: self.cfg.toxicity.enabled,
                state: match self.toxicity.level {
                    ToxicLevel::None => "none",
                    ToxicLevel::Retreat => "retreat",
                    ToxicLevel::Pause => "pause",
                },
                ticks: match self.toxicity.level {
                    ToxicLevel::None => 0,
                    _ => self.cfg.toxicity.retreat_ticks,
                },
                until_ms: (self.toxicity.level != ToxicLevel::None).then_some(self.toxicity.until),
                vpin: self.toxicity.vpin,
                obi: self.toxicity.obi,
                stats: self.toxicity.stats.clone(),
            },
            savings: self.savings(),
            started_ms: self.started_ms,
            finished_ms: self.finished_ms,
            events: self.events.iter().rev().take(80).cloned().collect(),
            urgency: self.cfg.urgency.urgency.name(),
            take_at_ms: self.cfg.urgency.take_after_ms.map(|after| {
                self.started_ms
                    .saturating_add(after)
                    .saturating_sub(self.clock_back_ms)
            }),
            taking: self.taking.clone(),
            maker_sz: px::wire((self.filled - self.taken).max(Decimal::ZERO)),
            taker_sz: px::wire(self.taken),
            forecast: self
                .outcome
                .is_none()
                .then(|| self.forecast(self.seen_ms))
                .flatten(),
            lead: self.cfg.edge.lead_on(),
            edge: self.edge.stats,
        }
    }
}

#[cfg(test)]
#[path = "maker_chase_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "maker_chase_urgency_tests.rs"]
mod urgency_tests;

#[cfg(test)]
#[path = "maker_chase_edge_tests.rs"]
mod edge_tests;
