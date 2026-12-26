// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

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

use crate::edge::{EdgeConfig, EdgeStats};
use crate::l2sim::{
    decimal_of, units_of, Book, CancelModel, Event, ExactQueue, Exchange, FillKind, ModifyError,
    PlaceError, SimFill,
};
use crate::maker_chase::{ChaseConfig, MakerChase, RepriceMode};
use crate::markout::markout_bps;
use crate::queue_model::{FlowMeter, Forecast, HORIZONS_S};
use crate::ref_move::RefTrack;
use crate::urgency::{Urgency, UrgencyPlan};
use crate::{
    make_cloid, parse_cloid, set_cloid_session, size_for_usd, Cloid, ExecCmd, ExecResult, Fill,
    MarketSpec, Tif, Timing, MIN_ORDER_NOTIONAL,
};
use hl_core::book::{L2Book, Level};
use hl_core::builder::{FeeSchedule, FeeStamp, FeeStanding, FeeTier, VIP_DESK_USD, VIP_PRO_USD};
use hl_core::ws::Trade;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

/// Version of the report's JSON.
pub const REPORT_VERSION: u32 = 1;

/// What a report says of its adverse selection when it ran with the pessimistic queue (pure
/// fill-through: cancellations all behind the order, its place never improves).
pub const NOTE_FILL_THROUGH: &str = "Fill-through model: adverse selection shown is an upper bound";
/// What a report says when it ran with the proportional or the optimistic queue: the place in the
/// queue is an estimate from the size shown, and the real adverse selection may be higher.
pub const NOTE_QUEUE_ESTIMATE: &str = "Queue-position estimate (PROP/OPT): L2 approximation \u{2014} actual adverse selection may be higher than shown";
/// How a fill is modelled, for whoever reads the `SIZE FILLED` figure: not L3 precision.
pub const NOTE_FILL_MODEL: &str = "Size filled: partial fills follow the tape at the order's price; a print or book move through the price fills no more than the size that came through, an L2 estimate, not L3 precision";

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
/// Rows of the per-order table.
pub const ROUND_ROWS: usize = 5_000;
/// Exchange ids of the orders that took liquidity start here: apart from those of resting orders.
const TAKER_OID_BASE: u64 = 1 << 40;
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
    /// What the exchange's own Chase order does, as the paper measurement drives it: post-only,
    /// one tick inside the best price (at it when the spread is one tick), moved with a native
    /// modify when that price changes. It is not KERF's algorithm: no builder fee.
    ChaseHl,
}

impl Params {
    /// Who would have placed these orders on the desk, as the fee rule reads it (`hl_core::builder`, THE RULE). A
    /// replay charges what the desk charges for the same order: the Smart Maker a person starts and a plain
    /// post-only order pay KERF nothing, and neither do the Iceberg and the Ladder; a large order KERF works over a
    /// set time is the algorithm it is paid for (Passive TWAP); the exchange's own Chase is not KERF's at all.
    pub fn source(&self) -> hl_core::builder::OrderSource {
        use hl_core::builder::OrderSource;
        match (self.strategy, self.parent.map(|plan| plan.way)) {
            (StrategyKind::ChaseHl, _) | (StrategyKind::Join, None) => OrderSource::Manual,
            (StrategyKind::SmartMaker, None) => OrderSource::FreeAlgorithm,
            (_, Some(ParentWay::Iceberg | ParentWay::Ladder)) => OrderSource::FreeAlgorithm,
            (_, Some(_)) => OrderSource::Algorithm,
        }
    }

    /// Do the resting orders of this run pay KERF's fee beside the exchange's?
    pub fn pays_kerf(&self) -> bool {
        hl_core::builder::exempt_source(self.source()).is_none()
    }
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
    /// Smart Maker: how hard an order pushes for its fill (passive: it never takes)
    pub urgency: Urgency,
    /// Smart Maker: other numbers for the urgency than its own, to try them on a tape
    #[serde(skip_serializing_if = "Option::is_none")]
    pub urgency_plan: Option<UrgencyPlan>,
    /// Smart Maker: the rules of `edge.rs` to try on the tape (each is off unless set)
    pub edge: EdgeConfig,
    /// Smart Maker: show an order in slices of this many USD (an iceberg), not whole
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slice_usd: Option<f64>,
    /// A new order starts every this long, the one before it filled or not (what is left of it
    /// is canceled). 0: the next order starts when the one before it is filled.
    pub round_every_ms: u64,
    /// The quotes of the leading venue reach the order this much later than the tape has them:
    /// what a slower line to that venue would do to the lead rule.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub lead_delay_ms: u64,
    /// The book, the trades, the fills and the final statuses reach the engine this much after
    /// the exchange has them (0: the book and the trades at once, the rest with the answers).
    #[serde(skip_serializing_if = "is_zero")]
    pub feed_ms: u64,
    /// Answers come back this late; `None`: as late as a request goes out.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub answer_ms: Option<u64>,
    /// Size the book does not show in time, ahead of an order (see `Exchange::with_unseen`)
    #[serde(skip_serializing_if = "is_none_of")]
    pub unseen_join: f64,
    #[serde(skip_serializing_if = "is_none_of")]
    pub unseen_inside: f64,
    /// An order fills by no more than what came through it (`Exchange::with_fills_by_size`); off,
    /// a print of any size through its price fills it whole, which flatters a large order
    pub fills_by_size: bool,
    /// Chase HL: it sends nothing for this long after its start, which its cost is counted from
    #[serde(skip_serializing_if = "is_zero")]
    pub start_after_ms: u64,
    /// Chase HL: first it rests this many ticks behind its own best price, where it was put, until
    /// `deep_ms` after the start; then it chases
    #[serde(skip_serializing_if = "is_zero")]
    pub deep_ticks: u64,
    #[serde(skip_serializing_if = "is_zero")]
    pub deep_ms: u64,
    /// Chase HL, a study of a ceiling: it knows the best prices this long before they are there.
    /// The tape's `Reference` events are then the market's own best prices, each put on the tape
    /// this much before its moment.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peek_ms: Option<u64>,
    /// A large order worked over a set time (see `l2parent.rs`); `strategy` then only says whose
    /// fees its resting orders pay: the exchange's alone for `ChaseHl`, KERF's too for the rest,
    /// where the desk takes its fee for that way of working ([`Params::source`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<ParentPlan>,
    /// The parts of others' TWAPs to come, by the moment each is due (`ParentWay::Meet`)
    #[serde(skip)]
    pub strikes: std::sync::Arc<Vec<Strike>>,
    /// Orders start at these moments (time, buy), not at a pace: the moments of real ones.
    /// One that is still working when the next of its side is due is canceled, as with a pace.
    #[serde(skip)]
    pub arrivals: Vec<(u64, bool)>,
    /// The delays as they were measured through a live run, instead of the three above:
    /// (from this moment, out, back, feed), in ms, by time.
    #[serde(skip)]
    pub delays: Vec<[u64; 4]>,
    /// On a tape with order-by-order data: the queue as it was, not a model of it.
    #[serde(skip)]
    pub exact: ExactQueue,
    /// A study of a ceiling: resting orders outbid every ALO priority of the last this many ms
    /// (`Exchange::with_alo_priority`; the exchange's window is 400)
    #[serde(skip_serializing_if = "is_zero")]
    pub alo_priority_ms: u64,
}

fn is_none_of(value: &f64) -> bool {
    *value == 0.0
}

fn is_zero(value: &u64) -> bool {
    *value == 0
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
            urgency: Urgency::Passive,
            urgency_plan: None,
            edge: EdgeConfig::default(),
            slice_usd: None,
            round_every_ms: 0,
            lead_delay_ms: 0,
            feed_ms: 0,
            answer_ms: None,
            unseen_join: 0.0,
            unseen_inside: 0.0,
            fills_by_size: true,
            start_after_ms: 0,
            deep_ticks: 0,
            deep_ms: 0,
            peek_ms: None,
            parent: None,
            strikes: Default::default(),
            arrivals: Vec::new(),
            delays: Vec::new(),
            exact: ExactQueue::Off,
            alo_priority_ms: 0,
        }
    }
}

impl Params {
    /// How late answers and fills come back.
    fn answer(&self) -> u64 {
        self.answer_ms.unwrap_or(self.latency_ms)
    }

    /// (out, back, feed) at a moment.
    fn delays_at(&self, t: u64) -> (u64, u64, u64) {
        let at = self.delays.partition_point(|d| d[0] <= t);
        match self.delays.get(at.saturating_sub(1)) {
            Some([_, out, back, feed]) => (*out, *back, *feed),
            None => (self.latency_ms, self.answer(), self.feed_ms),
        }
    }

    fn late_feed(&self) -> bool {
        self.feed_ms > 0 || !self.delays.is_empty()
    }

    /// The urgency the Smart Maker runs with, in numbers.
    pub fn plan(&self) -> UrgencyPlan {
        self.urgency_plan.unwrap_or_else(|| self.urgency.plan())
    }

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
        if self.feed_ms > 5_000 || self.answer() > 5_000 {
            return Err("the delay of the feed and of the answers is 0 to 5000 ms".into());
        }
        if ![self.unseen_join, self.unseen_inside]
            .iter()
            .all(|x| x.is_finite() && (0.0..=100.0).contains(x))
        {
            return Err("the unseen size is 0 to 100 times the size shown".into());
        }
        if !(self.max_chase_bps.is_finite() && (0.0..=10_000.0).contains(&self.max_chase_bps)) {
            return Err("the chase limit is 0 to 10000 bps".into());
        }
        if !(50..=10_000).contains(&self.min_requote_ms) {
            return Err("the requote interval is 50 to 10000 ms".into());
        }
        if self.round_every_ms != 0 && !(1_000..=3_600_000).contains(&self.round_every_ms) {
            return Err(
                "an order starts every 1 to 3600 s (0: when the one before is filled)".into(),
            );
        }
        if self.start_after_ms > 3_600_000 || self.deep_ms > 3_600_000 || self.deep_ticks > 100 {
            return Err("a chase starts within an hour, at most 100 ticks deep".into());
        }
        if let Some(plan) = self.urgency_plan {
            plan.checked()?;
        }
        if let Some(parent) = self.parent {
            parent.checked()?;
        }
        self.edge.checked()?;
        if self
            .slice_usd
            .is_some_and(|usd| !(usd.is_finite() && usd >= MIN_ORDER_NOTIONAL))
        {
            return Err(format!("a slice is at least ${MIN_ORDER_NOTIONAL:.0}"));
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
    pub edge: EdgeStats,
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
    /// The first forecast the engine made of its resting order, and when (`None`: it makes none).
    fn forecast(&self) -> Option<(u64, Forecast)> {
        None
    }
    /// The leading venue moved this far up and down within the window (bps, 0 or more each).
    fn on_lead_move(&mut self, _up_bps: f64, _down_bps: f64, _now_ms: u64) -> Vec<ExecCmd> {
        Vec::new()
    }
    /// The best prices to come, known beforehand: (moment, bid, ask), see `Params::peek_ms`.
    fn on_ahead(&mut self, _ahead: &VecDeque<(u64, i64, i64)>, _now_ms: u64) -> Vec<ExecCmd> {
        Vec::new()
    }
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
    /// the tape read so far, as the queue model reads it (the desk keeps one per market too)
    pub flow: &'a FlowMeter,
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
            edge: self.0.edge_stats(),
        }
    }
    fn on_lead_move(&mut self, up_bps: f64, down_bps: f64, now_ms: u64) -> Vec<ExecCmd> {
        // a buy is hurt by a fall, a sell by a rise
        let against = if self.0.config().is_buy {
            down_bps
        } else {
            up_bps
        };
        self.0.on_lead_move(against, now_ms)
    }
    fn forecast(&self) -> Option<(u64, Forecast)> {
        self.0.first_forecast()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JoinState {
    Idle,
    Placing(u64),
    Resting,
    Canceling(u64),
    /// a native replace is on its way: the order as it will be is in `next`
    Modifying(u64),
    /// the order is gone or going: nothing new until its final status says what it filled
    Settling,
}

/// The reference: a post-only order at the best bid (ask), canceled and posted again when the best
/// price moves. No throttle, no shield, no offset - what simply joining the queue gets.
/// With `chase` it is the exchange's Chase order instead (see `StrategyKind::ChaseHl`).
struct JoinStrategy {
    coin: String,
    asset: u32,
    is_buy: bool,
    id: u32,
    total: Decimal,
    px_decimals: u32,
    /// the Chase order: (the price grid, the shortest time between two moves)
    chase: Option<(hl_core::px::Grid, u64)>,
    /// nothing is sent before this moment (`Params::start_after_ms`)
    from_ms: u64,
    /// until when the first order rests where it was put, and how many ticks behind the best price
    deep: Option<(u64, i32)>,
    /// the best prices to come (`Params::peek_ms`), and how long an order takes to arrive
    ahead: Vec<(u64, i64, i64)>,
    out_ms: u64,
    /// a level of a ladder: the ticks behind the best price, and the best price it hangs from,
    /// which it follows when that goes further than a tick
    rung: Option<(i32, Option<Decimal>)>,
    /// what a move under way turns the order into: (client id, price, size)
    next: Option<(Cloid, Decimal, Decimal)>,
    moved_ms: u64,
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
            chase: (ctx.params.strategy == StrategyKind::ChaseHl)
                .then(|| (ctx.spec.grid(), ctx.params.min_requote_ms)),
            from_ms: ctx.now_ms + ctx.params.start_after_ms,
            deep: (ctx.params.deep_ticks > 0 && ctx.params.deep_ms > 0).then(|| {
                (
                    ctx.now_ms + ctx.params.deep_ms,
                    ctx.params.deep_ticks as i32,
                )
            }),
            ahead: Vec::new(),
            out_ms: ctx.params.latency_ms,
            rung: None,
            next: None,
            moved_ms: 0,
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

    /// The order is gone; its final status may have come before the answer did.
    fn settle(&mut self) {
        let told = self.order.as_ref().is_none_or(|(_, cloid, _, _)| {
            self.seen.iter().any(|(c, _, last)| c == cloid && *last)
        });
        self.state = if told {
            self.order = None;
            JoinState::Idle
        } else {
            JoinState::Settling
        };
    }

    fn request(&mut self) -> u64 {
        let id = self.next_req;
        self.next_req += 1;
        id
    }

    fn target(&self, raw: &Book, now_ms: u64) -> Option<Decimal> {
        let px = if self.is_buy {
            raw.best_bid()
        } else {
            raw.best_ask()
        }?;
        let best = decimal_of(px, self.px_decimals);
        let Some((grid, _)) = self.chase else {
            return Some(best);
        };
        if let Some((_, ticks)) = self.deep.filter(|(until, _)| now_ms < *until) {
            let behind = if self.is_buy { -ticks } else { ticks };
            return Some(hl_core::px::step_px(best, behind, grid));
        }
        if let Some((ticks, hung)) = self.rung {
            let near = hung.filter(|hung| {
                best <= hl_core::px::step_px(*hung, 1, grid)
                    && best >= hl_core::px::step_px(*hung, -1, grid)
            });
            let behind = if self.is_buy { -ticks } else { ticks };
            return Some(hl_core::px::step_px(near.unwrap_or(best), behind, grid));
        }
        // one tick inside, when that does not reach the other side
        let other = decimal_of(
            if self.is_buy {
                raw.best_ask()
            } else {
                raw.best_bid()
            }?,
            self.px_decimals,
        );
        let inside = hl_core::px::step_px(best, if self.is_buy { 1 } else { -1 }, grid);
        let clear = if self.is_buy {
            inside < other
        } else {
            inside > other
        };
        Some(if clear { inside } else { best })
    }

    /// The price for the last of the best prices to come, moved back when it would cross the
    /// market the order arrives at.
    fn target_ahead(&self, now_ms: u64) -> Option<Decimal> {
        let (_, bid, ask) = *self.ahead.last()?;
        let to_come = Book {
            bids: vec![(bid, 1)],
            asks: vec![(ask, 1)],
        };
        let target = self.target(&to_come, now_ms)?;
        let there = self
            .ahead
            .iter()
            .rfind(|(t, _, _)| *t <= now_ms + self.out_ms)
            .or(self.ahead.first())?;
        let (grid, _) = self.chase?;
        Some(if self.is_buy {
            let other = decimal_of(there.2, self.px_decimals);
            target.min(hl_core::px::step_px(other, -1, grid))
        } else {
            let other = decimal_of(there.1, self.px_decimals);
            target.max(hl_core::px::step_px(other, 1, grid))
        })
    }

    fn drive(&mut self, raw: &Book, now_ms: u64) -> Vec<ExecCmd> {
        if self.paused || self.failed.is_some() || self.filled() >= self.total {
            if self.paused && matches!(self.state, JoinState::Resting) {
                return self.cancel_now();
            }
            return Vec::new();
        }
        if now_ms < self.from_ms {
            return Vec::new();
        }
        let target = self.target_ahead(now_ms);
        let Some(target) = target.or_else(|| self.target(raw, now_ms)) else {
            return Vec::new();
        };
        if let Some((ticks, hung)) = self.rung.as_mut() {
            // what the target was counted from
            let (grid, _) = self.chase.expect("a level of a ladder is a chase");
            *hung = Some(hl_core::px::step_px(
                target,
                if self.is_buy { *ticks } else { -*ticks },
                grid,
            ));
        }
        let held = self.deep.is_some_and(|(until, _)| now_ms < until);
        match self.state {
            JoinState::Idle => {
                let left = self.total - self.filled();
                let req_id = self.request();
                self.seq += 1;
                let cloid = make_cloid(self.id, 0, self.seq);
                self.order = Some((None, cloid, target, left));
                self.state = JoinState::Placing(req_id);
                self.moved_ms = now_ms;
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
                match self.chase {
                    _ if !moved || held => Vec::new(),
                    None => self.cancel_now(),
                    Some((_, every)) if now_ms < self.moved_ms + every => Vec::new(),
                    Some(_) => self.modify_to(target, now_ms),
                }
            }
            _ => Vec::new(),
        }
    }

    /// The exchange's own replace: the new order has what is left, at the new price.
    fn modify_to(&mut self, px: Decimal, now_ms: u64) -> Vec<ExecCmd> {
        let Some((Some(oid), _, _, _)) = self.order else {
            return Vec::new();
        };
        let sz = self.total - self.filled();
        if px_f(sz * px) < MIN_ORDER_NOTIONAL {
            // the exchange moves no order of so little: it stays where it is
            return Vec::new();
        }
        let req_id = self.request();
        self.seq += 1;
        let cloid = make_cloid(self.id, 0, self.seq);
        self.next = Some((cloid, px, sz));
        self.state = JoinState::Modifying(req_id);
        self.moved_ms = now_ms;
        self.cancels += 1;
        vec![ExecCmd::Modify {
            req_id,
            coin: self.coin.clone(),
            asset: self.asset,
            oid,
            is_buy: self.is_buy,
            px,
            sz,
            reduce_only: false,
            tif: Tif::Alo,
            cloid,
        }]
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
    fn on_book(&mut self, raw: &Book, _view: &L2Book, now_ms: u64) -> Vec<ExecCmd> {
        self.drive(raw, now_ms)
    }
    fn on_ahead(&mut self, ahead: &VecDeque<(u64, i64, i64)>, now_ms: u64) -> Vec<ExecCmd> {
        self.ahead = ahead.iter().copied().collect();
        self.drive(&Book::default(), now_ms)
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
            (JoinState::Modifying(req), ExecResult::Resting { oid }) if req == req_id => {
                if let Some((cloid, px, sz)) = self.next.take() {
                    self.order = Some((Some(oid), cloid, px, sz));
                }
                self.state = JoinState::Resting;
            }
            (JoinState::Modifying(req), ExecResult::Rejected { .. }) if req == req_id => {
                // it would have crossed, and the exchange canceled the order first; or it was
                // filled before the move arrived: its final status is on its way
                self.next = None;
                self.settle();
            }
            (JoinState::Canceling(req), ExecResult::Canceled) if req == req_id => {
                self.settle();
            }
            // the order was filled before the cancel arrived: its fills are on their way
            (JoinState::Canceling(req), ExecResult::Rejected { .. }) if req == req_id => {
                self.settle();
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
            edge: EdgeStats::default(),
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
    /// a book of the tape reaches the engines (`Params::feed_ms`)
    Book {
        raw: Book,
        view: L2Book,
    },
    /// a trade of the tape reaches the engines
    Print {
        trade: Trade,
        px: f64,
        sz: f64,
        buy: bool,
    },
}

struct SideState {
    is_buy: bool,
    driver: Option<Box<dyn Strategy>>,
    /// which round the driver is of: what is still on its way from an earlier one is dropped
    epoch: u32,
    engine_id: u32,
    /// what the round has done so far
    track: Option<RoundTrack>,
    /// with a fixed pace: when the next round starts
    next_start_ms: u64,
    /// `Params::arrivals` of this side, the next one last
    due: Vec<u64>,
}

/// One round as the run follows it.
#[derive(Debug, Clone)]
struct RoundTrack {
    started_ms: u64,
    arrival_mid: f64,
    total_sz: f64,
    filled_sz: f64,
    maker_usd: f64,
    taker_usd: f64,
    fees_usd: f64,
    /// what the fills paid over the mid at the start (received under it, for a sell)
    slip_usd: f64,
    /// when the fill that completed it happened at the exchange
    done_ms: Option<u64>,
    /// its fills, as places in the run's list of fills
    marks: Vec<usize>,
}

/// One order of the run (a round), for the per-order table.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RoundRow {
    pub t_ms: u64,
    pub side: &'static str,
    /// the share of its size that was filled, 0 to 1
    pub filled: f64,
    pub maker_usd: f64,
    pub taker_usd: f64,
    /// from its start to the fill that completed it
    pub fill_ms: Option<u64>,
    /// what was paid over the mid at its start, fees included, in bps of what was filled
    pub shortfall_bps: Option<f64>,
    /// the fees of its fills
    pub fees_usd: f64,
    /// the same after 5 s
    pub m5_usd: Option<f64>,
    /// the 30 s markout of its fills (a gain is positive); `None` while the tape ends before one
    /// of them is 30 s old, or nothing was filled
    pub m30_usd: Option<f64>,
    /// the engine's first forecast of its resting order: when (from the start), and what it said
    pub forecast_ms: Option<u64>,
    pub forecast: Option<Forecast>,
    /// its fills: (time, price, size, taker); for a program that reads the report, not in its JSON
    #[serde(skip)]
    pub fills: Vec<(u64, f64, f64, bool)>,
}

pub use crate::queue_fit::{Calibration, CalibrationBucket};

/// How the orders of the run were executed: maker against taker, what it cost, and how the queue
/// model's forecasts held.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Execution {
    pub urgency: &'static str,
    /// orders that ended (filled, failed, or out of time)
    pub rounds: u32,
    pub rounds_filled: u32,
    /// with a fixed pace: orders still working when the next one was due
    pub rounds_timed_out: u32,
    pub maker_usd: f64,
    pub taker_usd: f64,
    pub maker_share: Option<f64>,
    pub taker_fills: u32,
    /// all fees over the volume
    pub fees_bps: Option<f64>,
    /// the fees less the 30 s markout: what a filled dollar cost once the price had settled
    pub cost_after_markout_30s_bps: Option<f64>,
    /// the price paid over the mid at each order's start, fees included, over the volume
    pub shortfall_bps: Option<f64>,
    pub median_fill_ms: Option<u64>,
    pub markout_30s_maker_bps: Option<f64>,
    pub markout_30s_taker_bps: Option<f64>,
    pub calibration: Vec<Calibration>,
    pub rounds_table: Vec<RoundRow>,
    pub rounds_total: u32,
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
    /// how often each rule of `edge.rs` acted
    pub edge: EdgeStats,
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
    /// the exchange's fee on the fills that took liquidity (they carry no KERF fee)
    pub taker_usd: f64,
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
    /// 1.3.0: what the fills cost against taking the same size at the touch of the same moment,
    /// fees included, in bps of that taker notional (minus: cheaper than taking)
    pub cost_vs_taker_bps: Option<f64>,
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
    pub taker_fills: u32,
    pub avg_wait_ms: Option<f64>,
    pub median_wait_ms: Option<u64>,
    /// 1.3.0: the 90th percentile of the waits (nearest rank)
    pub p90_wait_ms: Option<u64>,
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
    pub execution: Execution,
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
    /// the last book the engines have, when the feed is late
    seen: Option<(Book, L2Book)>,
    feed_last: u64,
    sides: Vec<SideState>,
    // the market as it was
    mids: Vec<(u64, f64)>,
    last_mid: Option<f64>,
    // the account
    cash: f64,
    pos: f64,
    fees_maker: f64,
    fees_builder: f64,
    fees_taker: f64,
    /// against taking at the touch: (cost over the taker, the taker notional)
    vs_taker: (f64, f64),
    /// the tape as the queue model reads it: handed to each round's engine at its start
    flow: FlowMeter,
    /// the leading venue's quotes of the tape
    lead: RefTrack,
    /// quotes of the leading venue on their way (`Params::lead_delay_ms`): when each arrives, and its mid
    lead_late: VecDeque<(u64, f64)>,
    /// the best prices known beforehand (`Params::peek_ms`), from the one that holds now
    ahead: VecDeque<(u64, i64, i64)>,
    taker_oid: u64,
    round_rows: Vec<RoundRow>,
    /// the fills of each row of `round_rows`
    round_marks: Vec<Vec<usize>>,
    rounds_total: u32,
    rounds_timed_out: u32,
    volume: f64,
    buys: u32,
    sells: u32,
    peak: f64,
    max_dd: f64,
    curve: Vec<(u64, f64)>,
    rows: Vec<FillRow>,
    /// every fill: `(time, buy, price, size, taker)`, for the markouts
    marks: Vec<(u64, bool, f64, f64, bool)>,
    fills_total: u32,
    waits: Vec<u64>,
    kinds: [u32; 4],
    filled_orders: BTreeSet<u64>,
    stats: OrderStats,
    tape: TapeStats,
    notes: Vec<String>,
    first_ms: u64,
    last_ms: u64,
}

/// The Smart Maker's settings for a round, from the parameters.
fn smart_config(ctx: &RoundCtx<'_>) -> ChaseConfig {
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
    cfg.urgency = ctx.params.plan();
    cfg.edge = ctx.params.edge;
    if let Some(usd) = ctx
        .params
        .slice_usd
        .filter(|usd| *usd < ctx.params.size_usd)
    {
        let share = hl_core::px::from_f64(usd / ctx.params.size_usd);
        cfg.slice_sz = Some(hl_core::px::round_sz(
            ctx.total_sz * share,
            ctx.spec.sz_decimals,
        ));
    }
    cfg
}

/// Runs `params` over `tape`; the Smart Maker or the join reference as the parameters say.
pub fn run(
    market: &Market,
    params: &Params,
    tape: &mut dyn Tape,
    control: &mut dyn Control,
) -> Result<Report, RunError> {
    let mut factory = |ctx: &RoundCtx<'_>| -> Box<dyn Strategy> {
        if let Some(plan) = ctx.params.parent {
            return Box::new(parent::Parent::new(ctx, plan));
        }
        match ctx.params.strategy {
            StrategyKind::SmartMaker => {
                let cfg = smart_config(ctx);
                Box::new(ChaseStrategy(
                    MakerChase::new(ctx.id, cfg, ctx.spec.clone(), ctx.now_ms)
                        .with_flow(ctx.flow.clone()),
                ))
            }
            StrategyKind::Join | StrategyKind::ChaseHl => Box::new(JoinStrategy::new(ctx)),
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
        track: None,
        next_start_ms: 0,
        due: {
            let mut due: Vec<u64> = params
                .arrivals
                .iter()
                .filter(|(_, buy)| *buy == is_buy)
                .map(|(t, _)| *t)
                .collect();
            due.sort_unstable_by(|a, b| b.cmp(a));
            due
        },
    })
    .collect();
    let mut run = Run {
        market,
        params: &params,
        spec: market.spec(),
        stamp: market.stamp(&params),
        px_scale: 10f64.powi(market.px_decimals as i32),
        sz_scale: 10f64.powi(market.sz_decimals as i32),
        ex: Exchange::new(params.cancel_model, market.levels)
            .with_unseen(params.unseen_join, params.unseen_inside)
            .with_fills_by_size(params.fills_by_size)
            .with_exact(params.exact)
            .with_alo_priority(params.alo_priority_ms),
        queue: BTreeMap::new(),
        seq: 0,
        tid: 0,
        now: 0,
        next_tick: 0,
        started: false,
        seen: None,
        feed_last: 0,
        sides,
        mids: Vec::new(),
        last_mid: None,
        cash: 0.0,
        pos: 0.0,
        fees_maker: 0.0,
        fees_builder: 0.0,
        fees_taker: 0.0,
        vs_taker: (0.0, 0.0),
        flow: FlowMeter::new(),
        lead: RefTrack::default(),
        lead_late: VecDeque::new(),
        ahead: VecDeque::new(),
        taker_oid: TAKER_OID_BASE,
        round_rows: Vec::new(),
        round_marks: Vec::new(),
        rounds_total: 0,
        rounds_timed_out: 0,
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
        kinds: [0; 4],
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
            // the quotes of the leading venue that were on their way arrive first, each at its time
            while let Some((due, mid)) =
                self.lead_late.front().copied().filter(|(due, _)| *due <= t)
            {
                self.lead_late.pop_front();
                let due = due.max(self.now);
                self.advance_to(due)?;
                self.now = due;
                self.on_lead_quote(mid);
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
                Event::Rest {
                    oid, buy, px, sz, ..
                } => {
                    if self.params.exact != ExactQueue::Off {
                        let fills = self.ex.on_rest(oid, buy, px, sz, t);
                        self.fills_booked(fills);
                    }
                }
                Event::Reference { bid, ask, .. } => {
                    self.tape.reference += 1;
                    self.on_reference(bid, ask);
                }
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
        let (out, back, feed) = self.params.delays_at(self.now);
        let end = self.now + out + back.max(feed) + 2_000;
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
        let (due, epoch) = (
            self.now + self.params.delays_at(self.now).0,
            self.sides[side].epoch,
        );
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
                let (result, finals, taken) = self.arrive(&cmd);
                let due = now + self.params.delays_at(self.now).1;
                self.push(
                    due,
                    Sched::Result {
                        side,
                        epoch,
                        req_id: cmd.req_id(),
                        result,
                    },
                );
                self.fills_booked(taken);
                let told = self.push_due();
                for (cloid, filled) in finals {
                    self.push(
                        told,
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
            Sched::Book { raw, view } => {
                self.told_book(&raw, &view);
                self.seen = Some((raw, view));
            }
            Sched::Print { trade, px, sz, buy } => self.told_trade(&trade, px, sz, buy),
        }
    }

    fn px_dec(&self, units: i64) -> Decimal {
        decimal_of(units, self.market.px_decimals)
    }

    fn sz_dec(&self, units: i64) -> Decimal {
        decimal_of(units, self.market.sz_decimals)
    }

    /// One command reaches the exchange: its answer, and the final statuses of orders it ended.
    fn arrive(&mut self, cmd: &ExecCmd) -> (ExecResult, Vec<(Cloid, Decimal)>, Vec<SimFill>) {
        self.stats.requests += 1;
        let now = self.now;
        let mut finals = Vec::new();
        let mut taken = Vec::new();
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
                if *tif == Tif::Ioc {
                    match self.units(*px, *sz, *reduce_only) {
                        Err(refusal) => {
                            self.stats.other_rejects += 1;
                            refusal
                        }
                        Ok((px_u, sz_u)) => {
                            let (result, fills) = self.take(*is_buy, px_u, sz_u, *cloid);
                            if let Some(last) = fills.last() {
                                finals.push((*cloid, self.sz_dec(last.filled_total)));
                            }
                            taken = fills;
                            result
                        }
                    }
                } else if *tif != Tif::Alo {
                    self.stats.other_rejects += 1;
                    ExecResult::rejected("only post-only and IOC orders are replayed")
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
                    Err(ModifyError::Refused { why, gone }) => {
                        if let Some(old) = gone {
                            finals.push((old.cloid, self.sz_dec(old.sz - old.left)));
                        }
                        self.refusal(why)
                    }
                },
            },
            ExecCmd::Cancel { oid, .. } => self.cancel(Some(*oid), None, &mut finals),
            ExecCmd::CancelByCloid { cloid, .. } => self.cancel(None, Some(*cloid), &mut finals),
            _ => {
                self.stats.other_rejects += 1;
                ExecResult::rejected("this kind of request is not replayed")
            }
        };
        (result, finals, taken)
    }

    /// An IOC reaches the exchange: it takes what the recorded book shows up to its limit, level
    /// by level, and what is left of it is gone. The tape is not changed by it: an order of the
    /// replay's size is small against the levels it takes from.
    fn take(
        &mut self,
        is_buy: bool,
        limit: i64,
        sz: i64,
        cloid: Cloid,
    ) -> (ExecResult, Vec<SimFill>) {
        let now = self.now;
        let levels: Vec<(i64, i64)> = self
            .ex
            .book()
            .map(|book| book.side(!is_buy).to_vec())
            .unwrap_or_default();
        self.taker_oid += 1;
        let oid = self.taker_oid;
        let mut fills: Vec<SimFill> = Vec::new();
        let mut left = sz;
        for (px, shown) in levels {
            let within = if is_buy { px <= limit } else { px >= limit };
            if !within || left <= 0 {
                break;
            }
            let part = left.min(shown);
            if part <= 0 {
                continue;
            }
            left -= part;
            fills.push(SimFill {
                oid,
                cloid,
                is_buy,
                px,
                sz: part,
                t_ms: now,
                kind: FillKind::Taker,
                arrived_ms: now,
                ahead_at_arrival: 0,
                filled_total: sz - left,
                done: false,
            });
        }
        if fills.is_empty() {
            self.stats.other_rejects += 1;
            return (
                ExecResult::rejected(
                    "Order could not immediately match against any resting orders.",
                ),
                fills,
            );
        }
        let filled = sz - left;
        let paid: Decimal = fills
            .iter()
            .map(|f| self.px_dec(f.px) * self.sz_dec(f.sz))
            .sum();
        let total_sz = self.sz_dec(filled);
        let avg_px = if total_sz.is_zero() {
            self.px_dec(limit)
        } else {
            paid / total_sz
        };
        (
            ExecResult::Filled {
                oid,
                total_sz,
                avg_px,
            },
            fills,
        )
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
        if self.params.late_feed() {
            for side in 0..self.sides.len() {
                let before = self.sides[side].epoch;
                self.arm(side, &raw, factory);
                if before != self.sides[side].epoch && !self.ahead.is_empty() {
                    self.told_ahead(side);
                }
                // a new order starts from the book its engine has, not from the one of this moment
                if let Some((raw, view)) = self
                    .seen
                    .clone()
                    .filter(|_| before != self.sides[side].epoch)
                {
                    if let Some(cmds) = self.with_driver(side, |d| d.on_book(&raw, &view, t)) {
                        self.send(side, cmds);
                    }
                }
            }
            let due = self.feed_due();
            self.push(due, Sched::Book { raw, view });
            return;
        }
        self.told_flow(&raw);
        for side in 0..self.sides.len() {
            self.arm(side, &raw, factory);
            let now = self.now;
            if let Some(cmds) = self.with_driver(side, |d| d.on_book(&raw, &view, now)) {
                self.send(side, cmds);
            }
        }
    }

    /// When what the exchange shows now reaches the engines: never before what it showed earlier.
    fn feed_due(&mut self) -> u64 {
        let due = self.now + self.params.delays_at(self.now).2;
        self.feed_last = self.feed_last.max(due);
        self.feed_last
    }

    /// When a fill or a final status reaches the engines: with the feed when that is late.
    fn push_due(&mut self) -> u64 {
        if self.params.late_feed() {
            self.feed_due()
        } else {
            self.now + self.params.delays_at(self.now).1
        }
    }

    fn told_flow(&mut self, raw: &Book) {
        let top = |side: &[(i64, i64)]| {
            side.first()
                .map(|(px, sz)| (*px as f64 / self.px_scale, *sz as f64 / self.sz_scale))
        };
        let (bid, ask) = (top(&raw.bids), top(&raw.asks));
        self.flow.on_book(self.now, bid, ask);
    }

    /// A late book reaches the engines.
    fn told_book(&mut self, raw: &Book, view: &L2Book) {
        self.told_flow(raw);
        for side in 0..self.sides.len() {
            let now = self.now;
            if let Some(cmds) = self.with_driver(side, |d| d.on_book(raw, view, now)) {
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
        let given = !self.params.arrivals.is_empty();
        let every = self.params.round_every_ms;
        let due = if given {
            self.sides[side].due.last().is_some_and(|t| *t <= self.now)
        } else {
            self.now >= self.sides[side].next_start_ms
        };
        match state {
            // a fixed pace: the next order is due, this one filled or not
            Some(RoundState::Working) if (given || every > 0) && due => {
                self.rounds_timed_out += 1;
                self.close_round(side);
            }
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
        if (given || every > 0) && !due {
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
        // the orders whose moment passed while there was no book are one order
        while self.sides[side].due.last().is_some_and(|t| *t <= self.now) {
            self.sides[side].due.pop();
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
            flow: &self.flow,
        };
        self.sides[side].driver = Some(factory(&ctx));
        self.sides[side].track = Some(RoundTrack {
            started_ms: self.now,
            arrival_mid: mid,
            total_sz: px_f(total),
            filled_sz: 0.0,
            maker_usd: 0.0,
            taker_usd: 0.0,
            fees_usd: 0.0,
            slip_usd: 0.0,
            done_ms: None,
            marks: Vec::new(),
        });
        // the first order of a side waits for the meter to have read some tape
        let first = self.first_ms + crate::queue_model::FLOW_WARMUP_MS;
        if let Some(slots) = self.now.max(first).saturating_sub(first).checked_div(every) {
            self.sides[side].next_start_ms = first + (slots + 1) * every;
        }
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
        self.stats.edge.add(counts.edge);
    }

    /// The round is over: what its engine counted is kept, and what it left on the exchange goes.
    fn close_round(&mut self, side: usize) {
        if let Some(driver) = self.sides[side].driver.take() {
            self.add_counts(driver.counts());
            let forecast = driver.forecast();
            self.round_closed(side, forecast);
        }
        let id = self.sides[side].engine_id;
        let orphans: Vec<u64> = self
            .ex
            .orders()
            .filter(|o| {
                parse_cloid(&o.cloid).is_some_and(|(engine, _, _)| parent::owner(engine) == id)
            })
            .map(|o| o.oid)
            .collect();
        for oid in orphans {
            self.ex.cancel(oid);
        }
    }

    /// The round's row of the per-order table.
    fn round_closed(&mut self, side: usize, forecast: Option<(u64, Forecast)>) {
        let Some(track) = self.sides[side].track.take() else {
            return;
        };
        self.rounds_total += 1;
        if self.round_rows.len() >= ROUND_ROWS {
            return;
        }
        let usd = track.maker_usd + track.taker_usd;
        self.round_marks.push(track.marks.clone());
        self.round_rows.push(RoundRow {
            t_ms: track.started_ms,
            side: if self.sides[side].is_buy {
                "buy"
            } else {
                "sell"
            },
            filled: if track.total_sz > 0.0 {
                (track.filled_sz / track.total_sz).min(1.0)
            } else {
                0.0
            },
            maker_usd: track.maker_usd,
            taker_usd: track.taker_usd,
            fill_ms: track.done_ms.map(|t| t.saturating_sub(track.started_ms)),
            shortfall_bps: (usd > 0.0).then(|| (track.slip_usd + track.fees_usd) / usd * 10_000.0),
            fees_usd: track.fees_usd,
            m5_usd: None,
            m30_usd: None,
            forecast_ms: forecast.map(|(t, _)| t.saturating_sub(track.started_ms)),
            forecast: forecast.map(|(_, f)| f),
            fills: Vec::new(),
        });
    }

    /// A quote of the leading venue: the engines are told how far it moved within their window.
    fn on_reference(&mut self, bid: i64, ask: i64) {
        let mid = (bid as f64 + ask as f64) / 2.0 / self.px_scale;
        if !(bid > 0 && ask > 0) {
            return;
        }
        if let Some(peek) = self.params.peek_ms {
            let now = self.now;
            self.ahead.push_back((now + peek, bid, ask));
            while self.ahead.get(1).is_some_and(|next| next.0 <= now) {
                self.ahead.pop_front();
            }
            for side in 0..self.sides.len() {
                self.told_ahead(side);
            }
            return;
        }
        if self.params.lead_delay_ms > 0 {
            self.lead_late
                .push_back((self.now + self.params.lead_delay_ms, mid));
        } else {
            self.on_lead_quote(mid);
        }
    }

    fn told_ahead(&mut self, side: usize) {
        let ahead = std::mem::take(&mut self.ahead);
        let now = self.now;
        let cmds = self.with_driver(side, |d| d.on_ahead(&ahead, now));
        self.ahead = ahead;
        if let Some(cmds) = cmds {
            self.send(side, cmds);
        }
    }

    /// A quote of the leading venue reached the desk.
    fn on_lead_quote(&mut self, mid: f64) {
        let t = self.now;
        self.lead.push(t, mid);
        if !self.params.edge.lead_on() {
            return;
        }
        let Some(reading) = self.lead.reading(t, self.params.edge.lead_window_ms) else {
            return;
        };
        for side in 0..self.sides.len() {
            let moved = self.with_driver(side, |d| {
                d.on_lead_move(reading.up_bps, reading.down_bps, t)
            });
            if let Some(cmds) = moved {
                self.send(side, cmds);
            }
        }
    }

    fn on_trade(&mut self, px: i64, sz: i64, buy: bool, tid: u64) {
        let t = self.now;
        let fills = self.ex.on_print(px, sz, buy, tid, t);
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
        let (px, sz) = (px as f64 / self.px_scale, sz as f64 / self.sz_scale);
        if self.params.late_feed() {
            let due = self.feed_due();
            self.push(due, Sched::Print { trade, px, sz, buy });
        } else {
            self.told_trade(&trade, px, sz, buy);
        }
    }

    /// A trade reaches the meter and the engines.
    fn told_trade(&mut self, trade: &Trade, px: f64, sz: f64, buy: bool) {
        let t = self.now;
        self.flow.on_trade(t, px, sz, buy);
        for side in 0..self.sides.len() {
            self.with_driver(side, |d| d.on_trade(trade, t));
        }
    }

    /// The connection went down: the engines pull their orders, as the desk's stale-data guard
    /// makes them; it came back: they go on.
    fn on_gap(&mut self, up: bool) {
        if !up {
            self.ex.forget_book();
            self.flow.on_gap();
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
            let taker = fill.kind == FillKind::Taker;
            // an order that takes pays the taker rate and carries no KERF fee
            let (maker, builder) = if taker {
                (usd * self.market.taker_fee, 0.0)
            } else if !self.params.pays_kerf() {
                // what the desk takes nothing for (`Params::source`): the exchange's maker fee alone
                (usd * self.market.maker_fee, 0.0)
            } else {
                (
                    usd * self.market.maker_fee,
                    usd * self.stamp.rate_on(self.market.spot, fill.is_buy),
                )
            };
            if taker {
                self.fees_taker += maker;
            } else {
                self.fees_maker += maker;
            }
            // the same size taken at the touch of this moment, at the taker rate
            let touch = self.ex.book().and_then(|book| {
                if fill.is_buy {
                    book.best_ask()
                } else {
                    book.best_bid()
                }
            });
            if let Some(touch) = touch {
                let touch = touch as f64 / self.px_scale;
                let better = if fill.is_buy { px - touch } else { touch - px };
                let bench = touch * sz;
                self.vs_taker.0 += better * sz + maker + builder - bench * self.market.taker_fee;
                self.vs_taker.1 += bench;
            }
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
            let mark = self.marks.len();
            self.marks.push((fill.t_ms, fill.is_buy, px, sz, taker));
            let wait = fill.t_ms.saturating_sub(fill.arrived_ms);
            if !taker {
                self.waits.push(wait);
            }
            self.kinds[match fill.kind {
                FillKind::Queue => 0,
                FillKind::Through => 1,
                FillKind::BookThrough => 2,
                FillKind::Taker => 3,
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
            let lot = 0.5 / self.sz_scale;
            let of_round = parse_cloid(&fill.cloid)
                .is_some_and(|(engine, _, _)| parent::owner(engine) == self.sides[side].engine_id);
            if let Some(track) = self.sides[side].track.as_mut().filter(|_| of_round) {
                track.filled_sz += sz;
                if taker {
                    track.taker_usd += usd;
                } else {
                    track.maker_usd += usd;
                }
                track.fees_usd += maker + builder;
                track.marks.push(mark);
                let way = if fill.is_buy { 1.0 } else { -1.0 };
                track.slip_usd += way * (px - track.arrival_mid) * sz;
                if track.done_ms.is_none() && track.filled_sz + lot >= track.total_sz {
                    track.done_ms = Some(fill.t_ms);
                }
            }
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
                crossed: taker,
                time_ms: fill.t_ms,
            };
            let due = self.push_due();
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
        let mut execution_rows = self.round_rows.clone();
        let mut mark_m30: Vec<Option<f64>> = vec![None; self.marks.len()];
        let mut mark_m5 = mark_m30.clone();
        let mid_end = self.last_mid.unwrap_or(0.0);
        let equity = self.cash + self.pos * mid_end;
        if self.last_mid.is_some() && self.curve.last().is_none_or(|(t, _)| *t != self.last_ms) {
            self.curve.push((self.last_ms, equity));
        }
        // the markouts of every fill, from the mids of the tape (the table lists the first ones)
        let mut m5 = (0u32, 0.0f64, 0.0f64, 0.0f64);
        let mut m30 = (0u32, 0.0f64, 0.0f64, 0.0f64);
        // the 30 s markout of the maker fills and of the taker fills apart: (bps x usd, usd)
        let mut m30_by = [(0.0f64, 0.0f64); 2];
        for (row, (t, is_buy, px, sz, taker)) in self.marks.clone().into_iter().enumerate() {
            for (horizon, acc) in [(5_000u64, &mut m5), (30_000, &mut m30)] {
                let result = self
                    .mid_at(t + horizon)
                    .and_then(|mid| markout_bps(is_buy, px, mid));
                if let Some(bps) = result {
                    let usd = bps / 10_000.0 * px * sz;
                    if horizon == 5_000 {
                        mark_m5[row] = Some(usd);
                    }
                    if horizon == 30_000 {
                        mark_m30[row] = Some(usd);
                        let by = &mut m30_by[usize::from(taker)];
                        by.0 += bps * px * sz;
                        by.1 += px * sz;
                    }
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
        for (row, marks) in execution_rows.iter_mut().zip(&self.round_marks) {
            let total = |of: &[Option<f64>]| {
                (!marks.is_empty())
                    .then(|| marks.iter().map(|mark| of[*mark]).sum::<Option<f64>>())
                    .flatten()
            };
            row.fills = marks
                .iter()
                .map(|mark| self.marks[*mark])
                .map(|(t, _, px, sz, taker)| (t, px, sz, taker))
                .collect();
            row.m5_usd = total(&mark_m5);
            row.m30_usd = total(&mark_m30);
        }
        let horizon = |m: (u32, f64, f64, f64)| Horizon {
            measured: m.0,
            bps: (m.2 > 0.0).then(|| m.1 / m.2),
            usd: m.3,
        };
        let fees_total = self.fees_maker + self.fees_builder + self.fees_taker;
        let volume = self.volume;
        let net = equity;
        let mut waits = self.waits.clone();
        waits.sort_unstable();
        let queue = QueueStats {
            queue_fills: self.kinds[0],
            through_fills: self.kinds[1],
            book_through_fills: self.kinds[2],
            taker_fills: self.kinds[3],
            avg_wait_ms: (!waits.is_empty())
                .then(|| waits.iter().sum::<u64>() as f64 / waits.len() as f64),
            median_wait_ms: waits.get(waits.len() / 2).copied(),
            p90_wait_ms: (!waits.is_empty())
                .then(|| waits[((waits.len() * 9).div_ceil(10)).clamp(1, waits.len()) - 1]),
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
        let m30_all = horizon(m30).bps;
        let execution = self.execution(execution_rows, m30_all, m30_by, fees_total);
        let builder_bps = if !self.params.pays_kerf() {
            0.0
        } else {
            self.stamp
                .rate_on(self.market.spot, self.params.side == SideKind::Sell)
                * 10_000.0
        };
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
                taker_usd: self.fees_taker,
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
                cost_vs_taker_bps: (self.vs_taker.1 > 0.0)
                    .then(|| self.vs_taker.0 / self.vs_taker.1 * 10_000.0),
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
            execution,
        }
    }

    /// Maker against taker, the cost of a filled dollar, and the forecasts against the facts.
    fn execution(
        &self,
        rows: Vec<RoundRow>,
        m30_bps: Option<f64>,
        m30_by: [(f64, f64); 2],
        fees_total: f64,
    ) -> Execution {
        let maker_usd: f64 = rows.iter().map(|r| r.maker_usd).sum();
        let taker_usd: f64 = rows.iter().map(|r| r.taker_usd).sum();
        let usd = maker_usd + taker_usd;
        let fees_bps = (self.volume > 0.0).then(|| fees_total / self.volume * 10_000.0);
        let shortfall = rows
            .iter()
            .filter_map(|r| r.shortfall_bps.map(|bps| bps * (r.maker_usd + r.taker_usd)))
            .sum::<f64>();
        let mut fill_times: Vec<u64> = rows.iter().filter_map(|r| r.fill_ms).collect();
        fill_times.sort_unstable();
        let calibration = HORIZONS_S
            .iter()
            .map(|horizon_s| {
                crate::queue_fit::calibration(
                    *horizon_s,
                    rows.iter().filter_map(|row| {
                        let (at, forecast) = (row.forecast_ms?, row.forecast.as_ref()?);
                        let chance = forecast.chance(*horizon_s)?;
                        // filled in full, as a maker, within the horizon of the forecast
                        let hit = row.taker_usd == 0.0
                            && row.fill_ms.is_some_and(|done| {
                                done.saturating_sub(at) <= u64::from(*horizon_s) * 1_000
                            });
                        Some((chance, hit))
                    }),
                )
            })
            .collect();
        let by = |m: (f64, f64)| (m.1 > 0.0).then(|| m.0 / m.1);
        Execution {
            urgency: match self.params.strategy {
                StrategyKind::SmartMaker => self.params.plan().urgency.name(),
                StrategyKind::Join | StrategyKind::ChaseHl => Urgency::Passive.name(),
            },
            rounds: rows.len() as u32,
            rounds_filled: rows.iter().filter(|r| r.fill_ms.is_some()).count() as u32,
            rounds_timed_out: self.rounds_timed_out,
            maker_usd,
            taker_usd,
            maker_share: (usd > 0.0).then(|| maker_usd / usd),
            taker_fills: self.kinds[3],
            fees_bps,
            cost_after_markout_30s_bps: fees_bps.zip(m30_bps).map(|(fees, m)| fees - m),
            shortfall_bps: (usd > 0.0).then(|| shortfall / usd),
            median_fill_ms: fill_times.get(fill_times.len() / 2).copied(),
            markout_30s_maker_bps: by(m30_by[0]),
            markout_30s_taker_bps: by(m30_by[1]),
            calibration,
            rounds_table: rows,
            rounds_total: self.rounds_total,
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

#[path = "l2parent.rs"]
mod parent;
pub use parent::{ParentPlan, ParentWay, Strike};

#[cfg(test)]
#[path = "l2lab_tests.rs"]
mod tests;
