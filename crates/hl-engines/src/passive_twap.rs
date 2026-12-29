// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Passive TWAP: works a size over a set time in slices, as a maker. Hyperliquid's own TWAP sends
//! a market order every 30 seconds; this one rests post-only orders and takes liquidity only for
//! what is left when the time is up (or, if asked to, at the end of each slice).
//!
//! * Schedule. The duration is cut into equal windows. At the start of each window a slice of the
//!   size is released to a [`SmartRouter`], which quotes it on one market or splits it across
//!   deployers. With randomization the release times move by +-20 % of a window and the slice
//!   sizes by +-15 %; no slice is below the exchange's $10 minimum and the slices add up to the
//!   total exactly.
//! * What a slice does not fill stays with the router and is worked together with the next
//!   slices. In [`SliceMode::Carry`], the default, the windows are two minutes long, the order is
//!   priced the way the exchange's Chase order is (one tick inside the spread when there is room,
//!   at the best price when there is not, moved when the best price moves), and what is left at
//!   the end of the time is taken with IOC orders, within the Price Guard. In
//!   [`SliceMode::CatchUp`], the strict schedule, the router takes what the schedule is behind by
//!   80 % into each window. [`SliceMode::StrictPassive`] never takes.
//! * The clock only runs while a venue can work. Stale market data, a guard pause, a market
//!   beyond the Price Guard or a spread above the Max Spread Guard stop it, and with it the
//!   releases; nothing is released twice or in a burst afterwards, the schedule simply ends later.
//!   The clock also never advances by more than a second per tick, so a machine that slept does
//!   not release the slices it missed all at once.
//! * Budget. Only released size is ever given to the router, releases never exceed the total, and
//!   the router's budget rule (see [`crate::smart_router`]) covers the venues. So the fills cannot
//!   exceed the total size.
//! * Saved vs a taker TWAP. When a slice is released, the cost of taking that slice at once is
//!   frozen from the live book: the sweep's average price plus the taker fee. The slice's fills
//!   (their prices, maker or taker fees and the builder fee) are compared with it.
//!
//! The total is a size in contracts, fixed at the start, like the exchange's TWAP.

use crate::maker_chase::{splitmix64, ChaseOutcome, ShieldStats};
use crate::savings::{SavingsSnapshot, SavingsTotals, SavingsTracker};
use crate::smart_router::{RouterConfig, RouterSnapshot, RouterVenue, SmartRouter, MIN_WORK_USD};
use crate::{Cloid, EngineEvent, ExecCmd, ExecResult, Fill, Timing, MIN_ORDER_NOTIONAL};
use hl_core::book::L2Book;
use hl_core::builder::FeeStamp;
use hl_core::px::{self, to_f64};
use hl_core::ws::Trade;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

pub const MIN_DURATION_MS: u64 = 60_000;
pub const MAX_DURATION_MS: u64 = 24 * 3_600_000;
pub const MIN_SLICE_INTERVAL_MS: u64 = 5_000;
/// 24 hours of the two-minute windows of [`SliceMode::Carry`].
pub const MAX_SLICES: u64 = 720;
/// Automatic slicing aims at this many slices, each window between 15 s and 5 min long.
const AUTO_SLICES: u64 = 20;
const AUTO_INTERVAL_MS: (u64, u64) = (15_000, 300_000);
/// The window of [`SliceMode::Carry`]: the one measured in the L2 Replay Lab.
pub const CARRY_INTERVAL_MS: u64 = 120_000;
/// Release times move by up to this share of a window, slice sizes by up to this share.
pub const INTERVAL_JITTER: f64 = 0.20;
pub const SIZE_JITTER: f64 = 0.15;
/// A slice is worth at least this: the $10 minimum plus room for the size jitter and the lot.
const MIN_SLICE_USD: f64 = MIN_ORDER_NOTIONAL * 1.25;
/// Where in a window the catch-up takes what the schedule is behind by.
const CATCH_UP_AT: f64 = 0.8;
/// The clock advances by at most this per tick.
const MAX_CLOCK_STEP_MS: u64 = 1_000;
const MAX_EVENTS: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SliceMode {
    /// Two-minute slices, each worked the way the exchange's Chase order works; what a slice
    /// leaves goes into the next one, and only what is left at the end of the time is taken.
    #[default]
    Carry,
    /// Post-only orders only; what a slice leaves is worked with the next ones.
    StrictPassive,
    /// The strict schedule: passive for 80 % of each window, then IOC orders for what the schedule is behind by.
    CatchUp,
}

impl SliceMode {
    /// The slice window when none is asked for; `None`: picked from the duration. Adaptive slices
    /// time themselves around the window, up to a minute by default: two minutes would hold every
    /// gap at that limit, so they keep the window of the duration.
    pub fn auto_interval_ms(self, adaptive: bool) -> Option<u64> {
        (self == SliceMode::Carry && !adaptive).then_some(CARRY_INTERVAL_MS)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct TwapConfig {
    pub total_sz: Decimal,
    pub duration_ms: u64,
    /// Length of a slice window; `None` picks one (see [`SliceMode::auto_interval_ms`]).
    pub slice_interval_ms: Option<u64>,
    pub randomize: bool,
    pub mode: SliceMode,
    pub seed: u64,
    /// Exchange fees of the first venue, for the taker benchmark.
    pub taker_fee: f64,
    pub maker_fee: f64,
    pub fee: FeeStamp,
    /// Adaptive Slice: slices sized and timed on the live book instead of the even schedule.
    pub adaptive: Option<AdaptiveSlice>,
    /// What is left when the time is up stays untraded instead of being taken.
    pub leave_rest: bool,
}

/// Adaptive Slice. Each slice is a share of what the book shows on the order's own side near
/// the mid, so the order never stands out in the queue; the next one comes sooner when the book
/// leans toward the price moving away from the order (bids outweighing asks for a buy) and later
/// when it leans the other way or the spread is wide. The duration still holds: a slice is never
/// smaller than what the even schedule would have released by now. A deep book does not turn
/// the TWAP into one order: a slice trades at most `pace_cap` times the even schedule's pace over
/// the gap before the next one.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AdaptiveSlice {
    /// a slice is at most this share of the size on the order's side within `depth_bps` of the mid
    pub depth_share: f64,
    pub depth_bps: f64,
    pub min_interval_ms: u64,
    pub max_interval_ms: u64,
    /// the most one slice may be worth, USD
    pub max_slice_usd: Option<f64>,
    /// a slice is at most this many times what the even schedule releases over its gap
    pub pace_cap: f64,
}

/// How far ahead of the even schedule's pace an adaptive slice may go, at most.
pub const PACE_CAP_MAX: f64 = 20.0;

impl Default for AdaptiveSlice {
    fn default() -> Self {
        AdaptiveSlice {
            depth_share: 0.25,
            depth_bps: 10.0,
            min_interval_ms: MIN_SLICE_INTERVAL_MS,
            max_interval_ms: 60_000,
            max_slice_usd: None,
            pace_cap: 4.0,
        }
    }
}

impl AdaptiveSlice {
    /// The settings within their limits, or why they cannot be used.
    pub fn checked(self) -> Result<AdaptiveSlice, String> {
        if !(self.depth_share > 0.0 && self.depth_share <= 1.0) {
            return Err("the depth share of a slice is above 0 and at most 1".into());
        }
        if !(self.depth_bps >= 1.0 && self.depth_bps <= 500.0) {
            return Err("the depth is read within 1 to 500 bps of the mid".into());
        }
        if self.min_interval_ms < MIN_SLICE_INTERVAL_MS
            || self.max_interval_ms < self.min_interval_ms
        {
            return Err(
                "slices are at least 5 s apart, and the longest gap is at least the shortest"
                    .into(),
            );
        }
        if self
            .max_slice_usd
            .is_some_and(|cap| !(cap >= MIN_SLICE_USD))
        {
            return Err(format!(
                "a slice may be capped at ${MIN_SLICE_USD:.2} or more"
            ));
        }
        if !(self.pace_cap >= 1.0 && self.pace_cap <= PACE_CAP_MAX) {
            return Err(format!(
                "a slice may run 1 to {PACE_CAP_MAX:.0} times the even pace"
            ));
        }
        Ok(self)
    }
}

/// An adaptive slice from a venue's book: its worth (before the lot grid and what is left) and the
/// wait before the next one. `base_interval_ms` is the even schedule's window, `pace_usd_per_ms`
/// its pace (the whole order's worth over the duration) and `behind_usd` how far the releases are
/// behind that schedule.
pub fn plan_adaptive(
    book: Option<&L2Book>,
    px: f64,
    is_buy: bool,
    adaptive: AdaptiveSlice,
    base_interval_ms: u64,
    pace_usd_per_ms: f64,
    behind_usd: f64,
) -> AdaptiveView {
    let (depth_usd, obi, spread_bps) = match book {
        Some(book) => {
            let mid = book.mid().unwrap_or(px);
            let side = if is_buy { &book.bids } else { &book.asks };
            let depth: f64 = side
                .iter()
                .map(|l| (to_f64(l.px), to_f64(l.sz)))
                .take_while(|(p, _)| {
                    mid > 0.0 && (p - mid).abs() / mid * 10_000.0 <= adaptive.depth_bps
                })
                .map(|(p, s)| p * s)
                .sum();
            (
                depth,
                crate::microstructure::weighted_obi(
                    &book.bids,
                    &book.asks,
                    crate::microstructure::OBI_LEVELS,
                    crate::microstructure::OBI_HALF_LIFE_BPS,
                ),
                book.spread_bps(),
            )
        }
        None => (0.0, None, None),
    };
    // hurry when the book leans toward the price leaving the order
    let urgency = obi
        .map_or(0.0, |o| if is_buy { o } else { -o })
        .clamp(-1.0, 1.0);
    let spread_penalty = spread_bps.map_or(0.0, |s| (s / 10.0).clamp(0.0, 2.0));
    let longest = adaptive.max_interval_ms.max(adaptive.min_interval_ms) as f64;
    let interval = (base_interval_ms as f64 * (1.0 - 0.5 * urgency) * (1.0 + 0.5 * spread_penalty))
        .clamp(adaptive.min_interval_ms as f64, longest) as u64;
    let mut usd = adaptive.depth_share * depth_usd * (1.0 + 0.5 * urgency);
    if let Some(cap) = adaptive.max_slice_usd {
        usd = usd.min(cap);
    }
    let paced = pace_usd_per_ms.is_finite() && pace_usd_per_ms > 0.0;
    let pace_capped = paced && usd > adaptive.pace_cap * pace_usd_per_ms * interval as f64;
    if pace_capped {
        usd = adaptive.pace_cap * pace_usd_per_ms * interval as f64;
    }
    // the duration holds: never less than the even schedule would have released by now
    let behind = if behind_usd.is_finite() {
        behind_usd.max(0.0)
    } else {
        0.0
    };
    let held_to_schedule = behind > usd;
    AdaptiveView {
        depth_usd,
        obi,
        spread_bps,
        urgency,
        slice_usd: usd.max(behind).max(MIN_SLICE_USD),
        interval_ms: interval,
        held_to_schedule,
        pace_capped: pace_capped && !held_to_schedule,
    }
}

/// What the last adaptive slice was sized and timed on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
pub struct AdaptiveView {
    /// size on the order's side within `depth_bps` of the mid, USD
    pub depth_usd: f64,
    pub obi: Option<f64>,
    pub spread_bps: Option<f64>,
    /// -1 (the book leans the order's way: no hurry) .. +1 (it leans toward the price leaving)
    pub urgency: f64,
    pub slice_usd: f64,
    pub interval_ms: u64,
    /// the slice was made larger to keep to the duration
    pub held_to_schedule: bool,
    /// the book would have taken more, the pace cap held the slice back
    pub pace_capped: bool,
}

/// How a size is cut into slices.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct SlicePlan {
    pub slices: u64,
    pub interval_ms: u64,
    pub duration_ms: u64,
}

/// The slicing of `total_usd` over `duration_ms`. Fewer slices than asked when the size is
/// small: every slice must be worth the exchange minimum.
pub fn plan_slices(
    total_usd: f64,
    duration_ms: u64,
    slice_interval_ms: Option<u64>,
) -> Result<SlicePlan, String> {
    if !(MIN_DURATION_MS..=MAX_DURATION_MS).contains(&duration_ms) {
        return Err("the duration must be between 1 minute and 24 hours".into());
    }
    if !(total_usd >= MIN_ORDER_NOTIONAL) || !total_usd.is_finite() {
        return Err("order must be worth at least $10".into());
    }
    let interval = match slice_interval_ms {
        Some(ms) if ms < MIN_SLICE_INTERVAL_MS => {
            return Err("the slice interval must be at least 5 seconds".into())
        }
        Some(ms) => ms.min(duration_ms),
        None => (duration_ms / AUTO_SLICES).clamp(AUTO_INTERVAL_MS.0, AUTO_INTERVAL_MS.1),
    };
    let by_time = duration_ms.div_ceil(interval).clamp(1, MAX_SLICES);
    let by_size = ((total_usd / MIN_SLICE_USD) as u64).max(1);
    let slices = by_time.min(by_size);
    Ok(SlicePlan {
        slices,
        interval_ms: duration_ms / slices,
        duration_ms,
    })
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct TwapSavings {
    /// net of every fee, the builder fee included
    pub saved_usd: f64,
    pub saved_bps: f64,
    pub price_saved_usd: f64,
    pub fee_saved_usd: f64,
    pub builder_fee_usd: f64,
    /// what taking each slice at its start would have cost, for the size filled
    pub benchmark_usd: f64,
    pub filled_usd: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TwapSnapshot {
    pub id: u32,
    /// the market the task was started on
    pub coin: String,
    pub is_buy: bool,
    pub total_sz: String,
    pub released_sz: String,
    pub filled_sz: String,
    pub filled_usd: f64,
    pub avg_px: Option<f64>,
    pub progress: f64,
    /// working | paused | catching up | closing | done | canceled | failed
    pub phase: &'static str,
    /// why the clock stands still: paused (stale data or the guard), guard (Price Guard),
    /// spread, no book
    pub pause_reason: Option<&'static str>,
    pub outcome: Option<ChaseOutcome>,
    pub reason: String,
    pub mode: SliceMode,
    pub randomize: bool,
    pub slices: u64,
    pub slices_released: u64,
    pub slice_interval_ms: u64,
    pub next_slice_in_ms: Option<u64>,
    pub duration_ms: u64,
    /// time the clock has run (pauses excluded)
    pub elapsed_ms: u64,
    pub max_spread_bps: Option<f64>,
    /// Adaptive Slice settings and what its last slice was sized on (`None`: the even schedule)
    pub adaptive: Option<AdaptiveSlice>,
    pub adaptive_last: Option<AdaptiveView>,
    pub savings: TwapSavings,
    pub router: RouterSnapshot,
    pub started_ms: u64,
    pub finished_ms: Option<u64>,
    pub events: Vec<EngineEvent>,
}

pub struct PassiveTwap {
    id: u32,
    cfg: TwapConfig,
    plan: SlicePlan,
    router: SmartRouter,
    coin: String,
    sz_decimals: u32,
    max_spread_bps: Option<f64>,
    /// time the schedule has run, pauses excluded
    elapsed_ms: u64,
    last_tick_ms: u64,
    released: Decimal,
    slices_released: u64,
    /// when the next slice is due, on the schedule's clock
    next_release_ms: u64,
    /// the catch-up of the current window has been asked for
    caught_up: bool,
    /// when what the current slice has not filled is taken (catch-up)
    catch_up_at_ms: u64,
    /// the time was up and what was left has been handed to the taker (`SliceMode::Carry`)
    final_take: bool,
    rng: u64,
    /// the venues' last books, for the benchmark of the next slice (one per venue)
    books: Vec<L2Book>,
    /// what the last adaptive slice was sized and timed on
    adaptive_last: Option<AdaptiveView>,
    /// benchmark of the slice being worked
    tracker: Option<SavingsTracker>,
    /// the slices before it
    saved: SavingsTotals,
    outcome: Option<ChaseOutcome>,
    reason: String,
    events: VecDeque<EngineEvent>,
    notes: Vec<(String, EngineEvent)>,
    started_ms: u64,
    finished_ms: Option<u64>,
}

impl PassiveTwap {
    /// `router_cfg` carries the quoting settings and the guards; its size and `keep_open` are
    /// set here. `ref_px` is the first venue's price now (it sizes the slices in dollars).
    pub fn new(
        id: u32,
        cfg: TwapConfig,
        mut router_cfg: RouterConfig,
        venues: Vec<RouterVenue>,
        sz_decimals: u32,
        ref_px: f64,
        now_ms: u64,
    ) -> Result<Self, String> {
        if !(ref_px > 0.0) || !ref_px.is_finite() {
            return Err("no price for this market yet".into());
        }
        if cfg.total_sz <= Decimal::ZERO {
            return Err("enter a size".into());
        }
        if to_f64(cfg.total_sz) * ref_px < MIN_WORK_USD {
            return Err(format!("a TWAP must be worth at least ${MIN_WORK_USD:.2}"));
        }
        let plan = plan_slices(
            to_f64(cfg.total_sz) * ref_px,
            cfg.duration_ms,
            cfg.slice_interval_ms
                .or(cfg.mode.auto_interval_ms(cfg.adaptive.is_some())),
        )?;
        let coin = venues
            .first()
            .map(|v| v.coin().to_string())
            .ok_or("a TWAP needs a market")?;
        router_cfg.total_sz = Decimal::ZERO;
        router_cfg.keep_open = true;
        if cfg.mode == SliceMode::Carry {
            // the Chase order's price: one tick inside the best price; the chase itself keeps it
            // from crossing, so with a spread of one tick this is the best price
            router_cfg.offset_ticks = router_cfg.offset_ticks.saturating_sub(1);
        }
        let max_spread_bps = router_cfg.max_spread_bps;
        let router = SmartRouter::new(id, router_cfg, venues, now_ms)?;
        let mut twap = PassiveTwap {
            id,
            rng: cfg.seed ^ (u64::from(id) << 32) ^ 0x7A3C_91E5_44D2_B60F,
            cfg,
            plan,
            router,
            coin,
            sz_decimals,
            max_spread_bps,
            elapsed_ms: 0,
            last_tick_ms: now_ms,
            released: Decimal::ZERO,
            slices_released: 0,
            next_release_ms: 0,
            caught_up: false,
            catch_up_at_ms: 0,
            final_take: false,
            books: Vec::new(),
            adaptive_last: None,
            tracker: None,
            saved: SavingsTotals::default(),
            outcome: None,
            reason: String::new(),
            events: VecDeque::new(),
            notes: Vec::new(),
            started_ms: now_ms,
            finished_ms: None,
        };
        let text = format!(
            "TWAP {} {} {} over {} min in {} slices",
            if twap.router.is_buy() { "BUY" } else { "SELL" },
            px::wire(twap.cfg.total_sz),
            twap.coin,
            twap.plan.duration_ms / 60_000,
            twap.plan.slices
        );
        twap.log(now_ms, "start", text);
        Ok(twap)
    }

    pub fn id(&self) -> u32 {
        self.id
    }

    pub fn coin(&self) -> &str {
        &self.coin
    }

    pub fn coins(&self) -> Vec<&str> {
        self.router.coins()
    }

    pub fn venues(&self) -> Vec<(u32, &str)> {
        self.router.venues()
    }

    pub fn is_terminal(&self) -> bool {
        self.outcome.is_some()
    }

    pub fn outcome(&self) -> Option<ChaseOutcome> {
        self.outcome
    }

    pub fn finished_ms(&self) -> Option<u64> {
        self.finished_ms
    }

    pub fn plan(&self) -> SlicePlan {
        self.plan
    }

    pub fn total_sz(&self) -> Decimal {
        self.cfg.total_sz
    }

    pub fn released(&self) -> Decimal {
        self.released
    }

    pub fn filled(&self) -> Decimal {
        self.router.filled()
    }

    pub fn elapsed_ms(&self) -> u64 {
        self.elapsed_ms
    }

    pub fn builder_lost_on_modify(&self) -> bool {
        self.router.builder_lost_on_modify()
    }

    /// See `MakerChase::use_cancel_replace`.
    pub fn use_cancel_replace(&mut self) {
        self.router.use_cancel_replace();
    }

    /// Savings of every slice so far against taking it at its start.
    pub fn savings_totals(&self) -> SavingsTotals {
        let mut totals = self.saved.clone();
        if let Some(tracker) = &self.tracker {
            totals.add(&tracker.snapshot());
        }
        totals
    }

    pub fn shield_parts(&self) -> Vec<ShieldStats> {
        self.router.shield_parts()
    }

    pub fn take_notes(&mut self) -> Vec<(String, EngineEvent)> {
        let mut notes = std::mem::take(&mut self.notes);
        notes.extend(self.router.take_notes());
        notes
    }

    pub fn claimed_cloids(&self) -> Vec<Cloid> {
        self.router.claimed_cloids()
    }

    pub fn resting_cloids(&self) -> Vec<Cloid> {
        self.router.resting_cloids()
    }

    pub fn on_book(&mut self, book: &L2Book, now_ms: u64) -> Vec<ExecCmd> {
        match self.books.iter_mut().find(|b| b.coin == book.coin) {
            Some(known) => *known = book.clone(),
            None if self.router.coins().contains(&book.coin.as_str()) => {
                self.books.push(book.clone())
            }
            None => {}
        }
        let mut out = self.router.on_book(book, now_ms);
        out.extend(self.step(now_ms));
        out
    }

    /// Clock tick: this is what moves the schedule.
    pub fn on_tick(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let passed = now_ms
            .saturating_sub(self.last_tick_ms)
            .min(MAX_CLOCK_STEP_MS);
        self.last_tick_ms = now_ms;
        if self.outcome.is_none() && !self.router.is_blocked() {
            self.elapsed_ms += passed;
        }
        let mut out = self.router.on_tick(now_ms);
        out.extend(self.step(now_ms));
        out
    }

    pub fn on_ctx(&mut self, coin: &str, oracle_px: f64, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = self.router.on_ctx(coin, oracle_px, now_ms);
        out.extend(self.step(now_ms));
        out
    }

    pub fn on_trade(&mut self, trade: &Trade, now_ms: u64) {
        self.router.on_trade(trade, now_ms);
    }

    pub fn on_exec_result(
        &mut self,
        req_id: u64,
        result: ExecResult,
        timing: Timing,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        let mut out = self.router.on_exec_result(req_id, result, timing, now_ms);
        out.extend(self.step(now_ms));
        out
    }

    pub fn on_fill(&mut self, fill: &Fill, now_ms: u64) -> Vec<ExecCmd> {
        let before = self.router.fills();
        let mut out = self.router.on_fill(fill, now_ms);
        if self.router.fills() > before {
            if let Some(tracker) = self.tracker.as_mut() {
                let (price, size) = (to_f64(fill.px), to_f64(fill.sz));
                // An unreported fee is estimated from the schedule; the tracker itself assumes
                // a maker fill, so a taker fill gets its own estimate.
                let (fee, builder) = match fill.fee {
                    Some(fee) => (Some(fee), fill.builder_fee),
                    None if fill.crossed => {
                        let builder = price * size * self.cfg.fee.rate();
                        (
                            Some(price * size * self.cfg.taker_fee + builder),
                            Some(builder),
                        )
                    }
                    None => (None, None),
                };
                tracker.on_fill(price, size, fee, builder);
            }
        }
        out.extend(self.step(now_ms));
        out
    }

    pub fn on_order_gone(&mut self, cloid: Cloid, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = self.router.on_order_gone(cloid, now_ms);
        out.extend(self.step(now_ms));
        out
    }

    pub fn on_order_final(&mut self, cloid: &Cloid, filled: Decimal, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = self.router.on_order_final(cloid, filled, now_ms);
        out.extend(self.step(now_ms));
        out
    }

    /// See `SmartRouter::unknown_orders`.
    pub fn unknown_orders(&self) -> Vec<Cloid> {
        self.router.unknown_orders()
    }

    pub fn on_order_open(&mut self, cloid: &Cloid, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = self.router.on_order_open(cloid, now_ms);
        out.extend(self.step(now_ms));
        out
    }

    /// The host pauses or resumes one market (stale data, the HIP-3 guard).
    pub fn set_paused(&mut self, coin: &str, paused: bool, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = self.router.set_paused(coin, paused, now_ms);
        out.extend(self.step(now_ms));
        out
    }

    pub fn cancel(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = self.router.cancel(now_ms);
        out.extend(self.step(now_ms));
        out
    }

    fn next_random(&mut self) -> f64 {
        (splitmix64(&mut self.rng) >> 11) as f64 / (1u64 << 53) as f64
    }

    /// A price to value sizes at: the first venue's mid, or the best quotes of the others.
    fn ref_px(&self) -> Option<f64> {
        let (bid, ask) = self.router.first_quote().or_else(|| self.router.touch())?;
        Some((to_f64(bid) + to_f64(ask)) / 2.0)
    }

    /// The smallest slice the exchange takes, whatever one lot is worth.
    fn min_slice_sz(&self, px: f64) -> Decimal {
        px::round_sz(
            px::from_f64(MIN_ORDER_NOTIONAL * 1.05 / px),
            self.sz_decimals,
        ) + px::lot(self.sz_decimals)
    }

    /// Size of the slice to release now: an equal share of what is left, varied by the size
    /// jitter, never below the minimum and never leaving a tail too small for a slice.
    fn next_slice_sz(&mut self, px: f64) -> Decimal {
        let min = self.min_slice_sz(px);
        let left = self.cfg.total_sz - self.released;
        let slices_left = self.plan.slices.saturating_sub(self.slices_released).max(1);
        if slices_left == 1 {
            return left;
        }
        let jitter = if self.cfg.randomize {
            1.0 - SIZE_JITTER + 2.0 * SIZE_JITTER * self.next_random()
        } else {
            1.0
        };
        let even = to_f64(left) / slices_left as f64;
        let mut sz = px::round_sz(px::from_f64(even * jitter), self.sz_decimals);
        sz = sz.max(min).min(left);
        if to_f64(left - sz) * px < MIN_ORDER_NOTIONAL * 1.05 {
            sz = left;
        }
        sz
    }

    /// The size of an adaptive slice and the wait before the next one, from the live book.
    fn adaptive_plan(&mut self, px: f64, adaptive: AdaptiveSlice) -> (Decimal, u64) {
        let left = self.cfg.total_sz - self.released;
        let schedule = to_f64(self.cfg.total_sz)
            * (self.elapsed_ms as f64 / self.plan.duration_ms.max(1) as f64).min(1.0);
        let behind_usd = (schedule - to_f64(self.released)).max(0.0) * px;
        let book = self
            .router
            .working_coins()
            .into_iter()
            .find_map(|coin| self.books.iter().find(|b| b.coin == coin));
        let pace_usd_per_ms = to_f64(self.cfg.total_sz) * px / self.plan.duration_ms.max(1) as f64;
        let mut view = plan_adaptive(
            book,
            px,
            self.router.is_buy(),
            adaptive,
            self.plan.interval_ms,
            pace_usd_per_ms,
            behind_usd,
        );
        if self.cfg.randomize {
            let longest = adaptive.max_interval_ms.max(adaptive.min_interval_ms) as f64;
            let jitter = 1.0 + (2.0 * self.next_random() - 1.0) * INTERVAL_JITTER;
            view.interval_ms = (view.interval_ms as f64 * jitter)
                .clamp(adaptive.min_interval_ms as f64, longest)
                as u64;
        }
        let mut sz = px::round_sz(px::from_f64(view.slice_usd / px), self.sz_decimals);
        if to_f64(sz) * px < MIN_ORDER_NOTIONAL * 1.05 {
            sz = self.min_slice_sz(px);
        }
        sz = sz.min(left);
        if to_f64(left - sz) * px < MIN_ORDER_NOTIONAL * 1.05 {
            sz = left;
        }
        view.slice_usd = to_f64(sz) * px;
        let wait = view.interval_ms;
        self.adaptive_last = Some(view);
        (sz, wait)
    }

    fn release(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let Some(px) = self.ref_px() else {
            return Vec::new();
        };
        let (sz, adaptive_wait) = match self.cfg.adaptive {
            Some(adaptive) => {
                let (sz, wait) = self.adaptive_plan(px, adaptive);
                (sz, Some(wait))
            }
            None => (self.next_slice_sz(px), None),
        };
        self.released = (self.released + sz).min(self.cfg.total_sz);
        self.slices_released += 1;
        self.caught_up = false;
        self.next_release_ms = match adaptive_wait {
            Some(wait) => self.elapsed_ms + wait,
            None => {
                // the next release, on the grid of windows, moved by the interval jitter
                let jitter = if self.cfg.randomize {
                    (2.0 * self.next_random() - 1.0) * INTERVAL_JITTER
                } else {
                    0.0
                };
                let nominal = self.slices_released * self.plan.interval_ms;
                (nominal as f64 + jitter * self.plan.interval_ms as f64).max(0.0) as u64
            }
        };
        // Catch-up: what this slice has not filled is taken at 80 % of its own time, which is its
        // window of the even schedule, or the wait the live book gave it (what is left of the
        // duration, when that is shorter).
        let (from, time) = match adaptive_wait {
            Some(wait) => (
                self.elapsed_ms,
                wait.min(self.plan.duration_ms.saturating_sub(self.elapsed_ms)),
            ),
            None => (
                (self.slices_released - 1) * self.plan.interval_ms,
                self.plan.interval_ms,
            ),
        };
        self.catch_up_at_ms = from + (time as f64 * CATCH_UP_AT) as u64;
        // The benchmark of this slice. Without a book to take it from, the last one stays.
        let live = self
            .router
            .working_coins()
            .into_iter()
            .find_map(|coin| self.books.iter().find(|b| b.coin == coin));
        let fresh = live.and_then(|book| {
            SavingsTracker::new(
                self.router.is_buy(),
                sz,
                book,
                self.cfg.taker_fee,
                self.cfg.maker_fee,
                self.cfg.fee,
            )
        });
        if let Some(tracker) = fresh {
            if let Some(old) = self.tracker.replace(tracker) {
                self.saved.add(&old.snapshot());
            }
        }
        let text = match (&self.adaptive_last, adaptive_wait) {
            (Some(view), Some(wait)) => format!(
                "slice {}: {} released ({} of {}), {:.0}% of ${:.0} shown near the mid, urgency {:+.2}{}, next in {} s",
                self.slices_released,
                px::wire(sz),
                px::wire(self.released),
                px::wire(self.cfg.total_sz),
                self.cfg.adaptive.map_or(0.0, |a| a.depth_share * 100.0),
                view.depth_usd,
                view.urgency,
                if view.held_to_schedule {
                    ", raised to keep the duration"
                } else if view.pace_capped {
                    ", held to the pace cap"
                } else {
                    ""
                },
                wait / 1_000
            ),
            _ => format!(
                "slice {}/{}: {} released ({} of {})",
                self.slices_released,
                self.plan.slices,
                px::wire(sz),
                px::wire(self.released),
                px::wire(self.cfg.total_sz)
            ),
        };
        self.log(now_ms, "slice", text);
        self.router.re_anchor();
        self.router.set_budget(self.released, now_ms).1
    }

    fn step(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = Vec::new();
        if self.outcome.is_some() {
            return out;
        }
        if let Some(outcome) = self.router.outcome() {
            self.finish(outcome, self.router.reason().to_string(), now_ms);
            return out;
        }
        if self.router.is_blocked() {
            // every venue's chase failed: nothing will ever work again
            if self.router.all_failed() {
                let reason = self
                    .router
                    .failure()
                    .unwrap_or_else(|| "every venue failed".into());
                out.extend(self.router.close(ChaseOutcome::Failed, reason, now_ms));
            } else if self.released >= self.cfg.total_sz {
                // everything is released: if it is also filled, a blocked market is no reason to wait
                out.extend(self.finish_if_filled(now_ms));
            }
            return out;
        }
        if self.router.is_closing() {
            return out;
        }
        if self.released < self.cfg.total_sz && self.elapsed_ms >= self.next_release_ms {
            out.extend(self.release(now_ms));
        }
        if self.cfg.mode == SliceMode::CatchUp
            && !self.caught_up
            && self.slices_released > 0
            && self.elapsed_ms >= self.catch_up_at_ms
        {
            self.caught_up = true;
            let behind = self.released - self.router.filled_bound();
            if behind > Decimal::ZERO {
                out.extend(self.router.catch_up(behind, now_ms));
            }
        }
        out.extend(self.finish_if_done(now_ms));
        out
    }

    /// Done when everything is released and filled.
    fn finish_if_filled(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let filled = self.router.filled_bound();
        let open = (self.cfg.total_sz - filled).max(Decimal::ZERO);
        let dust = self
            .ref_px()
            .is_some_and(|px| to_f64(open) * px < MIN_WORK_USD);
        if self.router.is_catching_up()
            || !(self.released >= self.cfg.total_sz && dust && self.router.is_quiet())
            || filled.is_zero()
        {
            return Vec::new();
        }
        let reason = if open.is_zero() {
            "filled".to_string()
        } else {
            format!(
                "filled: the remaining {} is too small to trade (the exchange's minimum is $10)",
                px::wire(open)
            )
        };
        self.router.close(ChaseOutcome::Done, reason, now_ms)
    }

    /// Done when everything released is filled, or when the time is up.
    fn finish_if_done(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if self.router.is_catching_up() {
            return Vec::new();
        }
        let filled = self.router.filled_bound();
        let open = (self.cfg.total_sz - filled).max(Decimal::ZERO);
        // below what the router still hands to a venue
        let dust = self
            .ref_px()
            .is_some_and(|px| to_f64(open) * px < MIN_WORK_USD);
        if self.released >= self.cfg.total_sz && dust && self.router.is_quiet() {
            if filled.is_zero() {
                return self.router.close(ChaseOutcome::Failed, "nothing was placed: the size is too small to trade (the exchange's minimum is $10)".into(), now_ms);
            }
            let reason = if open.is_zero() {
                "filled".to_string()
            } else {
                format!("filled: the remaining {} is too small to trade (the exchange's minimum is $10)", px::wire(open))
            };
            return self.router.close(ChaseOutcome::Done, reason, now_ms);
        }
        if self.elapsed_ms >= self.plan.duration_ms {
            if self.cfg.mode == SliceMode::Carry
                && !self.cfg.leave_rest
                && !self.final_take
                && !dust
            {
                self.final_take = true;
                self.released = self.cfg.total_sz;
                let mut out = self.router.take_rest(self.released, now_ms);
                if self.router.is_catching_up() {
                    self.log(
                        now_ms,
                        "take",
                        format!("time is up: taking the {} left", px::wire(open)),
                    );
                    return out;
                }
                // nothing can be taken within the limits: what is left stays unfilled
                out.extend(self.finish_if_done(now_ms));
                return out;
            }
            let reason = format!(
                "time is up: {} of {} filled",
                px::wire(filled),
                px::wire(self.cfg.total_sz)
            );
            let outcome = if filled.is_zero() {
                ChaseOutcome::Canceled
            } else {
                ChaseOutcome::Done
            };
            return self.router.close(outcome, reason, now_ms);
        }
        Vec::new()
    }

    fn finish(&mut self, outcome: ChaseOutcome, reason: String, now_ms: u64) {
        self.outcome = Some(outcome);
        self.reason = reason.clone();
        self.finished_ms = Some(now_ms);
        let kind = match outcome {
            ChaseOutcome::Done => "done",
            ChaseOutcome::Canceled => "canceled",
            ChaseOutcome::Failed => "failed",
        };
        self.log(now_ms, kind, reason);
    }

    fn log(&mut self, t_ms: u64, kind: &'static str, text: String) {
        if self.events.len() >= MAX_EVENTS {
            self.events.pop_front();
        }
        let event = EngineEvent {
            t_ms,
            kind,
            text,
            timing: Timing::default(),
        };
        if kind == "slice" {
            self.notes.push((self.coin.clone(), event.clone()));
        }
        self.events.push_back(event);
    }

    pub fn savings(&self) -> TwapSavings {
        let totals = self.savings_totals();
        TwapSavings {
            saved_usd: totals.saved_usd,
            saved_bps: if totals.benchmark_usd > 0.0 {
                totals.saved_usd / totals.benchmark_usd * 10_000.0
            } else {
                0.0
            },
            price_saved_usd: totals.price_saved_usd,
            fee_saved_usd: totals.fee_saved_usd,
            builder_fee_usd: totals.builder_fee_usd,
            benchmark_usd: totals.benchmark_usd,
            filled_usd: totals.filled_usd,
        }
    }

    /// The benchmark of the slice being worked (for tests and the desk).
    pub fn slice_benchmark(&self) -> Option<SavingsSnapshot> {
        self.tracker.as_ref().map(SavingsTracker::snapshot)
    }

    pub fn snapshot(&self) -> TwapSnapshot {
        let router = self.router.snapshot();
        let filled = self.router.filled();
        let total = to_f64(self.cfg.total_sz);
        let blocked = self
            .outcome
            .is_none()
            .then(|| self.router.blocked_reason())
            .flatten();
        let phase = match (self.outcome, blocked) {
            (None, Some(_)) if router.phase == "working" || router.phase == "paused" => "paused",
            _ => router.phase,
        };
        let waiting = self.outcome.is_none() && self.released < self.cfg.total_sz;
        TwapSnapshot {
            id: self.id,
            coin: self.coin.clone(),
            is_buy: self.router.is_buy(),
            total_sz: px::wire(self.cfg.total_sz),
            released_sz: px::wire(self.released),
            filled_sz: px::wire(filled),
            filled_usd: router.filled_usd,
            avg_px: router.avg_px,
            progress: if total > 0.0 {
                (to_f64(filled) / total).min(1.0)
            } else {
                0.0
            },
            phase,
            pause_reason: blocked,
            outcome: self.outcome,
            reason: self.reason.clone(),
            mode: self.cfg.mode,
            randomize: self.cfg.randomize,
            slices: self.plan.slices,
            slices_released: self.slices_released,
            slice_interval_ms: self.plan.interval_ms,
            next_slice_in_ms: waiting.then(|| self.next_release_ms.saturating_sub(self.elapsed_ms)),
            duration_ms: self.plan.duration_ms,
            elapsed_ms: self.elapsed_ms,
            max_spread_bps: self.max_spread_bps,
            adaptive: self.cfg.adaptive,
            adaptive_last: self.adaptive_last,
            savings: self.savings(),
            router,
            started_ms: self.started_ms,
            finished_ms: self.finished_ms,
            events: self.events.iter().rev().take(80).cloned().collect(),
        }
    }
}

crate::routed_task!(PassiveTwap);

#[cfg(test)]
#[path = "passive_twap_tests.rs"]
mod tests;
