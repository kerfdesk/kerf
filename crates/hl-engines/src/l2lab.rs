//! What the desk's own limit orders would have done on a recorded tape: the engine that drives the
//! replay (the exchange it trades on is `l2sim`).
//!
//! The desk's real Smart Maker (`MakerChase`) is driven here exactly as the host drives it, with
//! the events a live session brings: the book (with its own resting order in it, as an exchange
//! shows it), the public prints, the ticks, and for every request an answer, the fills and the
//! final status of the order after the same network delay as the request took. A plain "join the
//! best bid / ask" strategy runs on the same tape for reference. Every order and every cancel takes
//! effect `latency_ms` after the decision, against the book as it is then, so a cancel can lose
//! the race to a fill.
//!
//! No clock and no randomness: the time is the tape's, the engines' seed is a constant, ties are
//! broken by the order things were scheduled in. The same tape and parameters give the same
//! report, byte for byte.

use crate::l2sim::{
    decimal_of, units_of, Book, CancelModel, Event, Exchange, FillKind, ModifyError, PlaceError,
    SimFill,
};
use crate::maker_chase::{ChaseConfig, MakerChase, RepriceMode};
use crate::markout::markout_bps;
use crate::{
    make_cloid, parse_cloid, set_cloid_session, size_for_usd, Cloid, ExecCmd, ExecResult, Fill,
    MarketSpec, Tif, Timing, MIN_ORDER_NOTIONAL,
};
use hl_core::book::{L2Book, Level};
use hl_core::builder::{FeeSchedule, FeeStamp, FeeStanding, FeeTier, VIP_DESK_USD, VIP_PRO_USD};
use hl_core::ws::Trade;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// Version of the report's JSON.
pub const REPORT_VERSION: u32 = 1;

/// What a report says of its adverse selection when it ran with the pessimistic queue (pure
/// fill-through: cancellations all behind the order, its place never improves).
pub const NOTE_FILL_THROUGH: &str = "Fill-through model: adverse selection shown is an upper bound";
/// What a report says when it ran with the proportional or the optimistic queue: the place in the
/// queue is an estimate from the size shown, and the real adverse selection may be higher.
pub const NOTE_QUEUE_ESTIMATE: &str = "Queue-position estimate (PROP/OPT): L2 approximation \u{2014} actual adverse selection may be higher than shown";
/// How a fill is modelled, for whoever reads the `SIZE FILLED` figure: not L3 precision.
pub const NOTE_FILL_MODEL: &str = "Size filled: partial fills follow the tape at the order's price; a print or book move through the price fills what is left at once - an L2 estimate, not L3 precision";

/// The note that belongs to a result: the one of the queue model it was run with.
pub fn queue_model_note(model: CancelModel) -> &'static str {
    match model {
        CancelModel::Pessimistic => NOTE_FILL_THROUGH,
        CancelModel::Proportional | CancelModel::Optimistic => NOTE_QUEUE_ESTIMATE,
    }
}
/// The engines are ticked this often (the desk does it every 50 to 100 ms).
const TICK_MS: u64 = 50;
/// Ticks run over a stretch with no events at most this many times: after that nothing a timer
/// does could change.
const TICKS_PER_GAP: u64 = 2_000;
/// Scheduled things handled between two events of the tape, at most: more is a loop.
const MAX_STEPS: u64 = 2_000_000;
/// Rows of the per-fill table.
pub const TABLE_ROWS: usize = 2_000;
/// Points of the equity curve in the report.
const CURVE_POINTS: usize = 300;
/// The curve is sampled at most this often while it is built.
const CURVE_STEP_MS: u64 = 250;
/// Levels of the book the engine is shown (it reads the top three).
const VIEW_LEVELS: usize = 6;
/// Rounds one run may start, per side.
const MAX_ROUNDS: u32 = 100_000;
/// Fixed seed of the engines: nothing in a replay is random.
const ENGINE_SEED: u64 = 0x4C32_5245_504C_4159;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum StrategyKind {
    /// The desk's Smart Maker, with the settings below.
    #[default]
    SmartMaker,
    /// A plain post-only order at the best price, moved when the best price moves.
    Join,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SideKind {
    #[default]
    Buy,
    Sell,
    Both,
}

/// The account's volume tier, which sets KERF's builder fee.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Tier {
    /// under $25M of 14-day volume
    #[default]
    Standard,
    /// $25M and over
    Pro,
    /// $100M and over
    Desk,
}

impl Tier {
    pub fn parse(text: &str) -> Option<Tier> {
        match text {
            "standard" => Some(Tier::Standard),
            "pro" => Some(Tier::Pro),
            "desk" => Some(Tier::Desk),
            _ => None,
        }
    }

    fn volume(self) -> f64 {
        match self {
            Tier::Standard => 0.0,
            Tier::Pro => VIP_PRO_USD as f64,
            Tier::Desk => VIP_DESK_USD as f64,
        }
    }
}

/// What the replay trades with.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Params {
    pub strategy: StrategyKind,
    pub side: SideKind,
    /// the size of one order, in USD; when it is filled the next one starts
    pub size_usd: f64,
    /// Smart Maker: ticks behind the best price (0 joins it)
    pub offset_ticks: i32,
    /// Smart Maker: the anti-snipe shield
    pub anti_snipe: bool,
    /// one way, decision to effect at the exchange; answers and fills come back as late
    pub latency_ms: u64,
    pub cancel_model: CancelModel,
    pub tier: Tier,
    /// the account is bound to KERF's referral code (the builder fee is then waived at Pro and Desk)
    pub referral: bool,
    pub max_chase_bps: f64,
    pub min_requote_ms: u64,
    /// batchModify, or cancel and place again
    pub reprice: RepriceMode,
}

impl Default for Params {
    fn default() -> Self {
        Params {
            strategy: StrategyKind::SmartMaker,
            side: SideKind::Buy,
            size_usd: 100.0,
            offset_ticks: 0,
            anti_snipe: true,
            latency_ms: 50,
            cancel_model: CancelModel::Proportional,
            tier: Tier::Standard,
            referral: false,
            max_chase_bps: 50.0,
            min_requote_ms: 200,
            reprice: RepriceMode::Modify,
        }
    }
}

impl Params {
    /// The parameters as given, or what is wrong with them.
    pub fn checked(self) -> Result<Params, String> {
        if !(self.size_usd.is_finite()
            && self.size_usd >= MIN_ORDER_NOTIONAL
            && self.size_usd <= 1_000_000.0)
        {
            return Err("the size is $10 to $1,000,000".into());
        }
        if !(-5..=20).contains(&self.offset_ticks) {
            return Err("the offset is -5 to 20 ticks".into());
        }
        if self.latency_ms > 5_000 {
            return Err("the latency is 0 to 5000 ms".into());
        }
        if !(self.max_chase_bps.is_finite() && (0.0..=10_000.0).contains(&self.max_chase_bps)) {
            return Err("the chase limit is 0 to 10000 bps".into());
        }
        if !(50..=10_000).contains(&self.min_requote_ms) {
            return Err("the requote interval is 50 to 10000 ms".into());
        }
        Ok(self)
    }
}

/// The market the tape is of (from the header of the recording).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Market {
    pub coin: String,
    pub asset_id: u32,
    pub sz_decimals: u32,
    pub px_decimals: u32,
    pub spot: bool,
    pub growth_mode: bool,
    /// all-in exchange rates as fractions of the notional (a rebate is negative)
    pub maker_fee: f64,
    pub taker_fee: f64,
    /// the levels a side of the recording shows at most
    pub levels: usize,
}

impl Market {
    fn spec(&self) -> MarketSpec {
        MarketSpec {
            coin: self.coin.clone(),
            asset_id: self.asset_id,
            sz_decimals: self.sz_decimals,
            taker_fee: self.taker_fee,
            maker_fee: self.maker_fee,
            spot: self.spot,
        }
    }

    /// KERF's fee on an order of this market at the tier of `params`.
    pub fn stamp(&self, params: &Params) -> FeeStamp {
        FeeStamp::standing(
            &FeeSchedule::PUBLISHED,
            FeeTier::of(self.growth_mode),
            &FeeStanding::new(params.tier.volume(), params.referral, 0.0),
        )
    }
}

// ---- the strategies ----

/// Where one round of a strategy stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RoundState {
    Working,
    /// the whole size is filled
    Done,
    /// it gave up (the engine says why)
    Failed(String),
}

/// What a round did that the report counts.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RoundCounts {
    pub requotes: u32,
    pub shield_retreats: u32,
}

/// What the replay needs of an engine: the events a host hands it and the commands it answers with.
pub trait Strategy {
    /// `raw`: the market without us; `view`: the book as an exchange shows it, our order in it.
    fn on_book(&mut self, raw: &Book, view: &L2Book, now_ms: u64) -> Vec<ExecCmd>;
    fn on_tick(&mut self, now_ms: u64) -> Vec<ExecCmd>;
    fn on_trade(&mut self, trade: &Trade, now_ms: u64);
    fn on_exec_result(&mut self, req_id: u64, result: ExecResult, now_ms: u64) -> Vec<ExecCmd>;
    fn on_fill(&mut self, fill: &Fill, now_ms: u64) -> Vec<ExecCmd>;
    fn on_order_final(&mut self, cloid: &Cloid, filled: Decimal, now_ms: u64) -> Vec<ExecCmd>;
    fn set_paused(&mut self, paused: bool, now_ms: u64) -> Vec<ExecCmd>;
    fn state(&self) -> RoundState;
    fn counts(&self) -> RoundCounts;
}

/// What a round is started with.
pub struct RoundCtx<'a> {
    pub is_buy: bool,
    pub round: u32,
    /// the number the engine's orders are tagged with: unique to the round
    pub id: u32,
    pub spec: &'a MarketSpec,
    /// the decimals of the recording's price steps (a book's prices are whole numbers of them)
    pub px_decimals: u32,
    pub total_sz: Decimal,
    pub params: &'a Params,
    pub stamp: FeeStamp,
    pub now_ms: u64,
}

/// The Smart Maker of the desk as a strategy.
struct ChaseStrategy(MakerChase);

impl Strategy for ChaseStrategy {
    fn on_book(&mut self, _raw: &Book, view: &L2Book, now_ms: u64) -> Vec<ExecCmd> {
        self.0.on_book(view, now_ms)
    }
    fn on_tick(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        self.0.on_tick(now_ms)
    }
    fn on_trade(&mut self, trade: &Trade, now_ms: u64) {
        self.0.on_trade(trade, now_ms)
    }
    fn on_exec_result(&mut self, req_id: u64, result: ExecResult, now_ms: u64) -> Vec<ExecCmd> {
        self.0
            .on_exec_result(req_id, result, Timing::default(), now_ms)
    }
    fn on_fill(&mut self, fill: &Fill, now_ms: u64) -> Vec<ExecCmd> {
        self.0.on_fill(fill, now_ms)
    }
    fn on_order_final(&mut self, cloid: &Cloid, filled: Decimal, now_ms: u64) -> Vec<ExecCmd> {
        self.0.on_order_final(cloid, filled, now_ms)
    }
    fn set_paused(&mut self, paused: bool, now_ms: u64) -> Vec<ExecCmd> {
        self.0.set_paused(paused, now_ms)
    }
    fn state(&self) -> RoundState {
        match self.0.outcome() {
            None => RoundState::Working,
            Some(crate::maker_chase::ChaseOutcome::Done) => RoundState::Done,
            Some(_) => RoundState::Failed(self.0.reason().to_string()),
        }
    }
    fn counts(&self) -> RoundCounts {
        RoundCounts {
            requotes: self.0.stats().requotes,
            shield_retreats: self.0.shield_stats().retreats,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JoinState {
    Idle,
    Placing(u64),
    Resting,
    Canceling(u64),
    /// the order is gone or going: nothing new until its final status says what it filled
    Settling,
}

/// The reference: a post-only order at the best bid (ask), canceled and posted again when the best
/// price moves. No throttle, no shield, no offset - what simply joining the queue gets.
struct JoinStrategy {
    coin: String,
    asset: u32,
    is_buy: bool,
    id: u32,
    total: Decimal,
    px_decimals: u32,
    state: JoinState,
    paused: bool,
    next_req: u64,
    seq: u64,
    /// the order standing: (exchange id, client id, price, size)
    order: Option<(Option<u64>, Cloid, Decimal, Decimal)>,
    /// what each order of the round filled: from its fills, or its final status if that is more
    seen: Vec<(Cloid, Decimal, bool)>,
    failed: Option<String>,
    cancels: u32,
}

impl JoinStrategy {
    fn new(ctx: &RoundCtx<'_>) -> Self {
        JoinStrategy {
            coin: ctx.spec.coin.clone(),
            asset: ctx.spec.asset_id,
            is_buy: ctx.is_buy,
            id: ctx.id,
            total: ctx.total_sz,
            px_decimals: ctx.px_decimals,
            state: JoinState::Idle,
            paused: false,
            next_req: 1,
            seq: 0,
            order: None,
            seen: Vec::new(),
            failed: None,
            cancels: 0,
        }
    }

    fn filled(&self) -> Decimal {
        self.seen.iter().map(|(_, sz, _)| *sz).sum()
    }

    fn record(&mut self, cloid: Cloid, filled: Decimal, from_final: bool) {
        match self.seen.iter_mut().find(|(c, _, _)| *c == cloid) {
            Some(entry) => {
                entry.1 = if from_final {
                    filled.max(entry.1)
                } else {
                    entry.1 + filled
                };
                entry.2 |= from_final;
            }
            None => self.seen.push((cloid, filled, from_final)),
        }
    }

    fn request(&mut self) -> u64 {
        let id = self.next_req;
        self.next_req += 1;
        id
    }

    fn target(&self, raw: &Book) -> Option<Decimal> {
        let px = if self.is_buy {
            raw.best_bid()
        } else {
            raw.best_ask()
        }?;
        Some(decimal_of(px, self.px_decimals))
    }

    fn drive(&mut self, raw: &Book) -> Vec<ExecCmd> {
        if self.paused || self.failed.is_some() || self.filled() >= self.total {
            if self.paused && matches!(self.state, JoinState::Resting) {
                return self.cancel_now();
            }
            return Vec::new();
        }
        let Some(target) = self.target(raw) else {
            return Vec::new();
        };
        match self.state {
            JoinState::Idle => {
                let left = self.total - self.filled();
                let req_id = self.request();
                self.seq += 1;
                let cloid = make_cloid(self.id, 0, self.seq);
                self.order = Some((None, cloid, target, left));
                self.state = JoinState::Placing(req_id);
                vec![ExecCmd::Place {
                    req_id,
                    coin: self.coin.clone(),
                    asset: self.asset,
                    is_buy: self.is_buy,
                    px: target,
                    sz: left,
                    tif: Tif::Alo,
                    reduce_only: false,
                    cloid,
                }]
            }
            JoinState::Resting => {
                let moved = self
                    .order
                    .as_ref()
                    .is_some_and(|(_, _, px, _)| *px != target);
                if moved {
                    self.cancel_now()
                } else {
                    Vec::new()
                }
            }
            _ => Vec::new(),
        }
    }

    fn cancel_now(&mut self) -> Vec<ExecCmd> {
        let Some((Some(oid), _, _, _)) = self.order else {
            return Vec::new();
        };
        let req_id = self.request();
        self.state = JoinState::Canceling(req_id);
        self.cancels += 1;
        vec![ExecCmd::Cancel {
            req_id,
            coin: self.coin.clone(),
            asset: self.asset,
            oid,
        }]
    }
}

impl Strategy for JoinStrategy {
    fn on_book(&mut self, raw: &Book, _view: &L2Book, _now_ms: u64) -> Vec<ExecCmd> {
        self.drive(raw)
    }
    fn on_tick(&mut self, _now_ms: u64) -> Vec<ExecCmd> {
        Vec::new()
    }
    fn on_trade(&mut self, _trade: &Trade, _now_ms: u64) {}
    fn on_exec_result(&mut self, req_id: u64, result: ExecResult, _now_ms: u64) -> Vec<ExecCmd> {
        match (self.state, result) {
            (JoinState::Placing(req), ExecResult::Resting { oid }) if req == req_id => {
                if let Some(order) = self.order.as_mut() {
                    order.0 = Some(oid);
                }
                self.state = JoinState::Resting;
            }
            (JoinState::Placing(req), ExecResult::Rejected { kind, message }) if req == req_id => {
                self.order = None;
                self.state = JoinState::Idle;
                // it would have crossed: the book moved, the next one is tried; any other refusal
                // is final
                if kind != crate::RejectKind::WouldCross {
                    self.failed = Some(message);
                }
            }
            (JoinState::Canceling(req), ExecResult::Canceled) if req == req_id => {
                self.state = JoinState::Settling;
            }
            // the order was filled before the cancel arrived: its fills are on their way
            (JoinState::Canceling(req), ExecResult::Rejected { .. }) if req == req_id => {
                self.state = JoinState::Settling;
            }
            _ => {}
        }
        Vec::new()
    }
    fn on_fill(&mut self, fill: &Fill, _now_ms: u64) -> Vec<ExecCmd> {
        if let Some(cloid) = fill.cloid {
            self.record(cloid, fill.sz, false);
            let whole = self
                .order
                .as_ref()
                .filter(|(_, c, _, _)| *c == cloid)
                .map(|(_, _, _, sz)| *sz);
            let done = whole.is_some_and(|sz| {
                self.seen
                    .iter()
                    .find(|(c, _, _)| *c == cloid)
                    .is_some_and(|(_, filled, _)| *filled >= sz)
            });
            if done && matches!(self.state, JoinState::Resting) {
                self.order = None;
                self.state = JoinState::Idle;
            }
        }
        Vec::new()
    }
    fn on_order_final(&mut self, cloid: &Cloid, filled: Decimal, _now_ms: u64) -> Vec<ExecCmd> {
        self.record(*cloid, filled, true);
        let current = self.order.as_ref().is_some_and(|(_, c, _, _)| c == cloid);
        if current && matches!(self.state, JoinState::Settling) {
            self.order = None;
            self.state = JoinState::Idle;
        }
        Vec::new()
    }
    fn set_paused(&mut self, paused: bool, _now_ms: u64) -> Vec<ExecCmd> {
        self.paused = paused;
        if paused && matches!(self.state, JoinState::Resting) {
            return self.cancel_now();
        }
        Vec::new()
    }
    fn state(&self) -> RoundState {
        if let Some(why) = &self.failed {
            return RoundState::Failed(why.clone());
        }
        if self.filled() >= self.total {
            RoundState::Done
        } else {
            RoundState::Working
        }
    }
    fn counts(&self) -> RoundCounts {
        RoundCounts {
            requotes: self.cancels,
            shield_retreats: 0,
        }
    }
}

// ---- the tape and the run ----

/// The events of a recording, in order.
pub trait Tape {
    fn next_event(&mut self) -> Option<Event>;
    /// how far through the recording the tape is, 0 to 1
    fn progress(&self) -> f64;
}

/// A tape held in memory (tests, small recordings).
pub struct VecTape {
    events: std::vec::IntoIter<Event>,
    total: usize,
    read: usize,
}

impl VecTape {
    pub fn new(events: Vec<Event>) -> VecTape {
        VecTape {
            total: events.len(),
            events: events.into_iter(),
            read: 0,
        }
    }
}

impl Tape for VecTape {
    fn next_event(&mut self) -> Option<Event> {
        let event = self.events.next();
        if event.is_some() {
            self.read += 1;
        }
        event
    }

    fn progress(&self) -> f64 {
        if self.total == 0 {
            1.0
        } else {
            self.read as f64 / self.total as f64
        }
    }
}

/// How the caller follows a run and stops it.
pub trait Control {
    /// Called now and then with how far the run is (0 to 1); `false` stops it.
    fn report(&mut self, fraction: f64) -> bool;
}

impl<F: FnMut(f64) -> bool> Control for F {
    fn report(&mut self, fraction: f64) -> bool {
        self(fraction)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunError {
    Cancelled,
    Invalid(String),
}

impl std::fmt::Display for RunError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RunError::Cancelled => f.write_str("the replay was cancelled"),
            RunError::Invalid(why) => f.write_str(why),
        }
    }
}

enum Sched {
    /// a command reaches the exchange
    Arrive {
        side: usize,
        epoch: u32,
        cmd: ExecCmd,
    },
    /// its answer reaches the engine
    Result {
        side: usize,
        epoch: u32,
        req_id: u64,
        result: ExecResult,
    },
    Fill {
        side: usize,
        epoch: u32,
        fill: Fill,
    },
    Final {
        side: usize,
        epoch: u32,
        cloid: Cloid,
        filled: Decimal,
    },
}

struct SideState {
    is_buy: bool,
    driver: Option<Box<dyn Strategy>>,
    /// which round the driver is of: what is still on its way from an earlier one is dropped
    epoch: u32,
    engine_id: u32,
}

/// One fill of the run, for the per-fill table.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FillRow {
    pub t_ms: u64,
    pub side: &'static str,
    pub px: f64,
    pub sz: f64,
    pub usd: f64,
    /// the exchange's maker fee and KERF's together
    pub fee_usd: f64,
    /// from the order's arrival to the fill
    pub wait_ms: u64,
    /// size queued ahead of the order when it arrived, in USD
    pub ahead_usd: f64,
    pub kind: &'static str,
    pub m5_bps: Option<f64>,
    pub m5_usd: Option<f64>,
    pub m30_bps: Option<f64>,
    pub m30_usd: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct OrderStats {
    /// rounds started: an order of `size_usd` each, started when the one before it was filled
    pub rounds_started: u32,
    pub rounds_done: u32,
    pub rounds_failed: u32,
    /// orders the exchange accepted (a re-price makes a new one)
    pub posted: u32,
    /// of them, with at least one fill
    pub filled: u32,
    pub fill_rate_orders: Option<f64>,
    pub target_usd: f64,
    pub filled_usd: f64,
    /// filled size over the size of the rounds started
    pub fill_rate_size: Option<f64>,
    pub requotes: u32,
    pub modifies: u32,
    pub cancels: u32,
    pub post_only_rejects: u32,
    pub other_rejects: u32,
    /// a cancel or a modify that found its order already filled
    pub lost_cancel_races: u32,
    pub shield_retreats: u32,
    /// requests that reached the exchange
    pub requests: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Fees {
    pub maker_bps: f64,
    pub builder_bps: f64,
    pub taker_bps: f64,
    pub maker_usd: f64,
    pub builder_usd: f64,
    pub total_usd: f64,
    pub tier: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Pnl {
    /// cash and inventory at the last mid, before fees
    pub gross_usd: f64,
    pub net_usd: f64,
    pub net_bps_of_volume: Option<f64>,
    pub max_drawdown_usd: f64,
    pub position: f64,
    pub position_usd: f64,
    pub buys: u32,
    pub sells: u32,
    pub volume_usd: f64,
}

/// The markout of the fills at one horizon: how the mid moved after them, in their favour (+) or
/// against them (-), weighted by their size.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Horizon {
    pub measured: u32,
    pub bps: Option<f64>,
    pub usd: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct QueueStats {
    pub queue_fills: u32,
    pub through_fills: u32,
    pub book_through_fills: u32,
    pub avg_wait_ms: Option<f64>,
    pub median_wait_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct TapeStats {
    pub events: u64,
    pub books: u64,
    pub trades: u64,
    pub reference: u64,
    pub gaps: u64,
    pub dropped: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Report {
    pub schema_version: u32,
    pub coin: String,
    pub from_ms: u64,
    pub to_ms: u64,
    pub params: Params,
    pub tape: TapeStats,
    pub orders: OrderStats,
    pub fees: Fees,
    pub pnl: Pnl,
    pub markout_5s: Horizon,
    pub markout_30s: Horizon,
    pub queue: QueueStats,
    /// `[t_ms, net equity in USD]`, at most 300 points
    pub curve: Vec<(u64, f64)>,
    pub fills: Vec<FillRow>,
    /// fills beyond the table's rows are counted but not listed
    pub fills_total: u32,
    pub notes: Vec<String>,
    /// what these results say of their adverse selection: follows `params.cancel_model`, the model
    /// the run used, not any setting made after it
    pub queue_model_note: &'static str,
    /// how a fill is modelled (the figure `orders.fill_rate_size` is read with it)
    pub fill_model_note: &'static str,
}

struct Run<'a> {
    market: &'a Market,
    params: &'a Params,
    spec: MarketSpec,
    stamp: FeeStamp,
    px_scale: f64,
    sz_scale: f64,
    ex: Exchange,
    queue: BTreeMap<(u64, u64), Sched>,
    seq: u64,
    tid: u64,
    now: u64,
    next_tick: u64,
    started: bool,
    sides: Vec<SideState>,
    // the market as it was
    mids: Vec<(u64, f64)>,
    last_mid: Option<f64>,
    // the account
    cash: f64,
    pos: f64,
    fees_maker: f64,
    fees_builder: f64,
    volume: f64,
    buys: u32,
    sells: u32,
    peak: f64,
    max_dd: f64,
    curve: Vec<(u64, f64)>,
    rows: Vec<FillRow>,
    /// every fill: `(time, buy, price, size)`, for the markouts
    marks: Vec<(u64, bool, f64, f64)>,
    fills_total: u32,
    waits: Vec<u64>,
    kinds: [u32; 3],
    filled_orders: BTreeSet<u64>,
    stats: OrderStats,
    tape: TapeStats,
    notes: Vec<String>,
    first_ms: u64,
    last_ms: u64,
}

/// Runs `params` over `tape`; the Smart Maker or the join reference as the parameters say.
pub fn run(
    market: &Market,
    params: &Params,
    tape: &mut dyn Tape,
    control: &mut dyn Control,
) -> Result<Report, RunError> {
    let mut factory = |ctx: &RoundCtx<'_>| -> Box<dyn Strategy> {
        match ctx.params.strategy {
            StrategyKind::SmartMaker => {
                let mut cfg = ChaseConfig::new(ctx.spec.coin.clone(), ctx.is_buy, ctx.total_sz);
                // as the desk sets it in paper and live: re-post only on the exchange's word
                cfg.await_order_final = true;
                cfg.offset_ticks = ctx.params.offset_ticks;
                cfg.max_chase_bps = ctx.params.max_chase_bps;
                cfg.min_requote_ms = ctx.params.min_requote_ms;
                cfg.reprice_mode = ctx.params.reprice;
                cfg.fee = ctx.stamp;
                cfg.shield.enabled = ctx.params.anti_snipe;
                cfg.seed = ENGINE_SEED;
                Box::new(ChaseStrategy(MakerChase::new(
                    ctx.id,
                    cfg,
                    ctx.spec.clone(),
                    ctx.now_ms,
                )))
            }
            StrategyKind::Join => Box::new(JoinStrategy::new(ctx)),
        }
    };
    simulate(market, params, tape, control, &mut factory)
}

/// [`run`] with the strategy of each round made by `factory` (the tests hand in scripted ones).
pub fn simulate(
    market: &Market,
    params: &Params,
    tape: &mut dyn Tape,
    control: &mut dyn Control,
    factory: &mut dyn FnMut(&RoundCtx<'_>) -> Box<dyn Strategy>,
) -> Result<Report, RunError> {
    let params = params.clone().checked().map_err(RunError::Invalid)?;
    // client order ids carry a session tag: a replay is always session 0, whatever thread it is on
    set_cloid_session(0);
    let sides: Vec<SideState> = match params.side {
        SideKind::Buy => vec![true],
        SideKind::Sell => vec![false],
        SideKind::Both => vec![true, false],
    }
    .into_iter()
    .map(|is_buy| SideState {
        is_buy,
        driver: None,
        epoch: 0,
        engine_id: 0,
    })
    .collect();
    let mut run = Run {
        market,
        params: &params,
        spec: market.spec(),
        stamp: market.stamp(&params),
        px_scale: 10f64.powi(market.px_decimals as i32),
        sz_scale: 10f64.powi(market.sz_decimals as i32),
        ex: Exchange::new(params.cancel_model, market.levels),
        queue: BTreeMap::new(),
        seq: 0,
        tid: 0,
        now: 0,
        next_tick: 0,
        started: false,
        sides,
        mids: Vec::new(),
        last_mid: None,
        cash: 0.0,
        pos: 0.0,
        fees_maker: 0.0,
        fees_builder: 0.0,
        volume: 0.0,
        buys: 0,
        sells: 0,
        peak: 0.0,
        max_dd: 0.0,
        curve: Vec::new(),
        rows: Vec::new(),
        marks: Vec::new(),
        fills_total: 0,
        waits: Vec::new(),
        kinds: [0; 3],
        filled_orders: BTreeSet::new(),
        stats: OrderStats::default(),
        tape: TapeStats::default(),
        notes: Vec::new(),
        first_ms: 0,
        last_ms: 0,
    };
    run.go(tape, control, factory)
}

impl Run<'_> {
    fn go(
        &mut self,
        tape: &mut dyn Tape,
        control: &mut dyn Control,
        factory: &mut dyn FnMut(&RoundCtx<'_>) -> Box<dyn Strategy>,
    ) -> Result<Report, RunError> {
        let mut seen = 0u64;
        while let Some(event) = tape.next_event() {
            seen += 1;
            if seen.is_multiple_of(1_024) && !control.report(tape.progress()) {
                return Err(RunError::Cancelled);
            }
            // the clock only moves forward, whatever order the tape gives
            let t = event.t_ms().max(self.now);
            if !self.started {
                self.started = true;
                self.first_ms = t;
                self.now = t;
                self.next_tick = (t / TICK_MS + 1) * TICK_MS;
            }
            self.advance_to(t)?;
            self.now = t;
            self.last_ms = t;
            self.tape.events += 1;
            match event {
                Event::Book { bids, asks, .. } => {
                    self.tape.books += 1;
                    self.on_book(Book { bids, asks }, factory);
                }
                Event::Trade {
                    px, sz, buy, tid, ..
                } => {
                    self.tape.trades += 1;
                    self.on_trade(px, sz, buy, tid);
                }
                Event::Reference { .. } => self.tape.reference += 1,
                Event::Gap { up, .. } => {
                    self.tape.gaps += u64::from(!up);
                    self.on_gap(up);
                }
                Event::Dropped { count, .. } => self.tape.dropped += count,
            }
        }
        control.report(1.0);
        if !self.started {
            return Err(RunError::Invalid("the recording holds no events".into()));
        }
        // what is on its way settles; nothing new is asked of the tape
        let end = self.now + 2 * self.params.latency_ms + 2_000;
        self.advance_to(end)?;
        Ok(self.report())
    }

    fn push(&mut self, due: u64, sched: Sched) {
        self.seq += 1;
        self.queue.insert((due, self.seq), sched);
    }

    /// Everything scheduled before `t` happens, in order: arrivals at the exchange, answers and
    /// fills reaching the engines, and the engines' ticks.
    fn advance_to(&mut self, t: u64) -> Result<(), RunError> {
        let mut steps = 0u64;
        let mut ticks = 0u64;
        loop {
            let scheduled = self.queue.keys().next().map(|k| k.0);
            let (due, is_tick) = match scheduled {
                Some(s) if s <= self.next_tick => (s, false),
                _ => (self.next_tick, true),
            };
            if due >= t {
                break;
            }
            steps += 1;
            if steps > MAX_STEPS {
                return Err(RunError::Invalid(
                    "the strategy never stopped sending requests: the replay was stopped".into(),
                ));
            }
            self.now = self.now.max(due);
            if is_tick {
                ticks += 1;
                if ticks > TICKS_PER_GAP {
                    // a long quiet stretch: nothing a timer does can still change
                    self.next_tick = (t / TICK_MS + 1) * TICK_MS;
                    continue;
                }
                self.next_tick = (due / TICK_MS + 1) * TICK_MS;
                self.tick();
            } else if let Some((_, sched)) = self.queue.pop_first() {
                self.handle(sched);
            }
        }
        Ok(())
    }

    fn tick(&mut self) {
        for side in 0..self.sides.len() {
            let now = self.now;
            if let Some(cmds) = self.with_driver(side, |d| d.on_tick(now)) {
                self.send(side, cmds);
            }
        }
    }

    fn with_driver<R>(&mut self, side: usize, f: impl FnOnce(&mut dyn Strategy) -> R) -> Option<R> {
        let mut driver = self.sides[side].driver.take()?;
        let out = f(driver.as_mut());
        self.sides[side].driver = Some(driver);
        Some(out)
    }

    /// Commands the engine of `side` decided now reach the exchange after the latency.
    fn send(&mut self, side: usize, cmds: Vec<ExecCmd>) {
        let (due, epoch) = (self.now + self.params.latency_ms, self.sides[side].epoch);
        for cmd in cmds {
            self.push(due, Sched::Arrive { side, epoch, cmd });
        }
    }

    fn handle(&mut self, sched: Sched) {
        let now = self.now;
        match sched {
            Sched::Arrive { side, epoch, cmd } => {
                // a command of an earlier round still reaches the exchange; only its answer is
                // no longer wanted
                let (result, finals) = self.arrive(&cmd);
                let due = now + self.params.latency_ms;
                self.push(
                    due,
                    Sched::Result {
                        side,
                        epoch,
                        req_id: cmd.req_id(),
                        result,
                    },
                );
                for (cloid, filled) in finals {
                    self.push(
                        due,
                        Sched::Final {
                            side,
                            epoch,
                            cloid,
                            filled,
                        },
                    );
                }
            }
            Sched::Result {
                side,
                epoch,
                req_id,
                result,
            } => {
                if self.sides[side].epoch != epoch {
                    return;
                }
                if let Some(cmds) =
                    self.with_driver(side, |d| d.on_exec_result(req_id, result, now))
                {
                    self.send(side, cmds);
                }
            }
            Sched::Fill { side, epoch, fill } => {
                if self.sides[side].epoch != epoch {
                    return;
                }
                if let Some(cmds) = self.with_driver(side, |d| d.on_fill(&fill, now)) {
                    self.send(side, cmds);
                }
            }
            Sched::Final {
                side,
                epoch,
                cloid,
                filled,
            } => {
                if self.sides[side].epoch != epoch {
                    return;
                }
                if let Some(cmds) =
                    self.with_driver(side, |d| d.on_order_final(&cloid, filled, now))
                {
                    self.send(side, cmds);
                }
            }
        }
    }

    fn px_dec(&self, units: i64) -> Decimal {
        decimal_of(units, self.market.px_decimals)
    }

    fn sz_dec(&self, units: i64) -> Decimal {
        decimal_of(units, self.market.sz_decimals)
    }

    /// One command reaches the exchange: its answer, and the final statuses of orders it ended.
    fn arrive(&mut self, cmd: &ExecCmd) -> (ExecResult, Vec<(Cloid, Decimal)>) {
        self.stats.requests += 1;
        let now = self.now;
        let mut finals = Vec::new();
        let result = match cmd {
            ExecCmd::Place {
                is_buy,
                px,
                sz,
                tif,
                reduce_only,
                cloid,
                ..
            } => {
                if *tif != Tif::Alo {
                    self.stats.other_rejects += 1;
                    ExecResult::rejected("only post-only orders are replayed")
                } else {
                    match self.units(*px, *sz, *reduce_only) {
                        Err(refusal) => {
                            self.stats.other_rejects += 1;
                            refusal
                        }
                        Ok((px_u, sz_u)) => match self.ex.place(*is_buy, px_u, sz_u, *cloid, now) {
                            Ok(oid) => {
                                self.stats.posted += 1;
                                ExecResult::Resting { oid }
                            }
                            Err(error) => self.refusal(error),
                        },
                    }
                }
            }
            ExecCmd::Modify {
                oid,
                px,
                sz,
                reduce_only,
                cloid,
                ..
            } => match self.units(*px, *sz, *reduce_only) {
                Err(refusal) => {
                    self.stats.other_rejects += 1;
                    refusal
                }
                Ok((px_u, sz_u)) => match self.ex.modify(*oid, px_u, sz_u, *cloid, now) {
                    Ok((new, old)) => {
                        self.stats.posted += 1;
                        self.stats.modifies += 1;
                        finals.push((old.cloid, self.sz_dec(old.sz - old.left)));
                        ExecResult::Resting { oid: new }
                    }
                    Err(ModifyError::Missing) => {
                        self.stats.lost_cancel_races += 1;
                        ExecResult::rejected("Cannot modify canceled or filled order")
                    }
                    Err(ModifyError::Refused(error)) => self.refusal(error),
                },
            },
            ExecCmd::Cancel { oid, .. } => self.cancel(Some(*oid), None, &mut finals),
            ExecCmd::CancelByCloid { cloid, .. } => self.cancel(None, Some(*cloid), &mut finals),
            _ => {
                self.stats.other_rejects += 1;
                ExecResult::rejected("this kind of request is not replayed")
            }
        };
        (result, finals)
    }

    fn cancel(
        &mut self,
        oid: Option<u64>,
        cloid: Option<Cloid>,
        finals: &mut Vec<(Cloid, Decimal)>,
    ) -> ExecResult {
        let oid = oid.or_else(|| cloid.and_then(|c| self.ex.find_cloid(&c)));
        match oid.and_then(|oid| self.ex.cancel(oid)) {
            Some(old) => {
                self.stats.cancels += 1;
                finals.push((old.cloid, self.sz_dec(old.sz - old.left)));
                ExecResult::Canceled
            }
            None => {
                self.stats.lost_cancel_races += 1;
                ExecResult::rejected("Order was never placed, already canceled, or filled.")
            }
        }
    }

    /// An order's price and size in the recording's units, or the exchange's refusal.
    fn units(&self, px: Decimal, sz: Decimal, reduce_only: bool) -> Result<(i64, i64), ExecResult> {
        let (Some(px_u), Some(sz_u)) = (
            units_of(px, self.market.px_decimals),
            units_of(sz, self.market.sz_decimals),
        ) else {
            return Err(ExecResult::rejected(
                "Price must be divisible by tick size.",
            ));
        };
        if sz_u <= 0 || px_u <= 0 {
            return Err(ExecResult::rejected("Order has invalid size."));
        }
        if !reduce_only
            && px_u as f64 / self.px_scale * (sz_u as f64 / self.sz_scale) < MIN_ORDER_NOTIONAL
        {
            return Err(ExecResult::rejected(
                "Order must have minimum value of $10.",
            ));
        }
        Ok((px_u, sz_u))
    }

    fn refusal(&mut self, error: PlaceError) -> ExecResult {
        match error {
            PlaceError::NoBook => {
                self.stats.other_rejects += 1;
                ExecResult::blocked("no market data for this market yet")
            }
            PlaceError::WouldCross { bid, ask } => {
                self.stats.post_only_rejects += 1;
                let shown =
                    |p: Option<i64>| p.map_or("-".to_string(), |p| self.px_dec(p).to_string());
                ExecResult::rejected(format!(
                    "Post only order would have immediately matched, bbo was {}@{}.",
                    shown(bid),
                    shown(ask)
                ))
            }
            PlaceError::Invalid(why) => {
                self.stats.other_rejects += 1;
                ExecResult::rejected(format!("Order has invalid price or size: {why}."))
            }
        }
    }

    fn on_book(&mut self, raw: Book, factory: &mut dyn FnMut(&RoundCtx<'_>) -> Box<dyn Strategy>) {
        let t = self.now;
        let fills = self.ex.on_book(raw.clone(), t);
        self.fills_booked(fills);
        if let (Some(bid), Some(ask)) = (raw.best_bid(), raw.best_ask()) {
            let mid = (bid as f64 + ask as f64) / 2.0 / self.px_scale;
            self.last_mid = Some(mid);
            match self.mids.last_mut() {
                Some(last) if last.0 == t => last.1 = mid,
                _ => self.mids.push((t, mid)),
            }
            self.mark(mid);
        }
        let view = self.view_of(&raw, t);
        for side in 0..self.sides.len() {
            self.arm(side, &raw, factory);
            let now = self.now;
            if let Some(cmds) = self.with_driver(side, |d| d.on_book(&raw, &view, now)) {
                self.send(side, cmds);
            }
        }
    }

    /// The book as an exchange shows it to its clients: the market with our orders in it.
    fn view_of(&self, raw: &Book, t: u64) -> L2Book {
        let mut bids: Vec<(i64, i64)> = raw.bids.iter().take(VIEW_LEVELS).copied().collect();
        let mut asks: Vec<(i64, i64)> = raw.asks.iter().take(VIEW_LEVELS).copied().collect();
        for order in self.ex.orders() {
            let side = if order.is_buy { &mut bids } else { &mut asks };
            let at = side.iter().position(|l| {
                if order.is_buy {
                    l.0 <= order.px
                } else {
                    l.0 >= order.px
                }
            });
            match at {
                Some(i) if side[i].0 == order.px => side[i].1 += order.left,
                Some(i) => side.insert(i, (order.px, order.left)),
                None => side.push((order.px, order.left)),
            }
        }
        let levels = |side: Vec<(i64, i64)>| -> Vec<Level> {
            side.into_iter()
                .map(|(px, sz)| Level {
                    px: self.px_dec(px),
                    sz: self.sz_dec(sz),
                    n: 1,
                })
                .collect()
        };
        L2Book {
            coin: self.market.coin.clone(),
            time_ms: t,
            bids: levels(bids),
            asks: levels(asks),
        }
    }

    /// A side without a round, or whose round is over, starts the next one (the order of the same
    /// size again), once the book has a price to size it by.
    fn arm(
        &mut self,
        side: usize,
        raw: &Book,
        factory: &mut dyn FnMut(&RoundCtx<'_>) -> Box<dyn Strategy>,
    ) {
        let state = self.sides[side].driver.as_ref().map(|d| d.state());
        match state {
            Some(RoundState::Working) => return,
            Some(RoundState::Done) => {
                self.stats.rounds_done += 1;
                self.close_round(side);
            }
            Some(RoundState::Failed(why)) => {
                self.stats.rounds_failed += 1;
                if self.notes.len() < 5 {
                    self.notes.push(format!("a round failed: {why}"));
                }
                self.close_round(side);
            }
            None => {}
        }
        if self.stats.rounds_started >= MAX_ROUNDS * self.sides.len() as u32 {
            return;
        }
        let (Some(bid), Some(ask)) = (raw.best_bid(), raw.best_ask()) else {
            return;
        };
        let mid = (bid as f64 + ask as f64) / 2.0 / self.px_scale;
        let total = size_for_usd(self.params.size_usd, mid, self.market.sz_decimals);
        if total.is_zero() || px_f(total) * mid < MIN_ORDER_NOTIONAL {
            return;
        }
        let state = &mut self.sides[side];
        state.epoch += 1;
        let round = state.epoch;
        state.engine_id = round * 2 + u32::from(!state.is_buy);
        let ctx = RoundCtx {
            is_buy: state.is_buy,
            round,
            id: state.engine_id,
            spec: &self.spec,
            px_decimals: self.market.px_decimals,
            total_sz: total,
            params: self.params,
            stamp: self.stamp,
            now_ms: self.now,
        };
        self.sides[side].driver = Some(factory(&ctx));
        self.stats.rounds_started += 1;
        self.stats.target_usd += px_f(total) * mid;
    }

    /// What an engine counted is added to the run's. The shield's retreats count only while the
    /// setting is on: with it off the report says 0, whatever an engine claims.
    fn add_counts(&mut self, counts: RoundCounts) {
        self.stats.requotes += counts.requotes;
        if self.params.anti_snipe {
            self.stats.shield_retreats += counts.shield_retreats;
        }
    }

    /// The round is over: what its engine counted is kept, and what it left on the exchange goes.
    fn close_round(&mut self, side: usize) {
        if let Some(driver) = self.sides[side].driver.take() {
            self.add_counts(driver.counts());
        }
        let id = self.sides[side].engine_id;
        let orphans: Vec<u64> = self
            .ex
            .orders()
            .filter(|o| parse_cloid(&o.cloid).is_some_and(|(engine, _, _)| engine == id))
            .map(|o| o.oid)
            .collect();
        for oid in orphans {
            self.ex.cancel(oid);
        }
    }

    fn on_trade(&mut self, px: i64, sz: i64, buy: bool, tid: u64) {
        let t = self.now;
        let fills = self.ex.on_trade(px, sz, buy, t);
        self.fills_booked(fills);
        let trade = Trade {
            coin: self.market.coin.clone(),
            side: if buy { "B" } else { "A" }.into(),
            px: self.px_dec(px),
            sz: self.sz_dec(sz),
            time: t,
            tid,
            users: None,
        };
        for side in 0..self.sides.len() {
            self.with_driver(side, |d| d.on_trade(&trade, t));
        }
    }

    /// The connection went down: the engines pull their orders, as the desk's stale-data guard
    /// makes them; it came back: they go on.
    fn on_gap(&mut self, up: bool) {
        if !up {
            self.ex.forget_book();
        }
        for side in 0..self.sides.len() {
            let now = self.now;
            if let Some(cmds) = self.with_driver(side, |d| d.set_paused(!up, now)) {
                self.send(side, cmds);
            }
        }
    }

    /// Fills at the exchange: booked in the account now, told to the engine after the latency.
    fn fills_booked(&mut self, fills: Vec<SimFill>) {
        for fill in fills {
            let px = fill.px as f64 / self.px_scale;
            let sz = fill.sz as f64 / self.sz_scale;
            let usd = px * sz;
            let maker = usd * self.market.maker_fee;
            let builder = usd * self.stamp.rate_on(self.market.spot, fill.is_buy);
            self.fees_maker += maker;
            self.fees_builder += builder;
            self.volume += usd;
            if fill.is_buy {
                self.cash -= usd;
                self.pos += sz;
                self.buys += 1;
            } else {
                self.cash += usd;
                self.pos -= sz;
                self.sells += 1;
            }
            self.cash -= maker + builder;
            self.stats.filled_usd += usd;
            self.filled_orders.insert(fill.oid);
            self.fills_total += 1;
            self.marks.push((fill.t_ms, fill.is_buy, px, sz));
            let wait = fill.t_ms.saturating_sub(fill.arrived_ms);
            self.waits.push(wait);
            self.kinds[match fill.kind {
                FillKind::Queue => 0,
                FillKind::Through => 1,
                FillKind::BookThrough => 2,
            }] += 1;
            if self.rows.len() < TABLE_ROWS {
                self.rows.push(FillRow {
                    t_ms: fill.t_ms,
                    side: if fill.is_buy { "buy" } else { "sell" },
                    px,
                    sz,
                    usd,
                    fee_usd: maker + builder,
                    wait_ms: wait,
                    ahead_usd: fill.ahead_at_arrival as f64 / self.sz_scale * px,
                    kind: fill.kind.name(),
                    m5_bps: None,
                    m5_usd: None,
                    m30_bps: None,
                    m30_usd: None,
                });
            }
            let side = self
                .sides
                .iter()
                .position(|s| s.is_buy == fill.is_buy)
                .unwrap_or(0);
            let epoch = self.sides[side].epoch;
            self.tid += 1;
            let told = Fill {
                coin: self.market.coin.clone(),
                oid: fill.oid,
                cloid: Some(fill.cloid),
                tid: self.tid,
                px: self.px_dec(fill.px),
                sz: self.sz_dec(fill.sz),
                is_buy: fill.is_buy,
                fee: Some(maker + builder),
                builder_fee: Some(builder),
                fee_base: None,
                crossed: false,
                time_ms: fill.t_ms,
            };
            let due = self.now + self.params.latency_ms;
            self.push(
                due,
                Sched::Fill {
                    side,
                    epoch,
                    fill: told,
                },
            );
            if fill.done {
                let filled = self.sz_dec(fill.filled_total);
                self.push(
                    due,
                    Sched::Final {
                        side,
                        epoch,
                        cloid: fill.cloid,
                        filled,
                    },
                );
            }
        }
    }

    /// The account at the mid now: the drawdown and the equity curve.
    fn mark(&mut self, mid: f64) {
        let equity = self.cash + self.pos * mid;
        self.peak = self.peak.max(equity);
        self.max_dd = self.max_dd.max(self.peak - equity);
        let due = self
            .curve
            .last()
            .is_none_or(|(t, _)| self.now.saturating_sub(*t) >= CURVE_STEP_MS);
        if due {
            self.curve.push((self.now, equity));
        }
    }

    /// The mid at `t`: the last one at or before it (`None` past the end of the tape).
    fn mid_at(&self, t: u64) -> Option<f64> {
        if t > self.last_ms {
            return None;
        }
        let i = self.mids.partition_point(|(at, _)| *at <= t);
        (i > 0).then(|| self.mids[i - 1].1)
    }

    fn report(&mut self) -> Report {
        // what the live engines counted
        for side in 0..self.sides.len() {
            if let Some(driver) = &self.sides[side].driver {
                let counts = driver.counts();
                self.add_counts(counts);
            }
        }
        let mid_end = self.last_mid.unwrap_or(0.0);
        let equity = self.cash + self.pos * mid_end;
        if self.last_mid.is_some() && self.curve.last().is_none_or(|(t, _)| *t != self.last_ms) {
            self.curve.push((self.last_ms, equity));
        }
        // the markouts of every fill, from the mids of the tape (the table lists the first ones)
        let mut m5 = (0u32, 0.0f64, 0.0f64, 0.0f64);
        let mut m30 = (0u32, 0.0f64, 0.0f64, 0.0f64);
        for (row, (t, is_buy, px, sz)) in self.marks.clone().into_iter().enumerate() {
            for (horizon, acc) in [(5_000u64, &mut m5), (30_000, &mut m30)] {
                let result = self
                    .mid_at(t + horizon)
                    .and_then(|mid| markout_bps(is_buy, px, mid));
                if let Some(bps) = result {
                    let usd = bps / 10_000.0 * px * sz;
                    acc.0 += 1;
                    acc.1 += bps * px * sz;
                    acc.2 += px * sz;
                    acc.3 += usd;
                    if let Some(listed) = self.rows.get_mut(row) {
                        if horizon == 5_000 {
                            listed.m5_bps = Some(bps);
                            listed.m5_usd = Some(usd);
                        } else {
                            listed.m30_bps = Some(bps);
                            listed.m30_usd = Some(usd);
                        }
                    }
                }
            }
        }
        let horizon = |m: (u32, f64, f64, f64)| Horizon {
            measured: m.0,
            bps: (m.2 > 0.0).then(|| m.1 / m.2),
            usd: m.3,
        };
        let fees_total = self.fees_maker + self.fees_builder;
        let volume = self.volume;
        let net = equity;
        let mut waits = self.waits.clone();
        waits.sort_unstable();
        let queue = QueueStats {
            queue_fills: self.kinds[0],
            through_fills: self.kinds[1],
            book_through_fills: self.kinds[2],
            avg_wait_ms: (!waits.is_empty())
                .then(|| waits.iter().sum::<u64>() as f64 / waits.len() as f64),
            median_wait_ms: waits.get(waits.len() / 2).copied(),
        };
        let mut orders = self.stats.clone();
        orders.filled = self.filled_orders.len() as u32;
        orders.fill_rate_orders =
            (orders.posted > 0).then(|| f64::from(orders.filled) / f64::from(orders.posted));
        orders.fill_rate_size =
            (orders.target_usd > 0.0).then(|| orders.filled_usd / orders.target_usd);
        let mut notes = self.notes.clone();
        if self.fills_total == 0 {
            notes.push("no order was filled on this tape".into());
        }
        if self.fills_total as usize > self.rows.len() {
            notes.push(format!(
                "the table lists the first {} of {} fills; the totals count all of them",
                self.rows.len(),
                self.fills_total
            ));
        }
        if self.tape.dropped > 0 {
            notes.push(format!(
                "the recording lost {} records while it was made: the tape has holes",
                self.tape.dropped
            ));
        }
        if self.tape.gaps > 0 {
            notes.push(format!(
                "the market data connection dropped {} time(s) during the recording: the engine paused for each",
                self.tape.gaps
            ));
        }
        let curve = thin(&self.curve, CURVE_POINTS);
        let builder_bps = self
            .stamp
            .rate_on(self.market.spot, self.params.side == SideKind::Sell)
            * 10_000.0;
        Report {
            schema_version: REPORT_VERSION,
            coin: self.market.coin.clone(),
            from_ms: self.first_ms,
            to_ms: self.last_ms,
            params: self.params.clone(),
            tape: self.tape.clone(),
            orders,
            fees: Fees {
                maker_bps: self.market.maker_fee * 10_000.0,
                builder_bps,
                taker_bps: self.market.taker_fee * 10_000.0,
                maker_usd: self.fees_maker,
                builder_usd: self.fees_builder,
                total_usd: fees_total,
                tier: match self.params.tier {
                    Tier::Standard => "standard",
                    Tier::Pro => "pro",
                    Tier::Desk => "desk",
                }
                .into(),
            },
            pnl: Pnl {
                gross_usd: net + fees_total,
                net_usd: net,
                net_bps_of_volume: (volume > 0.0).then(|| net / volume * 10_000.0),
                max_drawdown_usd: self.max_dd,
                position: self.pos,
                position_usd: self.pos * mid_end,
                buys: self.buys,
                sells: self.sells,
                volume_usd: volume,
            },
            markout_5s: horizon(m5),
            markout_30s: horizon(m30),
            queue,
            curve,
            fills: self.rows.clone(),
            fills_total: self.fills_total,
            notes,
            queue_model_note: queue_model_note(self.params.cancel_model),
            fill_model_note: NOTE_FILL_MODEL,
        }
    }
}

fn px_f(value: Decimal) -> f64 {
    hl_core::px::to_f64(value)
}

/// At most `n` points of a series, evenly spaced, the first and the last kept.
fn thin(points: &[(u64, f64)], n: usize) -> Vec<(u64, f64)> {
    if points.len() <= n || n < 2 {
        return points.to_vec();
    }
    (0..n)
        .map(|i| points[i * (points.len() - 1) / (n - 1)])
        .collect()
}

#[cfg(test)]
#[path = "l2lab_tests.rs"]
mod tests;
