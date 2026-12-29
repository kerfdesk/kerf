// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Scaled ladder: a grid of post-only limit orders between two distances from the market, for
//! catching wicks and weekend squeezes on HIP-3 or building a position without showing it at
//! the touch.
//!
//! The whole grid goes out as one `order` action (one signature, builder code on every order)
//! and is pulled with one `cancel`. Level sizes follow a profile: flat, exponential (bigger the
//! deeper it sits) or front-loaded. With auto take-profit, each fill gets a reduce-only limit at
//! a fixed distance from its own fill price once the filled amount is worth placing.
//!
//! Prices are put on the exchange grid (5 significant figures, `6 - szDecimals` decimals) and
//! rounded away from the market, so no level can cross the book when it is placed.

use crate::bracket::BracketConfig;
use crate::{
    make_cloid, parse_cloid, size_for_usd, BatchOrder, Cloid, EngineEvent, ExecCmd, ExecResult,
    Fill, MarketSpec, RejectKind, Tif, Timing, MIN_ORDER_NOTIONAL,
};
use hl_core::book::L2Book;
use hl_core::builder::FeeStamp;
use hl_core::px::{self, to_f64, Round};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

pub const MIN_ORDERS: u32 = 2;
pub const MAX_ORDERS: u32 = 20;
/// Client-order-id tags.
pub const LEG_ENTRY: u8 = 0;
pub const LEG_TP: u8 = 1;
const MAX_EVENTS: usize = 200;
const TP_RETRY_MS: u64 = 1_000;
/// The first pause before a refused clearing by client id is sent again.
const CLEAR_RETRY_MS: u64 = 1_500;
/// The longest pause between two tries, see `retry_pause`.
const RETRY_MAX_MS: u64 = 8_000;
const REFUSED_RETRY_MAX_MS: u64 = 30_000;
/// A cancel that was refused or got no answer is sent again after this long.
const CANCEL_RETRY_MS: u64 = 1_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Profile {
    Flat,
    /// sizes grow in equal steps from the level nearest the market to the deepest
    Linear,
    /// deeper levels get larger orders (the far end of a wick)
    Exponential,
    /// most of the size near the touch
    FrontLoaded,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LadderConfig {
    pub coin: String,
    pub is_buy: bool,
    /// total notional of the grid in USD
    pub total_usd: f64,
    pub orders: u32,
    /// Distance of the level nearest to the market from the reference price (the best bid for a
    /// buy ladder, the best ask for a sell ladder), in bps.
    pub start_bps: f64,
    /// Distance of the deepest level, in bps.
    pub end_bps: f64,
    /// Absolute prices (e.g. clicked in the book) override the distances.
    pub start_px: Option<f64>,
    pub end_px: Option<f64>,
    pub profile: Profile,
    /// Largest / smallest order of the exponential and front-loaded profiles.
    pub skew: f64,
    /// Auto take-profit distance from each fill, in bps; `None` = off.
    pub tp_bps: Option<f64>,
    /// `Alo` (post-only: a level the market has reached is refused) or `Gtc` (a plain limit).
    pub tif: Tif,
    /// KERF's fee on this market (every order of the grid carries it).
    pub fee: FeeStamp,
}

/// One level of a planned grid.
#[derive(Debug, Clone, PartialEq)]
pub struct GridLevel {
    pub px: Decimal,
    pub sz: Decimal,
    /// notional at the rounded price and size
    pub usd: f64,
    /// distance from the reference price, in bps
    pub dist_bps: f64,
}

/// Puts a computed price on the grid. Binary floating point turns 99.9 into 99.8999999..., which
/// a directional rounding would push a whole tick away; prices never carry more than eight
/// decimals (six on perps), so the value is first snapped to nine.
fn round_from_f64(value: f64, grid: px::Grid, mode: Round) -> Decimal {
    px::round_px(px::from_f64(value).round_dp(9), grid, mode)
}

/// Relative size of each level, nearest to the market first (not normalized).
pub fn weights(profile: Profile, n: usize, skew: f64) -> Vec<f64> {
    let skew = if skew.is_finite() {
        skew.clamp(1.0, 20.0)
    } else {
        3.0
    };
    (0..n)
        .map(|i| {
            let t = if n > 1 {
                i as f64 / (n - 1) as f64
            } else {
                0.0
            };
            match profile {
                Profile::Flat => 1.0,
                Profile::Linear => 1.0 + (skew - 1.0) * t,
                Profile::Exponential => skew.powf(t),
                Profile::FrontLoaded => skew.powf(1.0 - t),
            }
        })
        .collect()
}

/// Plans the grid against the current top of book. Level 0 is the one nearest to the market.
/// `grid` is the market's price grid (a bare szDecimals is a perp's).
pub fn build_grid(
    cfg: &LadderConfig,
    best_bid: Option<Decimal>,
    best_ask: Option<Decimal>,
    grid: impl Into<px::Grid>,
) -> Result<Vec<GridLevel>, String> {
    let grid = grid.into();
    if cfg.tif == Tif::Ioc {
        return Err("a ladder rests on the book: post-only or limit orders, not IOC".into());
    }
    if !(MIN_ORDERS..=MAX_ORDERS).contains(&cfg.orders) {
        return Err(format!(
            "number of orders must be between {MIN_ORDERS} and {MAX_ORDERS}"
        ));
    }
    if !(cfg.total_usd > 0.0) || !cfg.total_usd.is_finite() {
        return Err("enter the total size of the ladder".into());
    }
    let reference =
        if cfg.is_buy { best_bid } else { best_ask }.ok_or("no order book for this market yet")?;
    let reference = to_f64(reference);
    let side_price = |bps: f64| {
        if cfg.is_buy {
            reference * (1.0 - bps / 10_000.0)
        } else {
            reference * (1.0 + bps / 10_000.0)
        }
    };
    for (given, bps, name) in [
        (cfg.start_px, cfg.start_bps, "start"),
        (cfg.end_px, cfg.end_bps, "end"),
    ] {
        if given.is_none() && !(0.0..10_000.0).contains(&bps) {
            return Err(format!("{name} distance must be at least 0 bps (post-only orders rest away from the market)"));
        }
    }
    let start = cfg.start_px.unwrap_or_else(|| side_price(cfg.start_bps));
    let end = cfg.end_px.unwrap_or_else(|| side_price(cfg.end_bps));
    if !(start > 0.0 && end > 0.0) {
        return Err("prices must be positive".into());
    }
    let (near, far) = if cfg.is_buy {
        (start.max(end), start.min(end))
    } else {
        (start.min(end), start.max(end))
    };
    if (near - far).abs() / near < 1e-9 {
        return Err("start and end are the same price - give the ladder a range".into());
    }

    let n = cfg.orders as usize;
    let w = weights(cfg.profile, n, cfg.skew);
    let total_weight: f64 = w.iter().sum();
    // Away from the market: a buy never rounds up toward the ask, a sell never down toward the bid.
    let rounding = if cfg.is_buy { Round::Down } else { Round::Up };
    let mut levels: Vec<GridLevel> = Vec::with_capacity(n);
    for (i, weight) in w.iter().enumerate() {
        let raw = near + (far - near) * i as f64 / (n - 1) as f64;
        let px = round_from_f64(raw, grid, rounding);
        if px <= Decimal::ZERO {
            return Err("a level is below one tick".into());
        }
        if cfg.is_buy && best_ask.is_some_and(|ask| px >= ask) {
            return Err(format!(
                "{} would cross the best ask {} - a buy ladder rests below the market",
                px::wire(px),
                px::wire(best_ask.unwrap_or_default())
            ));
        }
        if !cfg.is_buy && best_bid.is_some_and(|bid| px <= bid) {
            return Err(format!(
                "{} would cross the best bid {} - a sell ladder rests above the market",
                px::wire(px),
                px::wire(best_bid.unwrap_or_default())
            ));
        }
        if let Some(previous) = levels.last() {
            if previous.px == px {
                return Err(format!(
                    "levels {i} and {} both round to {} (tick {}) - widen the range or use fewer orders",
                    i + 1,
                    px::wire(px),
                    px::wire(px::tick_at(px, grid))
                ));
            }
        }
        let usd = cfg.total_usd * weight / total_weight;
        // A $10 rung is not lost to rounding down to the lot (see `size_for_usd`).
        let sz = size_for_usd(usd, to_f64(px), grid.sz_decimals);
        let notional = to_f64(sz) * to_f64(px);
        if notional < MIN_ORDER_NOTIONAL {
            return Err(format!(
                "level {} would be ${notional:.2} - every order needs at least $10; raise the total or use fewer orders",
                i + 1
            ));
        }
        let dist_bps = (to_f64(px) / reference - 1.0).abs() * 10_000.0;
        levels.push(GridLevel {
            px,
            sz,
            usd: notional,
            dist_bps,
        });
    }
    Ok(levels)
}

/// The loss of a completely filled grid that is stopped out at its exchange stop.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct StopLoss {
    /// price move plus entry fees plus exit fees, in USD
    pub loss_usd: f64,
    /// size-weighted average entry of the whole grid
    pub avg_entry_px: f64,
    pub stop_px: f64,
    pub fees_usd: f64,
}

/// What a Max Risk ladder plans: the grid whose loss at the stop - every level filled, fees
/// included - stays within the dollar risk.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct RiskPlan {
    pub risk_usd: f64,
    /// total notional of the grid at its rounded prices and sizes
    pub total_usd: f64,
    /// the `total_usd` setting that produces exactly this grid (`build_grid` with it gives the
    /// same levels)
    pub target_usd: f64,
    pub avg_entry_px: f64,
    pub stop_px: f64,
    pub loss_usd: f64,
    pub fees_usd: f64,
}

/// Loss of `levels` filled in full and closed at the stop of `stop` (a fixed price, or a distance
/// from the grid's average entry), with `entry_fee` on the way in and `exit_fee` at the stop
/// (fractions of notional, builder fee included). `None` for an empty grid or no stop.
pub fn grid_loss_at_stop(
    levels: &[GridLevel],
    is_long: bool,
    stop: &BracketConfig,
    entry_fee: f64,
    exit_fee: f64,
) -> Option<StopLoss> {
    let size: f64 = levels.iter().map(|l| to_f64(l.sz)).sum();
    let notional: f64 = levels.iter().map(|l| to_f64(l.sz) * to_f64(l.px)).sum();
    if !(size > 0.0) {
        return None;
    }
    let avg_entry_px = notional / size;
    let stop_px = stop.stop_for(is_long, avg_entry_px)?;
    let exit_notional = stop_px * size;
    let price_loss = if is_long {
        notional - exit_notional
    } else {
        exit_notional - notional
    };
    let fees_usd = entry_fee * notional + exit_fee * exit_notional;
    Some(StopLoss {
        loss_usd: price_loss + fees_usd,
        avg_entry_px,
        stop_px,
        fees_usd,
    })
}

/// `Max Risk ($)`: sizes the whole grid from a dollar risk instead of a dollar size. With every
/// level filled at the profile's weighted average price, the loss at the exchange stop plus all
/// fees stays within `risk_usd` (sizes are rounded down to the lot, so it lands just below it).
///
/// Per dollar of grid notional the loss is `(1 - stop / avg)` for a long (`stop / avg - 1` for a
/// short) plus `entry_fee + exit_fee * stop / avg`, and the average entry of a profile does not
/// depend on the total - so the total is `risk / loss_per_dollar`, refined on the rounded grid.
#[allow(clippy::too_many_arguments)]
pub fn plan_for_risk(
    cfg: &LadderConfig,
    best_bid: Option<Decimal>,
    best_ask: Option<Decimal>,
    grid: impl Into<px::Grid>,
    stop: &BracketConfig,
    risk_usd: f64,
    entry_fee: f64,
    exit_fee: f64,
) -> Result<(Vec<GridLevel>, RiskPlan), String> {
    let grid = grid.into();
    if !(risk_usd > 0.0) || !risk_usd.is_finite() {
        return Err("enter the dollar risk of the ladder".into());
    }
    if !(entry_fee.is_finite() && exit_fee.is_finite()) {
        return Err("fee rates are not known for this market".into());
    }
    // The prices of the levels do not depend on the total: read them from a nominal grid.
    let probe = build_grid(
        &LadderConfig {
            total_usd: 1e9,
            ..cfg.clone()
        },
        best_bid,
        best_ask,
        grid,
    )?;
    let n = probe.len();
    let w = weights(cfg.profile, n, cfg.skew);
    let sum_w: f64 = w.iter().sum();
    let prices: Vec<f64> = probe.iter().map(|l| to_f64(l.px)).collect();
    // Average entry of a fully filled grid: 1 / sum(w_i / p_i) with normalized weights.
    let avg = 1.0
        / w.iter()
            .zip(&prices)
            .map(|(wi, p)| wi / sum_w / p)
            .sum::<f64>();
    let is_long = cfg.is_buy;
    let stop_px = stop.stop_for(is_long, avg).ok_or("Max Risk sizes the grid from the exchange stop: attach Exchange SL (a distance or a price)")?;
    let shown = |v: f64| format!("{}", (v * 1e6).round() / 1e6);
    if is_long {
        let deepest = prices.iter().copied().fold(f64::INFINITY, f64::min);
        if !(stop_px < deepest) {
            return Err(format!("the stop ({}) must be below the deepest level ({}) - it would fire before the ladder is filled", shown(stop_px), shown(deepest)));
        }
    } else {
        let deepest = prices.iter().copied().fold(0.0, f64::max);
        if !(stop_px > deepest) {
            return Err(format!("the stop ({}) must be above the deepest level ({}) - it would fire before the ladder is filled", shown(stop_px), shown(deepest)));
        }
    }
    let ratio = stop_px / avg;
    let per_dollar = if is_long { 1.0 - ratio } else { ratio - 1.0 } + entry_fee + exit_fee * ratio;
    if !(per_dollar > 0.0) || !per_dollar.is_finite() {
        return Err("could not size the ladder from this stop".into());
    }
    let smallest_share = w.iter().copied().fold(f64::INFINITY, f64::min) / sum_w;
    let min_risk = per_dollar * MIN_ORDER_NOTIONAL / smallest_share * 1.02;
    let mut total = risk_usd / per_dollar;
    for _ in 0..12 {
        let levels = match build_grid(&LadderConfig { total_usd: total, ..cfg.clone() }, best_bid, best_ask, grid) {
            Ok(levels) => levels,
            Err(error) if error.contains("$10") => {
                return Err(format!(
                    "${risk_usd:.2} of risk is too small for {n} orders with this stop: every order needs at least $10 - about ${min_risk:.2} is the minimum (or use fewer orders or a closer stop)"
                ))
            }
            Err(error) => return Err(error),
        };
        let at_stop = grid_loss_at_stop(&levels, is_long, stop, entry_fee, exit_fee)
            .ok_or("could not size the ladder from this stop")?;
        if at_stop.loss_usd <= risk_usd + 1e-9 {
            let total_usd = levels.iter().map(|l| l.usd).sum();
            let plan = RiskPlan {
                risk_usd,
                total_usd,
                target_usd: total,
                avg_entry_px: at_stop.avg_entry_px,
                stop_px: at_stop.stop_px,
                loss_usd: at_stop.loss_usd,
                fees_usd: at_stop.fees_usd,
            };
            return Ok((levels, plan));
        }
        // Rounding (a level lifted to the $10 minimum) overshot: shrink and plan again.
        total *= risk_usd / at_stop.loss_usd * 0.998;
    }
    Err(format!(
        "could not fit {n} orders within ${risk_usd:.2} of risk - use fewer orders"
    ))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OrderState {
    /// sent, no answer yet
    Pending,
    Resting,
    Filled,
    Canceled,
    Rejected,
}

impl OrderState {
    fn is_open(self) -> bool {
        matches!(self, OrderState::Pending | OrderState::Resting)
    }
}

#[derive(Debug, Clone)]
struct LevelState {
    px: Decimal,
    sz: Decimal,
    dist_bps: f64,
    cloid: Cloid,
    oid: Option<u64>,
    state: OrderState,
    filled: Decimal,
    fill_notional: f64,
    /// filled but not yet covered by a take-profit
    tp_pending: Decimal,
    tp_pending_notional: f64,
    message: String,
}

#[derive(Debug, Clone)]
struct TpState {
    level: usize,
    px: Decimal,
    sz: Decimal,
    entry_px: f64,
    cloid: Cloid,
    oid: Option<u64>,
    state: OrderState,
    /// of `sz`, by the order of `cloid` and by earlier ones that filled late
    filled: Decimal,
    /// what the order of `cloid` itself filled
    own: Decimal,
    tif: Tif,
    /// waiting to be (re)sent after a transport error
    retry_at: Option<u64>,
    /// refusals in a row: each one makes the next pause longer
    refusals: u32,
    /// the placement got no definite answer: cancel by client id, then re-send what is unfilled
    uncertain: bool,
    /// cleared after an unconfirmed placement: the next send uses a fresh client id
    fresh: bool,
    /// client ids of earlier attempts: their late fills still count
    retired: Vec<Cloid>,
    /// the person took it off: no order is sent for it any more
    off: bool,
    message: String,
}

impl TpState {
    /// Its order is on the book, on its way there, or in doubt.
    fn may_rest(&self) -> bool {
        match self.state {
            OrderState::Pending => self.uncertain || self.retry_at.is_none(),
            OrderState::Resting => true,
            _ => false,
        }
    }

    /// Done: its own order filled whole, or the late fills of earlier ones covered it and there
    /// is no order of it left that could rest.
    fn is_covered(&self) -> bool {
        self.own >= self.sz || (self.filled >= self.sz && !self.may_rest())
    }
}

#[derive(Debug, Clone)]
enum Request {
    Batch,
    Tp(usize),
    /// each with the client id it had: a take-profit may have a new order when the answer comes
    Cancels(Vec<(Target, Cloid)>),
    /// cancel by client id of grid levels whose placement was never confirmed
    ClearLevels(Vec<usize>),
    /// cancel by client id of a take-profit whose placement was never confirmed
    ClearTp(usize),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Target {
    Level(usize),
    Tp(usize),
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TpView {
    pub level: usize,
    pub px: String,
    pub sz: String,
    pub filled: String,
    pub state: OrderState,
    pub tif: &'static str,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LevelView {
    pub px: String,
    pub sz: String,
    pub usd: f64,
    pub dist_bps: f64,
    pub filled: String,
    pub state: OrderState,
    pub oid: Option<u64>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LadderSnapshot {
    pub id: u32,
    pub coin: String,
    pub is_buy: bool,
    pub profile: Profile,
    pub tp_bps: Option<f64>,
    pub phase: &'static str,
    pub reason: String,
    pub levels: Vec<LevelView>,
    pub tps: Vec<TpView>,
    pub total_usd: f64,
    pub filled_usd: f64,
    pub filled_sz: String,
    pub avg_fill_px: Option<f64>,
    pub resting: usize,
    pub filled_levels: usize,
    pub tp_resting: usize,
    pub tp_filled: usize,
    /// realized PnL of the take-profits that filled, before fees
    pub realized_usd: f64,
    pub fees_usd: f64,
    pub started_ms: u64,
    pub finished_ms: Option<u64>,
    pub events: Vec<EngineEvent>,
}

pub struct Ladder {
    id: u32,
    cfg: LadderConfig,
    spec: MarketSpec,
    levels: Vec<LevelState>,
    tps: Vec<TpState>,
    requests: HashMap<u64, Request>,
    next_req: u64,
    seq: u64,
    /// the user pulled the entries (resting ones are canceled as soon as their ids are known)
    pulled: bool,
    /// the user canceled the take-profits too: no new ones are placed
    tps_canceled: bool,
    /// grid levels whose placement was never confirmed, still to be cleared by client id
    unconfirmed: Vec<usize>,
    clear_retry_at: u64,
    clear_refusals: u32,
    /// orders whose cancel was refused or unanswered, canceled again at `cancel_retry_at`
    retry_cancels: Vec<Target>,
    cancel_retry_at: u64,
    cancel_refusals: u32,
    /// the last time an event came with
    seen_ms: u64,
    best_bid: Option<Decimal>,
    best_ask: Option<Decimal>,
    realized_usd: f64,
    fees_usd: f64,
    reason: String,
    events: VecDeque<EngineEvent>,
    started_ms: u64,
    finished_ms: Option<u64>,
}

impl Ladder {
    /// Plans the grid against `book`; the returned command places every level as one batch.
    /// Refused on a spot market: its take-profits are reduce-only, which spot does not have.
    pub fn new(
        id: u32,
        cfg: LadderConfig,
        spec: MarketSpec,
        book: &L2Book,
        now_ms: u64,
    ) -> Result<(Self, Vec<ExecCmd>), String> {
        crate::refuse_spot(&spec, "a ladder")?;
        let best_bid = book.best_bid().map(|l| l.px);
        let best_ask = book.best_ask().map(|l| l.px);
        let grid = build_grid(&cfg, best_bid, best_ask, spec.grid())?;
        let mut ladder = Ladder {
            id,
            cfg,
            spec,
            levels: Vec::new(),
            tps: Vec::new(),
            requests: HashMap::new(),
            next_req: 1,
            seq: 0,
            pulled: false,
            tps_canceled: false,
            unconfirmed: Vec::new(),
            clear_retry_at: 0,
            clear_refusals: 0,
            retry_cancels: Vec::new(),
            cancel_retry_at: 0,
            cancel_refusals: 0,
            seen_ms: now_ms,
            best_bid,
            best_ask,
            realized_usd: 0.0,
            fees_usd: 0.0,
            reason: String::new(),
            events: VecDeque::new(),
            started_ms: now_ms,
            finished_ms: None,
        };
        for level in grid {
            let cloid = ladder.next_cloid(LEG_ENTRY);
            ladder.levels.push(LevelState {
                px: level.px,
                sz: level.sz,
                dist_bps: level.dist_bps,
                cloid,
                oid: None,
                state: OrderState::Pending,
                filled: Decimal::ZERO,
                fill_notional: 0.0,
                tp_pending: Decimal::ZERO,
                tp_pending_notional: 0.0,
                message: String::new(),
            });
        }
        let orders: Vec<BatchOrder> = ladder
            .levels
            .iter()
            .map(|l| BatchOrder {
                is_buy: ladder.cfg.is_buy,
                px: l.px,
                sz: l.sz,
                tif: ladder.cfg.tif,
                reduce_only: false,
                cloid: l.cloid,
            })
            .collect();
        let req_id = ladder.new_request(Request::Batch);
        let first = ladder
            .levels
            .first()
            .map(|l| ladder.fmt(l.px))
            .unwrap_or_default();
        let last = ladder
            .levels
            .last()
            .map(|l| ladder.fmt(l.px))
            .unwrap_or_default();
        let text = format!(
            "{} ladder: {} post-only orders {first} -> {last}, {:?}, ${:.0}{}",
            if ladder.cfg.is_buy { "BUY" } else { "SELL" },
            ladder.levels.len(),
            ladder.cfg.profile,
            ladder
                .levels
                .iter()
                .map(|l| to_f64(l.sz) * to_f64(l.px))
                .sum::<f64>(),
            ladder
                .cfg
                .tp_bps
                .map(|tp| format!(", auto-TP +{tp} bps"))
                .unwrap_or_default()
        );
        ladder.log(now_ms, "start", text, Timing::default());
        let command = ExecCmd::PlaceBatch {
            req_id,
            coin: ladder.cfg.coin.clone(),
            asset: ladder.spec.asset_id,
            orders,
        };
        Ok((ladder, vec![command]))
    }

    pub fn id(&self) -> u32 {
        self.id
    }

    pub fn coin(&self) -> &str {
        &self.cfg.coin
    }

    pub fn config(&self) -> &LadderConfig {
        &self.cfg
    }

    /// No entry level is on the book, on its way there or in doubt: after a pull, what the grid
    /// filled is final.
    pub fn entries_settled(&self) -> bool {
        self.unconfirmed.is_empty() && !self.levels.iter().any(|l| l.state.is_open())
    }

    /// What the entries filled, in USD at their fill prices.
    pub fn filled_usd(&self) -> f64 {
        self.levels.iter().map(|l| l.fill_notional).sum()
    }

    /// Entry levels that never filled.
    pub fn unfilled_levels(&self) -> usize {
        self.levels.iter().filter(|l| l.filled.is_zero()).count()
    }

    /// Nothing of ours is open or in flight any more.
    pub fn is_terminal(&self) -> bool {
        self.requests.is_empty()
            && self.unconfirmed.is_empty()
            && self
                .levels
                .iter()
                .all(|l| !l.state.is_open() && (l.tp_pending.is_zero() || !self.tp_enabled()))
            && self.tps.iter().all(|t| !t.state.is_open())
    }

    /// Client ids of the orders this ladder owns or may own right now.
    pub fn claimed_cloids(&self) -> Vec<Cloid> {
        let levels = self
            .levels
            .iter()
            .filter(|l| l.state.is_open())
            .map(|l| l.cloid);
        let tps = self
            .tps
            .iter()
            .filter(|t| t.state.is_open())
            .map(|t| t.cloid);
        levels.chain(tps).collect()
    }

    /// Client ids of the orders this ladder believes are resting.
    pub fn resting_cloids(&self) -> Vec<Cloid> {
        let levels = self
            .levels
            .iter()
            .filter(|l| l.state == OrderState::Resting)
            .map(|l| l.cloid);
        let tps = self
            .tps
            .iter()
            .filter(|t| t.state == OrderState::Resting)
            .map(|t| t.cloid);
        levels.chain(tps).collect()
    }

    /// One of the ladder's resting orders is no longer on the book (found at a re-sync, e.g.
    /// canceled from another app or by the dead man's switch during an outage). It is not
    /// re-placed: a late fill still updates it, and what a stopped level did fill gets its
    /// take-profit now.
    pub fn on_order_gone(&mut self, cloid: Cloid, now_ms: u64) -> Vec<ExecCmd> {
        self.see(now_ms);
        let mut found = false;
        for level in self
            .levels
            .iter_mut()
            .filter(|l| l.cloid == cloid && l.state == OrderState::Resting)
        {
            level.state = OrderState::Canceled;
            level.message = "no longer on the book (found at re-sync)".into();
            found = true;
        }
        for tp in self
            .tps
            .iter_mut()
            .filter(|t| t.cloid == cloid && t.state == OrderState::Resting)
        {
            tp.state = OrderState::Canceled;
            tp.message = "no longer on the book (found at re-sync)".into();
            found = true;
        }
        if found {
            self.log(
                now_ms,
                "sync",
                "an order of the ladder is no longer on the book (re-sync)".into(),
                Timing::default(),
            );
            let out = self.flush_tp_remainders(now_ms);
            self.check_finished(now_ms);
            return out;
        }
        Vec::new()
    }

    fn clear_unconfirmed(&mut self) -> Vec<ExecCmd> {
        if self.unconfirmed.is_empty() {
            return Vec::new();
        }
        let indexes = std::mem::take(&mut self.unconfirmed);
        let cloids = indexes.iter().map(|i| self.levels[*i].cloid).collect();
        let req_id = self.new_request(Request::ClearLevels(indexes));
        vec![ExecCmd::CancelByCloidBatch {
            req_id,
            coin: self.cfg.coin.clone(),
            asset: self.spec.asset_id,
            cloids,
        }]
    }

    /// The clock was set back: what waits for its time waits what was left of it, not longer.
    fn see(&mut self, now_ms: u64) {
        let back = self.seen_ms.saturating_sub(now_ms);
        self.seen_ms = now_ms;
        if back == 0 {
            return;
        }
        self.clear_retry_at = self.clear_retry_at.saturating_sub(back);
        self.cancel_retry_at = self.cancel_retry_at.saturating_sub(back);
        for at in self.tps.iter_mut().filter_map(|t| t.retry_at.as_mut()) {
            *at = at.saturating_sub(back);
        }
    }

    /// An earlier order of this take-profit filled after a new one went out, so the new one is
    /// larger than what is left to close. It is taken off by client id; what is still open (if
    /// anything) goes out again under a fresh one.
    /// One the person took off is on its way off already, and nothing follows it.
    fn clear_oversized_tp(&mut self, index: usize, now_ms: u64) -> Vec<ExecCmd> {
        let tp = &mut self.tps[index];
        if tp.off || tp.state != OrderState::Resting || tp.filled <= tp.own {
            return Vec::new();
        }
        tp.state = OrderState::Pending;
        tp.uncertain = true;
        tp.retry_at = None;
        self.log(
            now_ms,
            "sync",
            "an earlier take-profit filled after all - replacing this one by what is left".into(),
            Timing::default(),
        );
        vec![self.clear_tp(index)]
    }

    /// Canceled by the person, alone or with all: nothing new is sent for it.
    fn stays_off(&self, index: usize) -> bool {
        self.tps_canceled || self.tps[index].off
    }

    fn clear_tp(&mut self, index: usize) -> ExecCmd {
        let req_id = self.new_request(Request::ClearTp(index));
        ExecCmd::CancelByCloid {
            req_id,
            coin: self.cfg.coin.clone(),
            asset: self.spec.asset_id,
            cloid: self.tps[index].cloid,
        }
    }

    fn tp_enabled(&self) -> bool {
        self.cfg.tp_bps.is_some_and(|tp| tp > 0.0) && !self.tps_canceled
    }

    fn next_cloid(&mut self, leg: u8) -> Cloid {
        self.seq += 1;
        make_cloid(self.id, leg, self.seq)
    }

    fn new_request(&mut self, request: Request) -> u64 {
        let id = self.next_req;
        self.next_req += 1;
        self.requests.insert(id, request);
        id
    }

    fn fmt(&self, value: Decimal) -> String {
        format!(
            "{:.*}",
            px::px_decimals_at(value, self.spec.grid()) as usize,
            value
        )
    }

    fn log(&mut self, t_ms: u64, kind: &'static str, text: String, timing: Timing) {
        if self.events.len() >= MAX_EVENTS {
            self.events.pop_back();
        }
        self.events.push_front(EngineEvent {
            t_ms,
            kind,
            text,
            timing,
        });
    }

    pub fn on_book(&mut self, book: &L2Book, now_ms: u64) -> Vec<ExecCmd> {
        self.see(now_ms);
        if book.coin == self.cfg.coin {
            self.best_bid = book.best_bid().map(|l| l.px);
            self.best_ask = book.best_ask().map(|l| l.px);
        }
        Vec::new()
    }

    pub fn on_tick(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        self.see(now_ms);
        let mut out = Vec::new();
        if !self.unconfirmed.is_empty() && now_ms >= self.clear_retry_at {
            out.extend(self.clear_unconfirmed());
        }
        // Cancels that were refused (a rate limit) or got no answer: send them again, so a
        // pulled ladder, CANCEL ALL or a single `x` really takes the orders off the book.
        if !self.retry_cancels.is_empty() && now_ms >= self.cancel_retry_at {
            let targets = std::mem::take(&mut self.retry_cancels);
            out.extend(self.cancel_targets(targets));
        }
        let due: Vec<usize> = self
            .tps
            .iter()
            .enumerate()
            .filter(|(_, t)| {
                t.state == OrderState::Pending && t.retry_at.is_some_and(|at| at <= now_ms)
            })
            .map(|(i, _)| i)
            .collect();
        for index in due {
            if self.tps[index].uncertain {
                self.tps[index].retry_at = None;
                out.push(self.clear_tp(index));
            } else if self.tps[index].filled >= self.tps[index].sz {
                self.tps[index].state = OrderState::Filled;
                self.tps[index].retry_at = None;
            } else if self.stays_off(index) {
                self.tps[index].state = OrderState::Canceled;
                self.tps[index].retry_at = None;
            } else {
                out.push(self.send_tp(index));
            }
        }
        self.check_finished(now_ms);
        out
    }

    pub fn on_exec_result(
        &mut self,
        req_id: u64,
        result: ExecResult,
        timing: Timing,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        self.see(now_ms);
        let Some(request) = self.requests.remove(&req_id) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        match request {
            // No definite answer for the whole grid: it may be on the book. Cancel it by client
            // ids (nothing is re-sent automatically) so a lost answer can never double it.
            Request::Batch if result.is_transport() => {
                let message = match &result {
                    ExecResult::Rejected { message, .. } => message.clone(),
                    _ => String::new(),
                };
                self.unconfirmed = (0..self.levels.len())
                    .filter(|i| self.levels[*i].state == OrderState::Pending)
                    .collect();
                for level in self
                    .levels
                    .iter_mut()
                    .filter(|l| l.state == OrderState::Pending)
                {
                    level.message = "not confirmed - clearing by client id".into();
                }
                self.log(now_ms, "sync", format!("grid not confirmed ({message}) - canceling it by client id before anything else"), timing);
                out.extend(self.clear_unconfirmed());
            }
            Request::ClearLevels(indexes) => {
                let (mut was_resting, mut passing) = (0, true);
                for (k, index) in indexes.iter().enumerate() {
                    let level = &mut self.levels[*index];
                    match result.element(k) {
                        ExecResult::Canceled => {
                            was_resting += 1;
                            if level.state.is_open() {
                                level.state = OrderState::Canceled;
                                level.message =
                                    "was resting - canceled after the network error".into();
                            }
                        }
                        ExecResult::Rejected {
                            kind: RejectKind::MissingOrder,
                            ..
                        } => {
                            if level.state.is_open() {
                                level.state = OrderState::Rejected;
                                level.message = "not placed (network error)".into();
                            }
                        }
                        // Still unknown: try again shortly.
                        other => {
                            passing &= passes(&other);
                            self.unconfirmed.push(*index);
                        }
                    }
                }
                if self.unconfirmed.is_empty() {
                    self.clear_refusals = 0;
                    self.reason = "network error while placing the grid - nothing of it is left on the book; place it again".into();
                    let text = format!("unconfirmed grid cleared ({was_resting} were resting)");
                    self.log(now_ms, "sync", text, timing);
                    out.extend(self.flush_tp_remainders(now_ms));
                } else {
                    let pause = retry_pause(CLEAR_RETRY_MS, self.clear_refusals, passing);
                    self.clear_refusals += 1;
                    self.clear_retry_at = now_ms + pause;
                }
            }
            Request::ClearTp(index) => match result {
                ExecResult::Canceled
                | ExecResult::Rejected {
                    kind: RejectKind::MissingOrder,
                    ..
                } => {
                    // Gone either way; give its fills a moment (they still match its client id),
                    // then re-send what is unfilled under a fresh one.
                    let tp = &mut self.tps[index];
                    tp.uncertain = false;
                    tp.fresh = true;
                    tp.refusals = 0;
                    tp.retry_at = Some(now_ms + CLEAR_RETRY_MS);
                    let text = if self.stays_off(index) {
                        "take-profit cleared - it was canceled, nothing is sent for it"
                    } else {
                        "unconfirmed take-profit cleared - re-sending what is unfilled"
                    };
                    self.log(now_ms, "sync", text.into(), timing);
                }
                _ => {
                    let tp = &mut self.tps[index];
                    tp.retry_at =
                        Some(now_ms + retry_pause(CLEAR_RETRY_MS, tp.refusals, passes(&result)));
                    tp.refusals += 1;
                }
            },
            Request::Batch => {
                let (mut resting, mut rejected, mut first_error) = (0, 0, String::new());
                for index in 0..self.levels.len() {
                    match result.element(index) {
                        ExecResult::Resting { oid } | ExecResult::Filled { oid, .. } => {
                            let level = &mut self.levels[index];
                            level.oid = Some(oid);
                            if level.state == OrderState::Pending {
                                level.state = OrderState::Resting;
                            }
                            resting += 1;
                        }
                        ExecResult::Rejected { message, .. } => {
                            let level = &mut self.levels[index];
                            level.state = OrderState::Rejected;
                            level.message = message.clone();
                            rejected += 1;
                            if first_error.is_empty() {
                                first_error = message;
                            }
                        }
                        other => {
                            self.levels[index].state = OrderState::Rejected;
                            self.levels[index].message = format!("unexpected result {other:?}");
                            rejected += 1;
                        }
                    }
                }
                let text = if rejected == 0 {
                    format!("batch placed: {resting} orders resting (one request)")
                } else {
                    format!("batch: {resting} resting, {rejected} rejected - {first_error}")
                };
                self.log(
                    now_ms,
                    if rejected == 0 { "place" } else { "reject" },
                    text,
                    timing,
                );
                if resting == 0 {
                    self.reason = format!("no level was accepted: {first_error}");
                }
                if self.pulled {
                    out.extend(self.cancel_open(false));
                }
            }
            Request::Tp(index) => out.extend(self.on_tp_result(index, result, timing, now_ms)),
            Request::Cancels(targets) => {
                let mut canceled = 0;
                let mut pause = None;
                for (k, (target, cloid)) in targets.iter().enumerate() {
                    let outcome = result.element(k);
                    let current = self.cloid_of(*target) == *cloid;
                    let state = match target {
                        Target::Level(i) => &mut self.levels[*i].state,
                        Target::Tp(i) => &mut self.tps[*i].state,
                    };
                    match outcome.clone() {
                        ExecResult::Canceled => {
                            if current && state.is_open() {
                                *state = OrderState::Canceled;
                            }
                            canceled += 1;
                        }
                        // Gone already: filled (its fill may still be in flight) or canceled.
                        // A late fill still updates the level.
                        ExecResult::Rejected {
                            kind: RejectKind::MissingOrder,
                            ..
                        } => {
                            if current && state.is_open() {
                                *state = OrderState::Canceled;
                            }
                        }
                        // Refused (a rate limit) or unanswered: it may still rest - cancel it
                        // again shortly.
                        ExecResult::Rejected { message, .. } if current => {
                            if !self.retry_cancels.contains(target) {
                                self.retry_cancels.push(*target);
                            }
                            pause = Some(retry_pause(
                                CANCEL_RETRY_MS,
                                self.cancel_refusals,
                                passes(&outcome),
                            ));
                            self.log(
                                now_ms,
                                "error",
                                format!("cancel not confirmed: {message} - retrying"),
                                timing,
                            );
                        }
                        _ => {}
                    }
                }
                match pause {
                    Some(pause) => {
                        self.cancel_retry_at = now_ms + pause;
                        self.cancel_refusals += 1;
                    }
                    None => self.cancel_refusals = 0,
                }
                self.log(
                    now_ms,
                    "cancel",
                    format!(
                        "{canceled} of {} orders canceled (one request)",
                        targets.len()
                    ),
                    timing,
                );
                out.extend(self.flush_tp_remainders(now_ms));
            }
        }
        self.check_finished(now_ms);
        out
    }

    fn on_tp_result(
        &mut self,
        index: usize,
        result: ExecResult,
        timing: Timing,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        let tp_px = self.fmt(self.tps[index].px);
        match result {
            ExecResult::Resting { oid } | ExecResult::Filled { oid, .. } => {
                let tp = &mut self.tps[index];
                tp.oid = Some(oid);
                tp.refusals = 0;
                if tp.state == OrderState::Pending {
                    tp.state = OrderState::Resting;
                }
                let text = format!(
                    "take-profit {} @ {tp_px} reduce-only ({})",
                    px::wire(tp.sz),
                    tif_name(tp.tif)
                );
                self.log(now_ms, "tp", text, timing);
                if self.tps_canceled {
                    return self.cancel_open(true);
                }
                if self.tps[index].off {
                    return self.cancel_targets(vec![Target::Tp(index)]);
                }
                return self.clear_oversized_tp(index, now_ms);
            }
            // After CANCEL ALL (also FLATTEN ALL and shutdown) nothing new is sent.
            ExecResult::Rejected {
                kind: RejectKind::WouldCross,
                ..
            } if self.stays_off(index) => {
                self.tps[index].state = OrderState::Canceled;
                self.log(
                    now_ms,
                    "cancel",
                    format!("take-profit @ {tp_px} not re-sent: it was canceled"),
                    timing,
                );
            }
            // The market is already through the take-profit price: a post-only order would
            // cross, so send it as a plain limit - it fills at once at that price or better.
            ExecResult::Rejected {
                kind: RejectKind::WouldCross,
                ..
            } if self.tps[index].tif == Tif::Alo && self.tps[index].filled < self.tps[index].sz => {
                self.tps[index].tif = Tif::Gtc;
                self.tps[index].cloid = self.next_cloid(LEG_TP);
                self.log(
                    now_ms,
                    "tp",
                    format!("market already beyond {tp_px}: take-profit sent as a limit order"),
                    timing,
                );
                return vec![self.send_tp(index)];
            }
            ExecResult::Rejected {
                kind: RejectKind::Transport,
                message,
            } => {
                // It may be resting: cancel it by client id before re-sending.
                self.tps[index].uncertain = true;
                self.log(
                    now_ms,
                    "sync",
                    format!("take-profit not confirmed ({message}) - clearing it by client id"),
                    timing,
                );
                return vec![self.clear_tp(index)];
            }
            ExecResult::Rejected {
                kind: RejectKind::RateLimited | RejectKind::Blocked,
                message,
            } => {
                let tp = &mut self.tps[index];
                tp.retry_at = Some(now_ms + retry_pause(TP_RETRY_MS, tp.refusals, true));
                tp.refusals += 1;
                self.log(
                    now_ms,
                    "retry",
                    format!("take-profit not sent: {message}"),
                    timing,
                );
            }
            // Refused, and the late fills of earlier orders have covered it meanwhile.
            ExecResult::Rejected { .. } if self.tps[index].filled >= self.tps[index].sz => {
                self.tps[index].state = OrderState::Filled;
            }
            ExecResult::Rejected { message, .. } => {
                let tp = &mut self.tps[index];
                tp.state = OrderState::Rejected;
                tp.message = message.clone();
                self.log(
                    now_ms,
                    "reject",
                    format!("take-profit @ {tp_px} rejected: {message}"),
                    timing,
                );
            }
            other => {
                self.tps[index].state = OrderState::Rejected;
                self.log(
                    now_ms,
                    "error",
                    format!("unexpected take-profit result {other:?}"),
                    timing,
                );
            }
        }
        Vec::new()
    }

    pub fn on_fill(&mut self, fill: &Fill, now_ms: u64) -> Vec<ExecCmd> {
        self.see(now_ms);
        let Some((engine, leg, _)) = fill.cloid.as_ref().and_then(parse_cloid) else {
            return Vec::new();
        };
        if engine != self.id {
            return Vec::new();
        }
        let cloid = fill.cloid.expect("parsed above");
        let notional = to_f64(fill.px) * to_f64(fill.sz);
        let mut out = Vec::new();
        match leg {
            LEG_ENTRY => {
                let Some(index) = self.levels.iter().position(|l| l.cloid == cloid) else {
                    return out;
                };
                let fee = fill
                    .fee
                    .unwrap_or(notional * (self.spec.maker_fee + self.cfg.fee.rate()));
                self.fees_usd += fee;
                let level = &mut self.levels[index];
                let take = fill.sz.min(level.sz - level.filled).max(Decimal::ZERO);
                level.filled += take;
                level.fill_notional += to_f64(take) * to_f64(fill.px);
                level.tp_pending += take;
                level.tp_pending_notional += to_f64(take) * to_f64(fill.px);
                if level.filled >= level.sz {
                    level.state = OrderState::Filled;
                }
                let complete = level.state == OrderState::Filled;
                let text = format!(
                    "level {} filled {} @ {}{}",
                    index + 1,
                    px::wire(take),
                    self.fmt(fill.px),
                    if complete { " (complete)" } else { "" }
                );
                self.log(now_ms, "fill", text, Timing::default());
                if self.tp_enabled() {
                    let level = &self.levels[index];
                    // A late fill of a level that already stopped is covered at once (nothing
                    // will flush it later).
                    if complete
                        || level.tp_pending_notional >= MIN_ORDER_NOTIONAL
                        || !level.state.is_open()
                    {
                        out.extend(self.place_tp(index, now_ms));
                    }
                }
            }
            LEG_TP => {
                let Some(index) = self
                    .tps
                    .iter()
                    .position(|t| t.cloid == cloid || t.retired.contains(&cloid))
                else {
                    return out;
                };
                self.fees_usd += fill
                    .fee
                    .unwrap_or(notional * (self.spec.maker_fee + self.cfg.fee.rate()));
                let tp = &mut self.tps[index];
                let take = fill.sz.min(tp.sz - tp.filled).max(Decimal::ZERO);
                tp.filled += take;
                if tp.cloid == cloid {
                    tp.own += fill.sz;
                }
                let direction = if self.cfg.is_buy { 1.0 } else { -1.0 };
                let pnl = (to_f64(fill.px) - tp.entry_px) * to_f64(take) * direction;
                self.realized_usd += pnl;
                if tp.is_covered() {
                    tp.state = OrderState::Filled;
                }
                let text = format!(
                    "take-profit filled {} @ {} ({:+.2} USD)",
                    px::wire(take),
                    self.fmt(fill.px),
                    pnl
                );
                self.log(now_ms, "done", text, Timing::default());
                out.extend(self.clear_oversized_tp(index, now_ms));
            }
            _ => {}
        }
        self.check_finished(now_ms);
        out
    }

    /// Covers everything filled on `index` and not yet covered with one reduce-only order.
    fn place_tp(&mut self, index: usize, now_ms: u64) -> Vec<ExecCmd> {
        let Some(tp_bps) = self.cfg.tp_bps.filter(|tp| *tp > 0.0) else {
            return Vec::new();
        };
        let level = &mut self.levels[index];
        if level.tp_pending <= Decimal::ZERO {
            return Vec::new();
        }
        let sz = level.tp_pending;
        let entry_px = level.tp_pending_notional / to_f64(sz);
        level.tp_pending = Decimal::ZERO;
        level.tp_pending_notional = 0.0;
        // A buy ladder takes profit by selling above the fill, rounded up (never closer).
        let (raw, rounding) = if self.cfg.is_buy {
            (entry_px * (1.0 + tp_bps / 10_000.0), Round::Up)
        } else {
            (entry_px * (1.0 - tp_bps / 10_000.0), Round::Down)
        };
        let px = round_from_f64(raw, self.spec.grid(), rounding);
        // A distance that leaves no positive price (a sell ladder's take-profit 100 % or more
        // below the fill, or a value beyond the decimal range) is never sent.
        let refused = !(px > Decimal::ZERO);
        let cloid = self.next_cloid(LEG_TP);
        self.tps.push(TpState {
            level: index,
            px,
            sz,
            entry_px,
            cloid,
            oid: None,
            state: if refused {
                OrderState::Rejected
            } else {
                OrderState::Pending
            },
            filled: Decimal::ZERO,
            own: Decimal::ZERO,
            tif: Tif::Alo,
            retry_at: None,
            refusals: 0,
            uncertain: false,
            fresh: false,
            retired: Vec::new(),
            off: false,
            message: if refused {
                format!("no valid take-profit price {tp_bps} bps from {entry_px}")
            } else {
                String::new()
            },
        });
        if refused {
            let text = format!("take-profit of level {} not placed: {tp_bps} bps from {entry_px} is not a valid price", index + 1);
            self.log(now_ms, "reject", text, Timing::default());
            return Vec::new();
        }
        vec![self.send_tp(self.tps.len() - 1)]
    }

    fn send_tp(&mut self, index: usize) -> ExecCmd {
        self.tps[index].retry_at = None;
        self.tps[index].state = OrderState::Pending;
        // Only what is still unfilled: no order of it is live here, but earlier ones may have
        // filled late. After an unconfirmed attempt also a fresh client id (the old one keeps
        // matching late fills).
        if self.tps[index].fresh {
            let cloid = self.next_cloid(LEG_TP);
            let tp = &mut self.tps[index];
            let old = std::mem::replace(&mut tp.cloid, cloid);
            tp.retired.push(old);
            tp.fresh = false;
        }
        let tp = &mut self.tps[index];
        tp.sz = (tp.sz - tp.filled).max(Decimal::ZERO);
        tp.filled = Decimal::ZERO;
        tp.own = Decimal::ZERO;
        let req_id = self.new_request(Request::Tp(index));
        let tp = &self.tps[index];
        ExecCmd::Place {
            req_id,
            coin: self.cfg.coin.clone(),
            asset: self.spec.asset_id,
            is_buy: !self.cfg.is_buy,
            px: tp.px,
            sz: tp.sz,
            tif: tp.tif,
            reduce_only: true,
            cloid: tp.cloid,
        }
    }

    /// Levels that stopped (canceled after a partial fill) still get a take-profit for what did
    /// fill, even below $10: reduce-only orders are exempt from the minimum.
    fn flush_tp_remainders(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if !self.tp_enabled() {
            return Vec::new();
        }
        let indexes: Vec<usize> = self
            .levels
            .iter()
            .enumerate()
            .filter(|(_, l)| !l.state.is_open() && l.tp_pending > Decimal::ZERO)
            .map(|(i, _)| i)
            .collect();
        indexes
            .into_iter()
            .flat_map(|i| self.place_tp(i, now_ms))
            .collect()
    }

    /// PULL LADDER: cancels every resting entry in one request. Take-profits keep working.
    pub fn pull(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        self.see(now_ms);
        if !self.pulled {
            self.pulled = true;
            self.log(now_ms, "cancel", "pull ladder".into(), Timing::default());
        }
        self.cancel_open(false)
    }

    /// Cancels the entries and the take-profits (CANCEL ALL / FLATTEN ALL / shutdown).
    pub fn cancel_all(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        self.see(now_ms);
        self.pulled = true;
        if !self.tps_canceled {
            self.tps_canceled = true;
            self.log(
                now_ms,
                "cancel",
                "cancel entries and take-profits".into(),
                Timing::default(),
            );
        }
        // Take-profits waiting to be (re)sent are dropped - except one whose placement was never
        // confirmed: it may rest, so it is still cleared by client id first.
        for tp in self
            .tps
            .iter_mut()
            .filter(|t| t.state == OrderState::Pending && t.retry_at.is_some() && !t.uncertain)
        {
            tp.state = OrderState::Canceled;
            tp.retry_at = None;
        }
        let out = self.cancel_open(true);
        self.check_finished(now_ms);
        out
    }

    /// Cancels one resting order of the ladder (a level or a take-profit), e.g. from the `x` on
    /// its badge in the order book. Its client id, if it is known, finds a take-profit whose
    /// placement got no answer. A take-profit stays off: what it did not sell is not sent again.
    pub fn cancel_order(&mut self, oid: u64, cloid: Option<Cloid>, now_ms: u64) -> Vec<ExecCmd> {
        self.see(now_ms);
        let target = if let Some(i) = self
            .levels
            .iter()
            .position(|l| l.oid == Some(oid) && l.state == OrderState::Resting)
        {
            Target::Level(i)
        } else if let Some(i) = self
            .tps
            .iter()
            .position(|t| t.state.is_open() && (t.oid == Some(oid) || cloid == Some(t.cloid)))
        {
            self.tps[i].off = true;
            // being cleared, or waiting to be sent again: it ends there
            if self.tps[i].state != OrderState::Resting {
                self.log(
                    now_ms,
                    "cancel",
                    format!("cancel order {oid}: no take-profit follows it"),
                    Timing::default(),
                );
                return Vec::new();
            }
            Target::Tp(i)
        } else {
            return Vec::new();
        };
        self.log(
            now_ms,
            "cancel",
            format!("cancel order {oid}"),
            Timing::default(),
        );
        let req_id = self.new_request(Request::Cancels(vec![(target, self.cloid_of(target))]));
        vec![ExecCmd::CancelBatch {
            req_id,
            coin: self.cfg.coin.clone(),
            cancels: vec![(self.spec.asset_id, oid)],
        }]
    }

    fn cloid_of(&self, target: Target) -> Cloid {
        match target {
            Target::Level(i) => self.levels[i].cloid,
            Target::Tp(i) => self.tps[i].cloid,
        }
    }

    /// One cancel action for everything resting that has an order id (entries, and the
    /// take-profits too when `with_tps`).
    fn cancel_open(&mut self, with_tps: bool) -> Vec<ExecCmd> {
        let mut targets: Vec<Target> = (0..self.levels.len()).map(Target::Level).collect();
        if with_tps {
            targets.extend((0..self.tps.len()).map(Target::Tp));
        }
        self.cancel_targets(targets)
    }

    /// One cancel action for those of `targets` that rest with a known order id and have no
    /// cancel in flight already.
    fn cancel_targets(&mut self, targets: Vec<Target>) -> Vec<ExecCmd> {
        let in_flight: Vec<(Target, Cloid)> = self
            .requests
            .values()
            .filter_map(|r| match r {
                Request::Cancels(targets) => Some(targets.clone()),
                _ => None,
            })
            .flatten()
            .collect();
        let mut chosen = Vec::new();
        let mut cancels = Vec::new();
        for target in targets.into_iter().map(|t| (t, self.cloid_of(t))) {
            if in_flight.contains(&target) || chosen.contains(&target) {
                continue;
            }
            let (state, oid) = match target.0 {
                Target::Level(i) => (self.levels[i].state, self.levels[i].oid),
                Target::Tp(i) => (self.tps[i].state, self.tps[i].oid),
            };
            if let (OrderState::Resting, Some(oid)) = (state, oid) {
                chosen.push(target);
                cancels.push((self.spec.asset_id, oid));
            }
        }
        if cancels.is_empty() {
            return Vec::new();
        }
        let req_id = self.new_request(Request::Cancels(chosen));
        vec![ExecCmd::CancelBatch {
            req_id,
            coin: self.cfg.coin.clone(),
            cancels,
        }]
    }

    fn check_finished(&mut self, now_ms: u64) {
        if self.finished_ms.is_none() && self.is_terminal() {
            self.finished_ms = Some(now_ms);
            if self.reason.is_empty() {
                let filled = self
                    .levels
                    .iter()
                    .filter(|l| l.state == OrderState::Filled)
                    .count();
                self.reason = format!("finished: {filled} of {} levels filled", self.levels.len());
            }
            self.log(now_ms, "closed", self.reason.clone(), Timing::default());
        }
    }

    fn phase(&self) -> &'static str {
        if self.requests.values().any(|r| matches!(r, Request::Batch)) {
            "placing"
        } else if !self.unconfirmed.is_empty()
            || self
                .requests
                .values()
                .any(|r| matches!(r, Request::ClearLevels(_)))
        {
            "settling"
        } else if self.levels.iter().any(|l| l.state.is_open()) {
            "working"
        } else if self.tps.iter().any(|t| t.state.is_open()) {
            "take-profit"
        } else if !self.is_terminal() {
            "settling"
        } else if self.levels.iter().all(|l| l.state == OrderState::Rejected) {
            "failed"
        } else if self.pulled {
            "pulled"
        } else {
            "done"
        }
    }

    pub fn snapshot(&self) -> LadderSnapshot {
        let filled_sz: Decimal = self.levels.iter().map(|l| l.filled).sum();
        let filled_usd: f64 = self.levels.iter().map(|l| l.fill_notional).sum();
        let tif_of = |t: &TpState| tif_name(t.tif);
        LadderSnapshot {
            id: self.id,
            coin: self.cfg.coin.clone(),
            is_buy: self.cfg.is_buy,
            profile: self.cfg.profile,
            tp_bps: self.cfg.tp_bps,
            phase: self.phase(),
            reason: self.reason.clone(),
            levels: self
                .levels
                .iter()
                .map(|l| LevelView {
                    px: self.fmt(l.px),
                    sz: px::wire(l.sz),
                    usd: to_f64(l.sz) * to_f64(l.px),
                    dist_bps: l.dist_bps,
                    filled: px::wire(l.filled),
                    state: l.state,
                    oid: l.oid,
                    message: l.message.clone(),
                })
                .collect(),
            tps: self
                .tps
                .iter()
                .map(|t| TpView {
                    level: t.level,
                    px: self.fmt(t.px),
                    sz: px::wire(t.sz),
                    filled: px::wire(t.filled),
                    state: t.state,
                    tif: tif_of(t),
                    message: t.message.clone(),
                })
                .collect(),
            total_usd: self
                .levels
                .iter()
                .map(|l| to_f64(l.sz) * to_f64(l.px))
                .sum(),
            filled_usd,
            filled_sz: px::wire(filled_sz),
            avg_fill_px: (filled_sz > Decimal::ZERO).then(|| filled_usd / to_f64(filled_sz)),
            resting: self
                .levels
                .iter()
                .filter(|l| l.state == OrderState::Resting)
                .count(),
            filled_levels: self
                .levels
                .iter()
                .filter(|l| l.state == OrderState::Filled)
                .count(),
            tp_resting: self
                .tps
                .iter()
                .filter(|t| t.state == OrderState::Resting)
                .count(),
            tp_filled: self
                .tps
                .iter()
                .filter(|t| t.state == OrderState::Filled)
                .count(),
            realized_usd: self.realized_usd,
            fees_usd: self.fees_usd,
            started_ms: self.started_ms,
            finished_ms: self.finished_ms,
            events: self.events.iter().cloned().collect(),
        }
    }
}

/// The pause before a refused or unanswered request goes out again: `base`, and twice as long
/// after every refusal in a row. Up to eight seconds for what passes by itself (a rate limit, a
/// lost answer), up to half a minute for a refusal that will most likely come again. Never given
/// up: the orders are still the ladder's.
fn retry_pause(base_ms: u64, refusals: u32, passes: bool) -> u64 {
    let top = if passes {
        RETRY_MAX_MS
    } else {
        REFUSED_RETRY_MAX_MS
    };
    (base_ms << refusals.min(8)).min(top)
}

/// A refusal that passes by itself.
fn passes(result: &ExecResult) -> bool {
    matches!(
        result,
        ExecResult::Rejected {
            kind: RejectKind::RateLimited | RejectKind::Blocked | RejectKind::Transport,
            ..
        }
    )
}

fn tif_name(tif: Tif) -> &'static str {
    match tif {
        Tif::Alo => "post-only",
        Tif::Gtc => "limit",
        Tif::Ioc => "ioc",
    }
}

#[cfg(test)]
#[path = "ladder_tests.rs"]
mod tests;
