// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Smart Router: works one passive order on up to three listings of the same contract (HIP-3
//! deployers), or on a single market for an owner that feeds it size over time (the Passive TWAP).
//!
//! Each venue gets a standing Smart Maker ([`MakerChase`]) and a share of the size. The router
//! only moves shares around; the chases do the quoting.
//!
//! * One budget. For every venue the router keeps `held`: the most that venue can still end up
//!   filled, i.e. its share, or more while a larger order of it may still rest (a shrink not yet
//!   confirmed, an over-fill). The sum of `held` never exceeds the budget when a share is
//!   handed out, so the venues together cannot fill more than the order. A share is taken back
//!   first and given to another venue only once its chase confirms nothing more of it rests.
//! * A venue that cannot work (stale data or the guard paused it, its market is beyond the price
//!   limit, its chase failed) gives its unfilled share back and the healthy venues take it; the
//!   task goes on.
//! * A venue that filled its share while another still has a lot left takes half of what that one
//!   has left, at most every few seconds.
//! * No share is left below the exchange's $10 minimum: such a remainder goes to a venue that can
//!   trade it.
//! * Catch-up ([`SmartRouter::catch_up`]): pulls the passive orders, waits until every venue's
//!   fills are known, then takes what is left of the requested amount with IOC orders within the
//!   price limit, and goes back to quoting.
//!
//! Sizes are in contracts. The venues are listings of one contract (see [`crate::venue::Route`]),
//! so their sizes add up.

use crate::maker_chase::{
    ChaseConfig, ChaseOutcome, ChaseSnapshot, MakerChase, RepriceMode, ShieldConfig, ShieldStats,
};
use crate::savings::SavingsSnapshot;
use crate::venue::RouteLeg;
use crate::{
    make_cloid, parse_cloid, BoundedSet, Cloid, EngineEvent, ExecCmd, ExecResult, Fill, MarketSpec,
    RejectKind, Tif, Timing, MIN_ORDER_NOTIONAL,
};
use hl_core::book::L2Book;
use hl_core::builder::FeeStamp;
use hl_core::px::{self, to_f64, Round};
use hl_core::ws::Trade;
use rust_decimal::Decimal;
use serde::Serialize;
use std::collections::VecDeque;

/// Client-order-id leg tag of the catch-up IOC orders (the chases use 0).
pub const LEG_TAKER: u8 = 3;
pub const MAX_VENUES: usize = 3;
/// Request ids: each venue's chase gets its own range, the IOC orders one above them all.
const REQ_STRIDE: u64 = 1 << 40;
const IOC_REQ_BASE: u64 = 1 << 60;
/// The first shares wait this long for every venue's book.
const ALLOC_GRACE_MS: u64 = 2_000;
/// Shares move between working venues at most this often.
const REBALANCE_MS: u64 = 5_000;
/// An IOC with no answer and no word of the exchange for this long is said to the person. Its size
/// stays reserved for as long as it takes: an order that takes liquidity has most likely filled, and
/// when the connection was down the fills of that time are late together with the answer.
const IOC_DOUBT_MS: u64 = 15_000;
/// Fills an IOC's answer reported are awaited this long, then counted anyway.
const IOC_FILLS_WAIT_MS: u64 = 5_000;
const IOC_RETRY_MS: u64 = 1_000;
const MAX_CATCH_UP_IOCS: u32 = 3;
/// The last take of a task has no later window to finish in.
const MAX_LAST_TAKE_IOCS: u32 = 10;
/// The waits for an IOC's fills advance by at most this per step, however far the clock moved.
const MAX_CLOCK_STEP_MS: u64 = 1_000;
/// A share is worth working from here: the $10 minimum plus room for the lot rounding. What is
/// left of a task below this is not handed out any more, so it is also where a task counts as
/// filled.
pub const MIN_WORK_USD: f64 = MIN_ORDER_NOTIONAL * 1.05;
/// A resting order is not re-posted for less than this; smaller amounts wait in the budget.
const MIN_ADD_USD: f64 = 2.0;
/// A venue whose market was beyond a guard takes size again after this long within it.
const REENTRY_MS: u64 = 1_000;
const MAX_EVENTS: usize = 200;
const SETTLED_IOCS: usize = 8;
/// Events of each venue's chase in a snapshot.
const LEG_EVENTS: usize = 20;
const RECENT_TIDS: usize = 1_024;

/// One venue of a router: the market, its fee stamp and the engine id its orders carry (the
/// host keys the venue's exchange stop by it).
#[derive(Debug, Clone, PartialEq)]
pub struct RouterVenue {
    id: u32,
    spec: MarketSpec,
    fee: FeeStamp,
    weight: f64,
}

impl RouterVenue {
    /// `leg` comes from a [`crate::venue::Route`]; `spec` must be that leg's market. Routing is for
    /// perps (deployers of one contract): a spot market is refused.
    pub fn new(leg: &RouteLeg, id: u32, spec: MarketSpec, fee: FeeStamp) -> Result<Self, String> {
        crate::refuse_spot(&spec, "routing across venues")?;
        if spec.coin != leg.coin() {
            return Err(format!(
                "venue {} does not match the route's {}",
                spec.coin,
                leg.coin()
            ));
        }
        let weight = leg.weight();
        if !(weight > 0.0 && weight.is_finite()) {
            return Err(format!("venue {} has no share of the order", spec.coin));
        }
        Ok(RouterVenue {
            id,
            spec,
            fee,
            weight,
        })
    }

    pub fn id(&self) -> u32 {
        self.id
    }

    pub fn coin(&self) -> &str {
        &self.spec.coin
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct RouterConfig {
    pub is_buy: bool,
    /// The size to work now. An owner raises it later with [`SmartRouter::set_budget`].
    pub total_sz: Decimal,
    pub offset_ticks: i32,
    pub max_chase_bps: f64,
    /// Price Guard: a cap for a buy, a floor for a sell. Nothing rests or takes beyond it.
    pub price_limit: Option<Decimal>,
    /// The other side of the corridor: below it a buy waits, above it a sell does.
    pub far_limit: Option<Decimal>,
    pub min_requote_ms: u64,
    pub reprice_mode: RepriceMode,
    pub shield: ShieldConfig,
    pub await_order_final: bool,
    /// The venues' books show the desk's own resting orders (see [`ChaseConfig::own_in_book`]):
    /// live. Off in paper.
    pub own_in_book: bool,
    /// Strict Zero-Overfill for every venue's chase (see [`ChaseConfig::zero_overfill`]).
    pub zero_overfill: bool,
    pub seed: u64,
    /// A venue whose spread is wider than this gets no size until it narrows.
    pub max_spread_bps: Option<f64>,
    /// How far through the touch a catch-up IOC may pay, in bps.
    pub catch_up_slippage_bps: f64,
    /// Owned by an engine that feeds it size: a filled budget is not the end of the task.
    pub keep_open: bool,
    /// Every order of the task may only close (one venue: the position is on one market).
    pub reduce_only: bool,
}

impl RouterConfig {
    pub fn new(is_buy: bool, total_sz: Decimal) -> Self {
        RouterConfig {
            is_buy,
            total_sz,
            offset_ticks: 0,
            max_chase_bps: 50.0,
            price_limit: None,
            far_limit: None,
            min_requote_ms: 200,
            reprice_mode: RepriceMode::Modify,
            shield: ShieldConfig::default(),
            await_order_final: false,
            own_in_book: true,
            zero_overfill: false,
            seed: 0,
            max_spread_bps: None,
            catch_up_slippage_bps: 10.0,
            keep_open: false,
            reduce_only: false,
        }
    }
}

/// A catch-up IOC: in flight, or answered and waiting for its fills.
#[derive(Debug, Clone)]
struct Ioc {
    req_id: u64,
    cloid: Cloid,
    sz: Decimal,
    sent_ms: u64,
    answered_ms: Option<u64>,
    /// its answer was lost, or none came in [`IOC_DOUBT_MS`]: the host asks the exchange about it
    lost: bool,
    /// the person was told that nothing is known of it
    told: bool,
    /// what the exchange said it filled (`None`: no answer yet, or the answer was lost)
    expected: Option<Decimal>,
    seen: Decimal,
}

impl Ioc {
    /// The most it can have filled as far as is known.
    fn bound(&self) -> Decimal {
        self.expected.unwrap_or(self.sz).max(self.seen)
    }
}

struct Leg {
    venue: RouterVenue,
    chase: MakerChase,
    /// This venue's share of the passive size (what its chase is asked to fill in total).
    cap: Decimal,
    /// The most this venue's chase can still end up filled (see the module notes).
    held: Decimal,
    /// IOC fills of this venue, settled.
    taker_filled: Decimal,
    ioc: Option<Ioc>,
    /// (client id, size counted, size seen) of the last settled IOCs, for their late fills
    settled: VecDeque<(Cloid, Decimal, Decimal)>,
    /// the host paused this market (stale data, the HIP-3 guard)
    paused: bool,
    /// what the chase was last told
    chase_paused: bool,
    bid: Option<Decimal>,
    ask: Option<Decimal>,
    /// the chase failed: this venue takes no more size
    dead: Option<String>,
    /// when part of its share was last taken for another venue
    reduced_ms: u64,
    /// when its market was last beyond the price limit or the spread guard
    inactive_ms: u64,
    fill_notional: f64,
}

impl Leg {
    fn cap(&self) -> Decimal {
        self.cap
    }

    fn maker_filled(&self) -> Decimal {
        self.chase.filled_bound()
    }

    fn taker_bound(&self) -> Decimal {
        self.taker_filled + self.ioc.as_ref().map_or(Decimal::ZERO, Ioc::bound)
    }

    fn filled_bound(&self) -> Decimal {
        self.maker_filled() + self.taker_bound()
    }

    fn held_total(&self) -> Decimal {
        self.held + self.taker_bound()
    }

    /// Unfilled part of its share.
    fn remaining(&self) -> Decimal {
        (self.cap() - self.maker_filled()).max(Decimal::ZERO)
    }

    fn lot(&self) -> Decimal {
        px::lot(self.venue.spec.sz_decimals)
    }

    fn mid(&self) -> Option<f64> {
        Some((to_f64(self.bid?) + to_f64(self.ask?)) / 2.0)
    }

    /// Nothing of it rests or is in flight, and its fills are known.
    fn quiet(&self) -> bool {
        self.ioc.is_none()
            && (self.dead.is_some()
                || self
                    .chase
                    .committed_sz()
                    .is_some_and(|c| c <= self.maker_filled()))
    }
}

#[derive(Debug, Clone, Copy)]
struct CatchUp {
    /// what the IOC orders had taken when the catch-up could first be measured
    base: Option<Decimal>,
    /// the most it may take in total, as asked
    cap: Decimal,
    iocs: u32,
    retry_at: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct RouterStats {
    /// times a share moved from one venue to another
    pub reallocations: u32,
    pub catch_ups: u32,
    pub iocs_sent: u32,
    pub fills: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RouterLegSnapshot {
    /// engine id of this venue's orders (and of its exchange stop)
    pub id: u32,
    pub coin: String,
    pub share_sz: String,
    pub filled_sz: String,
    pub taker_sz: String,
    /// working | paused | guard | spread | no book | failed, and closed once the task is over
    pub state: &'static str,
    pub message: String,
    pub chase: ChaseSnapshot,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RouterSnapshot {
    pub id: u32,
    pub is_buy: bool,
    /// the venues' markets, the first one first
    pub coins: Vec<String>,
    pub split: bool,
    pub total_sz: String,
    pub filled_sz: String,
    pub filled_usd: f64,
    pub avg_px: Option<f64>,
    pub progress: f64,
    /// working | paused | catching up | closing | done | canceled | failed
    pub phase: &'static str,
    pub outcome: Option<ChaseOutcome>,
    pub reason: String,
    pub price_limit: Option<String>,
    pub legs: Vec<RouterLegSnapshot>,
    pub stats: RouterStats,
    pub started_ms: u64,
    pub finished_ms: Option<u64>,
    pub events: Vec<EngineEvent>,
}

pub struct SmartRouter {
    id: u32,
    cfg: RouterConfig,
    legs: Vec<Leg>,
    budget: Decimal,
    /// the owner holds every venue (a TWAP between slices of a paused schedule)
    hold: bool,
    closing: Option<(ChaseOutcome, String)>,
    outcome: Option<ChaseOutcome>,
    reason: String,
    catch_up: Option<CatchUp>,
    /// the catch-up is the owner's last act (see `take_rest`)
    last_take: bool,
    last_rebalance_ms: u64,
    /// the time of the last step (to tell a clock that jumped forward)
    seen_ms: u64,
    next_ioc_req: u64,
    ioc_seq: u64,
    taker_tids: BoundedSet<u64>,
    fill_notional: f64,
    stats: RouterStats,
    events: VecDeque<EngineEvent>,
    /// (market, event) for the host's execution log
    notes: Vec<(String, EngineEvent)>,
    started_ms: u64,
    finished_ms: Option<u64>,
}

impl SmartRouter {
    pub fn new(
        id: u32,
        cfg: RouterConfig,
        venues: Vec<RouterVenue>,
        now_ms: u64,
    ) -> Result<Self, String> {
        if venues.is_empty() || venues.len() > MAX_VENUES {
            return Err(format!("a router works 1 to {MAX_VENUES} venues"));
        }
        for (i, venue) in venues.iter().enumerate() {
            if venues[..i]
                .iter()
                .any(|v| v.id == venue.id || v.spec.coin == venue.spec.coin)
            {
                return Err(format!("venue {} is listed twice", venue.spec.coin));
            }
        }
        if cfg.total_sz < Decimal::ZERO {
            return Err("the size cannot be negative".into());
        }
        let legs = venues
            .into_iter()
            .enumerate()
            .map(|(i, venue)| {
                let mut chase_cfg =
                    ChaseConfig::new(venue.spec.coin.clone(), cfg.is_buy, Decimal::ZERO);
                chase_cfg.offset_ticks = cfg.offset_ticks;
                chase_cfg.max_chase_bps = cfg.max_chase_bps;
                chase_cfg.price_limit = cfg.price_limit;
                chase_cfg.min_requote_ms = cfg.min_requote_ms;
                chase_cfg.reprice_mode = cfg.reprice_mode;
                chase_cfg.shield = cfg.shield.clone();
                chase_cfg.await_order_final = cfg.await_order_final;
                chase_cfg.own_in_book = cfg.own_in_book;
                chase_cfg.zero_overfill = cfg.zero_overfill;
                chase_cfg.reduce_only = cfg.reduce_only;
                chase_cfg.fee = venue.fee;
                chase_cfg.seed = cfg.seed ^ (i as u64) << 20;
                chase_cfg.standing = true;
                let chase = MakerChase::new(venue.id, chase_cfg, venue.spec.clone(), now_ms)
                    .with_req_base((i as u64 + 1) * REQ_STRIDE);
                Leg {
                    venue,
                    chase,
                    cap: Decimal::ZERO,
                    held: Decimal::ZERO,
                    taker_filled: Decimal::ZERO,
                    ioc: None,
                    settled: VecDeque::new(),
                    paused: false,
                    chase_paused: false,
                    bid: None,
                    ask: None,
                    dead: None,
                    reduced_ms: 0,
                    inactive_ms: 0,
                    fill_notional: 0.0,
                }
            })
            .collect();
        let mut router = SmartRouter {
            id,
            budget: cfg.total_sz,
            cfg,
            legs,
            hold: false,
            closing: None,
            outcome: None,
            reason: String::new(),
            catch_up: None,
            last_take: false,
            last_rebalance_ms: now_ms,
            seen_ms: now_ms,
            next_ioc_req: IOC_REQ_BASE,
            ioc_seq: 0,
            taker_tids: BoundedSet::new(RECENT_TIDS),
            fill_notional: 0.0,
            stats: RouterStats::default(),
            events: VecDeque::new(),
            notes: Vec::new(),
            started_ms: now_ms,
            finished_ms: None,
        };
        let side = if router.cfg.is_buy { "BUY" } else { "SELL" };
        let coins: Vec<&str> = router.legs.iter().map(|l| l.venue.coin()).collect();
        let text = format!(
            "start {side} {} on {}",
            px::wire(router.budget),
            coins.join(" + ")
        );
        router.log(now_ms, "start", text);
        Ok(router)
    }

    pub fn id(&self) -> u32 {
        self.id
    }

    pub fn is_buy(&self) -> bool {
        self.cfg.is_buy
    }

    pub fn coins(&self) -> Vec<&str> {
        self.legs.iter().map(|l| l.venue.coin()).collect()
    }

    /// (engine id, market) of every venue.
    pub fn venues(&self) -> Vec<(u32, &str)> {
        self.legs
            .iter()
            .map(|l| (l.venue.id, l.venue.coin()))
            .collect()
    }

    pub fn is_split(&self) -> bool {
        self.legs.len() > 1
    }

    pub fn is_terminal(&self) -> bool {
        self.outcome.is_some()
    }

    pub fn outcome(&self) -> Option<ChaseOutcome> {
        self.outcome
    }

    pub fn reason(&self) -> &str {
        &self.reason
    }

    pub fn finished_ms(&self) -> Option<u64> {
        self.finished_ms
    }

    pub fn budget(&self) -> Decimal {
        self.budget
    }

    /// Fills seen on every venue.
    pub fn filled(&self) -> Decimal {
        self.legs
            .iter()
            .map(|l| {
                l.chase.filled() + l.taker_filled + l.ioc.as_ref().map_or(Decimal::ZERO, |i| i.seen)
            })
            .sum()
    }

    /// Fills seen plus fills the exchange reported that have not arrived yet.
    pub fn filled_bound(&self) -> Decimal {
        self.legs.iter().map(Leg::filled_bound).sum()
    }

    /// The most the venues can still end up filled with what they have on the exchange.
    pub fn held(&self) -> Decimal {
        self.legs.iter().map(Leg::held_total).sum()
    }

    pub fn fills(&self) -> u32 {
        self.stats.fills
    }

    /// Nothing rests or is in flight on any venue, and every fill is known.
    pub fn is_quiet(&self) -> bool {
        self.legs.iter().all(Leg::quiet)
    }

    pub fn is_closing(&self) -> bool {
        self.closing.is_some()
    }

    pub fn is_catching_up(&self) -> bool {
        self.catch_up.is_some()
    }

    /// No venue can take size right now (all paused, failed, without a book or beyond the limit).
    pub fn is_blocked(&self) -> bool {
        !(0..self.legs.len()).any(|i| self.active(i))
    }

    /// Why nothing can work, when nothing can: the first venue's reason.
    pub fn blocked_reason(&self) -> Option<&'static str> {
        self.is_blocked().then(|| {
            self.legs
                .iter()
                .map(|l| self.leg_state(l))
                .find(|s| *s != "working")
                .unwrap_or("paused")
        })
    }

    /// The best bid and ask over the venues that can work.
    pub fn touch(&self) -> Option<(Decimal, Decimal)> {
        let live = || {
            (0..self.legs.len())
                .filter(|i| !self.legs[*i].paused && self.legs[*i].dead.is_none())
                .map(|i| &self.legs[i])
        };
        Some((
            live().filter_map(|l| l.bid).max()?,
            live().filter_map(|l| l.ask).min()?,
        ))
    }

    pub fn builder_lost_on_modify(&self) -> bool {
        self.legs.iter().any(|l| l.chase.builder_lost_on_modify())
    }

    /// See `MakerChase::use_cancel_replace`: every leg.
    pub fn use_cancel_replace(&mut self) {
        for leg in &mut self.legs {
            leg.chase.use_cancel_replace();
        }
    }

    pub fn savings_parts(&self) -> Vec<SavingsSnapshot> {
        self.legs.iter().map(|l| l.chase.savings()).collect()
    }

    pub fn shield_parts(&self) -> Vec<ShieldStats> {
        self.legs
            .iter()
            .map(|l| l.chase.shield_stats().clone())
            .collect()
    }

    /// Events for the host's execution log, with their market (drained on each call).
    pub fn take_notes(&mut self) -> Vec<(String, EngineEvent)> {
        let mut notes = std::mem::take(&mut self.notes);
        for leg in &mut self.legs {
            let coin = leg.venue.spec.coin.clone();
            notes.extend(
                leg.chase
                    .take_notes()
                    .into_iter()
                    .map(|e| (coin.clone(), e)),
            );
        }
        notes
    }

    pub fn claimed_cloids(&self) -> Vec<Cloid> {
        let mut out = Vec::new();
        for leg in &self.legs {
            out.extend(leg.chase.claimed_cloids());
            out.extend(
                leg.ioc
                    .as_ref()
                    .filter(|i| i.answered_ms.is_none())
                    .map(|i| i.cloid),
            );
        }
        out
    }

    pub fn resting_cloids(&self) -> Vec<Cloid> {
        self.legs
            .iter()
            .flat_map(|l| l.chase.resting_cloids())
            .collect()
    }

    pub fn on_book(&mut self, book: &L2Book, now_ms: u64) -> Vec<ExecCmd> {
        let Some(i) = self.leg_of_coin(&book.coin) else {
            return Vec::new();
        };
        let leg = &mut self.legs[i];
        leg.bid = book.best_bid().map(|l| l.px);
        leg.ask = book.best_ask().map(|l| l.px);
        let mut out = leg.chase.on_book(book, now_ms);
        out.extend(self.step(now_ms));
        out
    }

    pub fn on_tick(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = Vec::new();
        for leg in &mut self.legs {
            out.extend(leg.chase.on_tick(now_ms));
        }
        out.extend(self.step(now_ms));
        out
    }

    pub fn on_ctx(&mut self, coin: &str, oracle_px: f64, now_ms: u64) -> Vec<ExecCmd> {
        let Some(i) = self.leg_of_coin(coin) else {
            return Vec::new();
        };
        let mut out = self.legs[i].chase.on_ctx(oracle_px, now_ms);
        out.extend(self.step(now_ms));
        out
    }

    pub fn on_trade(&mut self, trade: &Trade, now_ms: u64) {
        if let Some(i) = self.leg_of_coin(&trade.coin) {
            self.legs[i].chase.on_trade(trade, now_ms);
        }
    }

    pub fn on_exec_result(
        &mut self,
        req_id: u64,
        result: ExecResult,
        timing: Timing,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        let mut out = Vec::new();
        if req_id >= IOC_REQ_BASE {
            self.on_ioc_result(req_id, result, now_ms);
        } else if let Some(leg) = ((req_id / REQ_STRIDE) as usize)
            .checked_sub(1)
            .and_then(|i| self.legs.get_mut(i))
        {
            out = leg.chase.on_exec_result(req_id, result, timing, now_ms);
        }
        out.extend(self.step(now_ms));
        out
    }

    pub fn on_fill(&mut self, fill: &Fill, now_ms: u64) -> Vec<ExecCmd> {
        let Some((engine_id, tag, _)) = fill.cloid.as_ref().and_then(parse_cloid) else {
            return Vec::new();
        };
        let Some(i) = self
            .legs
            .iter()
            .position(|l| l.venue.id == engine_id && l.venue.spec.coin == fill.coin)
        else {
            return Vec::new();
        };
        if fill.is_buy != self.cfg.is_buy || fill.sz <= Decimal::ZERO {
            return Vec::new();
        }
        let mut out = Vec::new();
        let leg = &mut self.legs[i];
        let counted = if tag == LEG_TAKER {
            self.taker_tids.insert(fill.tid) && Self::on_taker_fill(leg, fill)
        } else {
            let before = leg.chase.filled();
            out = leg.chase.on_fill(fill, now_ms);
            leg.chase.filled() > before
        };
        if counted {
            let notional = to_f64(fill.px) * to_f64(fill.sz);
            self.legs[i].fill_notional += notional;
            self.fill_notional += notional;
            self.stats.fills += 1;
        }
        out.extend(self.step(now_ms));
        out
    }

    /// A fill of a catch-up IOC; false if it is not one of this venue's.
    fn on_taker_fill(leg: &mut Leg, fill: &Fill) -> bool {
        let Some(cloid) = fill.cloid else {
            return false;
        };
        if let Some(ioc) = leg.ioc.as_mut().filter(|i| i.cloid == cloid) {
            ioc.seen += fill.sz;
            return true;
        }
        // late, after the IOC was settled: only what goes beyond the size already counted is new
        let Some(entry) = leg.settled.iter_mut().find(|(c, _, _)| *c == cloid) else {
            return false;
        };
        entry.2 += fill.sz;
        if entry.2 > entry.1 {
            leg.taker_filled += entry.2 - entry.1;
            entry.1 = entry.2;
        }
        true
    }

    pub fn on_order_gone(&mut self, cloid: Cloid, now_ms: u64) -> Vec<ExecCmd> {
        let Some(i) = self.leg_of_cloid(&cloid) else {
            return Vec::new();
        };
        let mut out = self.legs[i].chase.on_order_gone(cloid, now_ms);
        out.extend(self.step(now_ms));
        out
    }

    pub fn on_order_final(&mut self, cloid: &Cloid, filled: Decimal, now_ms: u64) -> Vec<ExecCmd> {
        let Some(i) = self.leg_of_cloid(cloid) else {
            return Vec::new();
        };
        let leg = &mut self.legs[i];
        let mut out = Vec::new();
        match leg.ioc.as_mut().filter(|ioc| ioc.cloid == *cloid) {
            // The order stream's word on an IOC settles a lost answer too.
            Some(ioc) => {
                ioc.expected = Some(filled.max(Decimal::ZERO));
                ioc.answered_ms.get_or_insert(now_ms);
            }
            None => out = leg.chase.on_order_final(cloid, filled, now_ms),
        }
        out.extend(self.step(now_ms));
        out
    }

    /// Orders whose answer was lost, for the host to ask the exchange about (see
    /// `MakerChase::unknown_orders`): the venues' passive orders and a catch-up IOC.
    pub fn unknown_orders(&self) -> Vec<Cloid> {
        let mut out = Vec::new();
        for leg in &self.legs {
            out.extend(leg.chase.unknown_orders());
            let ioc = leg.ioc.as_ref().filter(|i| i.lost && i.expected.is_none());
            out.extend(ioc.map(|i| i.cloid));
        }
        out
    }

    /// An order of [`Self::unknown_orders`] rests on the book.
    pub fn on_order_open(&mut self, cloid: &Cloid, now_ms: u64) -> Vec<ExecCmd> {
        let Some(i) = self.leg_of_cloid(cloid) else {
            return Vec::new();
        };
        let mut out = self.legs[i].chase.on_order_open(cloid, now_ms);
        out.extend(self.step(now_ms));
        out
    }

    /// The host pauses or resumes one market (stale data, the HIP-3 guard).
    pub fn set_paused(&mut self, coin: &str, paused: bool, now_ms: u64) -> Vec<ExecCmd> {
        let Some(i) = self.leg_of_coin(coin) else {
            return Vec::new();
        };
        if self.legs[i].paused != paused && self.outcome.is_none() {
            self.legs[i].paused = paused;
            let text = if paused {
                "paused: its share goes to the other venues"
            } else {
                "resumed"
            };
            self.log(now_ms, "pause", format!("{coin} {text}"));
        }
        self.step(now_ms)
    }

    /// The owner holds every venue (pulls the orders, posts nothing) or lets them work again.
    pub fn set_hold(&mut self, hold: bool, now_ms: u64) -> Vec<ExecCmd> {
        self.hold = hold;
        self.step(now_ms)
    }

    /// Raises (or lowers) the size to work. It never goes below what the venues may already
    /// have filled or still fill; returns the budget in force.
    pub fn set_budget(&mut self, total: Decimal, now_ms: u64) -> (Decimal, Vec<ExecCmd>) {
        if self.outcome.is_none() && self.closing.is_none() {
            self.budget = total.max(self.filled_bound()).max(Decimal::ZERO);
        }
        (self.budget, self.step(now_ms))
    }

    /// Takes up to `cap` of what the budget has left with IOC orders (see the module notes).
    /// The passive orders are pulled for it, so it only starts if an IOC could be sent right
    /// now: a venue that works, the other side of its book within the Price Guard, and at least
    /// $10 on offer there. Otherwise the passive orders keep their place in the queue.
    pub fn catch_up(&mut self, cap: Decimal, now_ms: u64) -> Vec<ExecCmd> {
        if self.outcome.is_none()
            && self.closing.is_none()
            && self.catch_up.is_none()
            && cap > Decimal::ZERO
        {
            // the most there will be to take once the passive orders are back
            let left = cap.min((self.budget - self.filled_bound()).max(Decimal::ZERO));
            match self.catch_up_order(left) {
                Ok(_) => {
                    self.catch_up = Some(CatchUp {
                        base: None,
                        cap,
                        iocs: 0,
                        retry_at: 0,
                    });
                    self.stats.catch_ups += 1;
                }
                Err(why) if self.last_take => {
                    self.hold = true;
                    self.log(
                        now_ms,
                        "catchup",
                        format!("nothing taken at the end: {why}"),
                    );
                }
                Err(why) => self.log(
                    now_ms,
                    "catchup",
                    format!("catch-up skipped ({why}): the passive orders stay"),
                ),
            }
        }
        self.step(now_ms)
    }

    /// The owner's time is up: takes everything the budget has left, and quotes nothing after it.
    /// The owner closes the router once [`SmartRouter::is_catching_up`] is over.
    /// `total` is the whole size, whatever part of it had been handed over so far.
    pub fn take_rest(&mut self, total: Decimal, now_ms: u64) -> Vec<ExecCmd> {
        if self.outcome.is_none() && self.closing.is_none() {
            self.last_take = true;
            self.budget = total.max(self.filled_bound());
        }
        let left = (self.budget - self.filled_bound()).max(Decimal::ZERO);
        self.catch_up(left, now_ms)
    }

    /// User cancel: every venue pulls its order and stops.
    pub fn cancel(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        self.close(ChaseOutcome::Canceled, "canceled by user".into(), now_ms)
    }

    /// Ends the task with `outcome` once every venue has pulled its order and its fills are in.
    pub fn close(&mut self, outcome: ChaseOutcome, reason: String, now_ms: u64) -> Vec<ExecCmd> {
        if self.outcome.is_none() && self.closing.is_none() {
            self.log(now_ms, "cancel", format!("closing: {reason}"));
            self.closing = Some((outcome, reason));
            self.catch_up = None;
        }
        self.step(now_ms)
    }

    fn leg_of_coin(&self, coin: &str) -> Option<usize> {
        self.legs.iter().position(|l| l.venue.spec.coin == coin)
    }

    fn leg_of_cloid(&self, cloid: &Cloid) -> Option<usize> {
        let (engine_id, _, _) = parse_cloid(cloid)?;
        self.legs.iter().position(|l| l.venue.id == engine_id)
    }

    /// The market of this venue is at or within the price limit.
    fn within_limit(&self, leg: &Leg) -> bool {
        let past = match (self.cfg.far_limit, leg.bid, leg.ask) {
            (Some(far), Some(bid), _) if self.cfg.is_buy => bid < far,
            (Some(far), _, Some(ask)) if !self.cfg.is_buy => ask > far,
            _ => false,
        };
        if past {
            return false;
        }
        match (self.cfg.price_limit, leg.bid, leg.ask) {
            (Some(limit), Some(bid), _) if self.cfg.is_buy => bid <= limit,
            (Some(limit), _, Some(ask)) if !self.cfg.is_buy => ask >= limit,
            _ => true,
        }
    }

    fn spread_ok(&self, leg: &Leg) -> bool {
        match (self.cfg.max_spread_bps, leg.bid, leg.ask, leg.mid()) {
            (Some(max), Some(bid), Some(ask), Some(mid)) if mid > 0.0 => {
                to_f64(ask - bid) / mid * 10_000.0 <= max
            }
            _ => true,
        }
    }

    /// This venue can take size now.
    fn active(&self, i: usize) -> bool {
        let leg = &self.legs[i];
        !leg.paused
            && leg.dead.is_none()
            && leg.bid.is_some()
            && leg.ask.is_some()
            && self.within_limit(leg)
            && self.spread_ok(leg)
    }

    fn leg_state(&self, leg: &Leg) -> &'static str {
        if leg.dead.is_some() {
            "failed"
        } else if leg.paused {
            "paused"
        } else if leg.bid.is_none() || leg.ask.is_none() {
            "no book"
        } else if !self.within_limit(leg) {
            "guard"
        } else if !self.spread_ok(leg) {
            "spread"
        } else {
            "working"
        }
    }

    /// A price to value sizes at: this venue's mid, or any venue's.
    fn ref_px(&self, i: usize) -> Option<f64> {
        self.legs[i]
            .mid()
            .or_else(|| self.legs.iter().find_map(Leg::mid))
    }

    fn usd(&self, i: usize, sz: Decimal) -> f64 {
        self.ref_px(i).map_or(0.0, |px| px * to_f64(sz))
    }

    /// Sets a venue's share, on that venue's lot grid (the budget is in contracts, and another
    /// venue's lot can be finer). A raise is counted as held at once, a cut only once confirmed.
    fn set_cap(&mut self, i: usize, cap: Decimal, now_ms: u64) -> Vec<ExecCmd> {
        let leg = &mut self.legs[i];
        let cap = px::round_sz(cap.max(Decimal::ZERO), leg.venue.spec.sz_decimals);
        leg.cap = cap;
        leg.held = leg.held.max(cap);
        leg.chase.set_total_sz(cap, now_ms)
    }

    /// Each venue's chase measures its chase band from the current mid again.
    pub fn re_anchor(&mut self) {
        for leg in &mut self.legs {
            leg.chase.re_anchor();
        }
    }

    fn step(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = Vec::new();
        if self.outcome.is_some() {
            return out;
        }
        self.last_rebalance_ms = self.last_rebalance_ms.min(now_ms);
        // A clock that jumped forward does not end the waits for an IOC's fills (like the
        // chases' own waits): they keep what they had left.
        let jump = now_ms
            .saturating_sub(self.seen_ms)
            .saturating_sub(MAX_CLOCK_STEP_MS);
        self.seen_ms = now_ms;
        if jump > 0 {
            for ioc in self.legs.iter_mut().filter_map(|l| l.ioc.as_mut()) {
                ioc.sent_ms = ioc.sent_ms.saturating_add(jump);
                ioc.answered_ms = ioc.answered_ms.map(|at| at.saturating_add(jump));
            }
        }
        self.settle_iocs(now_ms);
        for leg in &mut self.legs {
            // A failed chase leaves its venue; a chase that ended any other way was canceled by us.
            if leg.dead.is_none() && self.closing.is_none() && leg.chase.outcome().is_some() {
                leg.dead = Some(leg.chase.reason().to_string());
            }
            leg.held = match leg.chase.committed_sz() {
                Some(committed) => leg.cap.max(committed),
                None => leg.held.max(leg.cap),
            };
        }
        for i in 0..self.legs.len() {
            // only a market that flickers around a guard needs the wait before it takes size again
            if !self.within_limit(&self.legs[i]) || !self.spread_ok(&self.legs[i]) {
                self.legs[i].inactive_ms = now_ms;
            }
            self.legs[i].inactive_ms = self.legs[i].inactive_ms.min(now_ms);
            self.legs[i].reduced_ms = self.legs[i].reduced_ms.min(now_ms);
        }
        if self.closing.is_some() {
            return self.step_closing(now_ms);
        }
        // Chases pause with their market, with the owner's hold, and while a catch-up takes.
        for i in 0..self.legs.len() {
            let pause = self.legs[i].paused || self.hold || self.catch_up.is_some();
            if pause != self.legs[i].chase_paused {
                self.legs[i].chase_paused = pause;
                out.extend(self.legs[i].chase.set_paused(pause, now_ms));
            }
        }
        if self.catch_up.is_some() {
            out.extend(self.step_catch_up(now_ms));
            return out;
        }
        out.extend(self.reclaim(now_ms));
        out.extend(self.share_out(now_ms));
        if !self.cfg.keep_open {
            out.extend(self.finish_if_done(now_ms));
        }
        out
    }

    /// Takes back what a venue cannot work, cuts shares if the venues together hold more than
    /// the budget, and lets a venue that is done take from one that is not.
    fn reclaim(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = Vec::new();
        for i in 0..self.legs.len() {
            let (remaining, filled) = (self.legs[i].remaining(), self.legs[i].maker_filled());
            if remaining.is_zero() {
                continue;
            }
            // a share too small to trade here is dust: another venue may be able to use it
            let dust = self.legs[i].quiet()
                && self.usd(i, remaining) < MIN_ORDER_NOTIONAL
                && self.ref_px(i).is_some();
            if !self.active(i) || dust {
                if !dust {
                    let text = format!(
                        "{} gives back {} ({})",
                        self.legs[i].venue.coin(),
                        px::wire(remaining),
                        self.leg_state(&self.legs[i])
                    );
                    self.log(now_ms, "route", text);
                    self.stats.reallocations += 1;
                }
                out.extend(self.set_cap(i, filled, now_ms));
            }
        }
        // More planned than the budget (a venue over-filled, the budget was cut): the venues with
        // the most left give it up first.
        let planned: Decimal = self
            .legs
            .iter()
            .map(|l| l.cap().max(l.maker_filled()) + l.taker_bound())
            .sum();
        let mut excess = planned - self.budget;
        if excess > Decimal::ZERO {
            let mut order: Vec<usize> = (0..self.legs.len()).collect();
            order.sort_by_key(|i| std::cmp::Reverse(self.legs[*i].remaining()));
            for i in order {
                let cut = self.legs[i].remaining().min(excess);
                if cut > Decimal::ZERO {
                    excess -= cut;
                    let cap = self.legs[i].cap() - cut;
                    out.extend(self.set_cap(i, cap, now_ms));
                }
            }
        }
        // A venue that filled its share takes half of what the slowest one has left.
        if now_ms.saturating_sub(self.last_rebalance_ms) >= REBALANCE_MS {
            self.last_rebalance_ms = now_ms;
            let idle = (0..self.legs.len()).any(|i| {
                self.active(i)
                    && self.legs[i].remaining() < self.legs[i].lot()
                    && self.legs[i].quiet()
            });
            let donor = (0..self.legs.len())
                .filter(|i| {
                    self.active(*i) && self.usd(*i, self.legs[*i].remaining()) >= 2.0 * MIN_WORK_USD
                })
                .max_by_key(|i| self.legs[*i].remaining());
            if let (true, Some(i)) = (idle, donor) {
                let half = px::round_sz(
                    self.legs[i].remaining() / Decimal::TWO,
                    self.legs[i].venue.spec.sz_decimals,
                );
                let taker = (0..self.legs.len()).any(|j| {
                    let leg = &self.legs[j];
                    j != i
                        && self.active(j)
                        && leg.remaining() < leg.lot()
                        && leg.quiet()
                        && self.usd(j, px::round_sz(half, leg.venue.spec.sz_decimals))
                            >= MIN_WORK_USD
                });
                if taker && half > Decimal::ZERO && self.usd(i, half) >= MIN_WORK_USD {
                    let cap = self.legs[i].cap() - half;
                    self.legs[i].reduced_ms = now_ms;
                    let text = format!(
                        "{} hands {} to a venue that filled its share",
                        self.legs[i].venue.coin(),
                        px::wire(half)
                    );
                    self.log(now_ms, "route", text);
                    self.stats.reallocations += 1;
                    out.extend(self.set_cap(i, cap, now_ms));
                }
            }
        }
        out
    }

    /// Hands the free part of the budget to the venues that can work, by weight. A share that
    /// would be below the minimum goes to the heaviest venue instead.
    fn share_out(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = Vec::new();
        let free = self.budget - self.held();
        if free <= Decimal::ZERO || self.hold {
            return out;
        }
        // The first shares wait for every venue's book, so one fast venue does not take it all.
        let waiting = self
            .legs
            .iter()
            .any(|l| !l.paused && l.dead.is_none() && (l.bid.is_none() || l.ask.is_none()));
        if waiting && now_ms.saturating_sub(self.started_ms) < ALLOC_GRACE_MS {
            return out;
        }
        let rested = |leg: &Leg| {
            leg.inactive_ms == 0 || now_ms.saturating_sub(leg.inactive_ms) >= REENTRY_MS
        };
        let kept = |leg: &Leg| {
            leg.reduced_ms == 0 || now_ms.saturating_sub(leg.reduced_ms) >= REBALANCE_MS
        };
        let mut takers: Vec<usize> = (0..self.legs.len())
            .filter(|i| self.active(*i) && rested(&self.legs[*i]) && kept(&self.legs[*i]))
            .collect();
        takers.sort_by(|a, b| {
            self.legs[*b]
                .venue
                .weight
                .total_cmp(&self.legs[*a].venue.weight)
        });
        let weight: f64 = takers.iter().map(|i| self.legs[*i].venue.weight).sum();
        if takers.is_empty() || !(weight > 0.0) || self.usd(takers[0], free) < MIN_ADD_USD {
            return out;
        }
        // An addition must leave the venue a share it can trade.
        let worth_it = |router: &Self, i: usize, add: Decimal| {
            add >= router.legs[i].lot()
                && router.usd(i, router.legs[i].remaining() + add) >= MIN_WORK_USD
        };
        let mut adds: Vec<Decimal> = vec![Decimal::ZERO; self.legs.len()];
        let mut given = Decimal::ZERO;
        for &i in &takers {
            let share = px::from_f64(to_f64(free) * self.legs[i].venue.weight / weight);
            let add = px::round_sz(share.min(free - given), self.legs[i].venue.spec.sz_decimals);
            if worth_it(self, i, add) {
                adds[i] = add;
                given += add;
            }
        }
        // What the rounding and the too-small shares left goes out in the same pass, heaviest
        // venue first: handed out bit by bit it would re-post a resting order each time.
        for &i in &takers {
            let rest = px::round_sz(free - given, self.legs[i].venue.spec.sz_decimals);
            if rest > Decimal::ZERO && worth_it(self, i, adds[i] + rest) {
                adds[i] += rest;
                given += rest;
            }
        }
        for i in 0..adds.len() {
            if adds[i] > Decimal::ZERO {
                let cap = self.legs[i].cap + adds[i];
                out.extend(self.set_cap(i, cap, now_ms));
            }
        }
        out
    }

    /// A standalone router is done when what is left of the budget cannot be traded any more.
    fn finish_if_done(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        // what a venue that left may still fill (an order whose cancel was given up on) is not open
        let reserved: Decimal = self
            .legs
            .iter()
            .filter(|l| l.dead.is_some())
            .map(|l| {
                (l.chase.committed_sz().unwrap_or(Decimal::ZERO) - l.maker_filled())
                    .max(Decimal::ZERO)
            })
            .sum();
        let open = self.budget - self.filled_bound() - reserved;
        if !(0..self.legs.len()).any(|i| self.ref_px(i).is_some()) {
            return Vec::new();
        }
        if self.legs.iter().all(|l| l.dead.is_some()) {
            let reason = self
                .legs
                .iter()
                .find_map(|l| l.dead.clone())
                .unwrap_or_default();
            return self.close(ChaseOutcome::Failed, reason, now_ms);
        }
        // What is left must be worth trading on the lot grid of a venue that still works: a
        // remainder only a failed venue's finer lot could express is not coming back.
        let open_sz = open.max(Decimal::ZERO);
        let tradable = (0..self.legs.len()).any(|i| {
            self.legs[i].dead.is_none()
                && self.usd(
                    i,
                    px::round_sz(open_sz, self.legs[i].venue.spec.sz_decimals),
                ) >= MIN_WORK_USD
        });
        if !self.is_quiet() || tradable {
            return Vec::new();
        }
        if self.filled_bound().is_zero() {
            return self.close(
                ChaseOutcome::Failed,
                "nothing was placed: the order is below the exchange's $10 minimum".into(),
                now_ms,
            );
        }
        let reason = if reserved > Decimal::ZERO {
            format!(
                "filled, but an order of {} may still rest on a venue whose cancel was refused",
                px::wire(reserved)
            )
        } else if open
            >= self
                .legs
                .iter()
                .map(Leg::lot)
                .min()
                .unwrap_or(Decimal::ZERO)
        {
            format!(
                "filled: the remaining {} is too small to trade (the exchange's minimum is $10)",
                px::wire(open)
            )
        } else {
            "filled".to_string()
        };
        self.close(ChaseOutcome::Done, reason, now_ms)
    }

    fn step_closing(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = Vec::new();
        for leg in &mut self.legs {
            if !leg.chase.is_terminal() {
                out.extend(leg.chase.cancel(now_ms));
            }
        }
        if self
            .legs
            .iter()
            .all(|l| l.chase.is_terminal() && l.ioc.is_none())
        {
            if let Some((outcome, reason)) = self.closing.take() {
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
        }
        out
    }

    fn step_catch_up(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let Some(mut state) = self.catch_up else {
            return Vec::new();
        };
        state.retry_at = state.retry_at.min(now_ms.saturating_add(IOC_RETRY_MS));
        // Nothing is taken while a passive order may still fill: the two would add up.
        if !self.is_quiet() || now_ms < state.retry_at {
            self.catch_up = Some(state);
            return Vec::new();
        }
        // The passive shares come back first (nothing of them rests), so what the IOC takes is
        // free in the budget.
        let mut out = Vec::new();
        for leg in &mut self.legs {
            leg.cap = leg.maker_filled();
            out.extend(leg.chase.set_total_sz(leg.cap, now_ms));
            if let Some(committed) = leg.chase.committed_sz() {
                leg.held = leg.cap.max(committed);
            }
        }
        let free = (self.budget - self.held()).max(Decimal::ZERO);
        // what the IOC orders of this catch-up really took, not what they asked for
        let taken: Decimal = self.legs.iter().map(Leg::taker_bound).sum();
        let base = *state.base.get_or_insert(taken);
        let left = (state.cap - (taken - base)).max(Decimal::ZERO).min(free);
        let most = if self.last_take {
            MAX_LAST_TAKE_IOCS
        } else {
            MAX_CATCH_UP_IOCS
        };
        let order = (state.iocs < most)
            .then(|| self.catch_up_order(left).ok())
            .flatten();
        let Some((i, limit, sz)) = order else {
            self.catch_up = None;
            // after the last take nothing is quoted again: the owner closes
            self.hold |= self.last_take;
            if left > Decimal::ZERO && state.iocs == 0 {
                self.log(
                    now_ms,
                    "catchup",
                    format!(
                        "nothing to take within the limits: {} stays for the passive orders",
                        px::wire(left)
                    ),
                );
            }
            // back to quoting on the same pass
            out.extend(self.step(now_ms));
            return out;
        };
        self.ioc_seq += 1;
        let (req_id, cloid) = (
            self.next_ioc_req,
            make_cloid(self.legs[i].venue.id, LEG_TAKER, self.ioc_seq),
        );
        self.next_ioc_req += 1;
        self.legs[i].ioc = Some(Ioc {
            req_id,
            cloid,
            sz,
            sent_ms: now_ms,
            answered_ms: None,
            lost: false,
            told: false,
            expected: None,
            seen: Decimal::ZERO,
        });
        self.stats.iocs_sent += 1;
        state.iocs += 1;
        self.catch_up = Some(state);
        let spec = &self.legs[i].venue.spec;
        let text = format!(
            "catch-up: IOC {} {} @ {} on {}",
            if self.cfg.is_buy { "BUY" } else { "SELL" },
            px::wire(sz),
            px::wire(limit),
            spec.coin
        );
        let cmd = ExecCmd::Place {
            req_id,
            coin: spec.coin.clone(),
            asset: spec.asset_id,
            is_buy: self.cfg.is_buy,
            px: limit,
            sz,
            tif: Tif::Ioc,
            reduce_only: self.cfg.reduce_only && !self.legs[i].venue.spec.spot,
            cloid,
        };
        self.log(now_ms, "catchup", text);
        out.push(cmd);
        out
    }

    /// Every venue's chase failed: nothing will work again.
    pub fn all_failed(&self) -> bool {
        self.legs.iter().all(|l| l.dead.is_some())
    }

    /// Why the first failed venue failed.
    pub fn failure(&self) -> Option<String> {
        self.legs.iter().find_map(|l| l.dead.clone())
    }

    /// Markets that can take size now, the first venue first.
    pub fn working_coins(&self) -> Vec<&str> {
        (0..self.legs.len())
            .filter(|i| self.active(*i))
            .map(|i| self.legs[i].venue.coin())
            .collect()
    }

    /// Bid and ask of the first venue (the market the task was started on).
    pub fn first_quote(&self) -> Option<(Decimal, Decimal)> {
        let leg = self.legs.first()?;
        Some((leg.bid?, leg.ask?))
    }

    /// The venue with the best price to take `left` on, its IOC limit and size. An error says
    /// why nothing can be taken: no venue works, the other side is beyond the Price Guard, less
    /// than $10 is on offer within the IOC's limit, or what is left is below the $10 minimum.
    fn catch_up_order(&self, left: Decimal) -> Result<(usize, Decimal, Decimal), &'static str> {
        let slip = self.cfg.catch_up_slippage_bps.clamp(0.0, 500.0) / 10_000.0;
        let mut best: Option<(usize, Decimal, Decimal)> = None;
        let mut why = "no venue can work right now";
        for i in (0..self.legs.len()).filter(|i| self.active(*i)) {
            let leg = &self.legs[i];
            let Some(touch) = (if self.cfg.is_buy { leg.ask } else { leg.bid }) else {
                continue;
            };
            // the taker side of the limit: nothing is paid beyond the Price Guard
            if self.cfg.price_limit.is_some_and(|limit| {
                if self.cfg.is_buy {
                    touch > limit
                } else {
                    touch < limit
                }
            }) {
                why = "the other side of the book is beyond the Price Guard";
                continue;
            }
            let grid = leg.venue.spec.grid();
            let through = px::from_f64(
                to_f64(touch)
                    * if self.cfg.is_buy {
                        1.0 + slip
                    } else {
                        1.0 - slip
                    },
            )
            .round_dp(9);
            let mut limit = px::round_px(
                through,
                grid,
                if self.cfg.is_buy {
                    Round::Up
                } else {
                    Round::Down
                },
            );
            if let Some(guard) = self.cfg.price_limit {
                limit = if self.cfg.is_buy {
                    limit.min(px::round_px(guard, grid, Round::Down))
                } else {
                    limit.max(px::round_px(guard, grid, Round::Up))
                };
            }
            if limit <= Decimal::ZERO
                || to_f64(leg.chase.takeable_within(limit)) * to_f64(touch) < MIN_ORDER_NOTIONAL
            {
                why = "less than $10 is on offer within the limit";
                continue;
            }
            if best.is_none_or(|(_, px, _)| {
                if self.cfg.is_buy {
                    touch < px
                } else {
                    touch > px
                }
            }) {
                best = Some((i, touch, limit));
            }
        }
        let (i, touch, limit) = best.ok_or(why)?;
        let sz = px::round_sz(left, self.legs[i].venue.spec.sz_decimals);
        if to_f64(sz) * to_f64(touch) < MIN_ORDER_NOTIONAL {
            return Err("what is left is below the $10 minimum");
        }
        Ok((i, limit, sz))
    }

    fn on_ioc_result(&mut self, req_id: u64, result: ExecResult, now_ms: u64) {
        let Some(i) = self.legs.iter().position(|l| {
            l.ioc
                .as_ref()
                .is_some_and(|ioc| ioc.req_id == req_id && ioc.answered_ms.is_none())
        }) else {
            return;
        };
        let mut note = None;
        if let Some(ioc) = self.legs[i].ioc.as_mut() {
            match result {
                ExecResult::Filled { total_sz, .. } => ioc.expected = Some(total_sz.max(Decimal::ZERO)),
                // lost answer: it may have filled; the fill stream or the final status will tell
                ExecResult::Rejected { kind: RejectKind::Transport, message } => note = Some(format!("catch-up IOC not confirmed ({message}): its size stays reserved until its fills are known")),
                ExecResult::Rejected { kind, message } => {
                    ioc.expected = Some(Decimal::ZERO);
                    if !matches!(kind, RejectKind::NoLiquidity) {
                        note = Some(format!("catch-up IOC refused: {message}"));
                    }
                }
                // no answer an IOC should get: treated like a lost one, its size stays reserved
                other => note = Some(format!("unexpected answer to a catch-up IOC ({other:?}): its size stays reserved until its fills are known")),
            }
            if ioc.expected.is_some() {
                ioc.answered_ms = Some(now_ms);
            } else {
                ioc.lost = true;
            }
        }
        // a refusal is not tried again at once; after a fill the next step follows directly
        let refused = self.legs[i]
            .ioc
            .as_ref()
            .is_some_and(|ioc| ioc.expected.is_none_or(|filled| filled.is_zero()));
        if let Some(state) = self.catch_up.as_mut().filter(|_| refused) {
            state.retry_at = now_ms.saturating_add(IOC_RETRY_MS);
        }
        if let Some(text) = note {
            self.log(now_ms, "catchup", text);
        }
    }

    /// Settles IOCs whose fills are all in, or whose wait for the fills the exchange reported is over. An IOC the
    /// exchange has said nothing of is not settled by time: counted for the fills seen it would be quoted again, and
    /// bought twice when it had filled. It stays reserved and in [`Self::unknown_orders`] until the exchange's word
    /// on it comes ([`Self::on_order_final`]) or its fills show that it filled whole.
    fn settle_iocs(&mut self, now_ms: u64) {
        let mut notes = Vec::new();
        for leg in &mut self.legs {
            let Some(ioc) = leg.ioc.as_mut() else {
                continue;
            };
            ioc.sent_ms = ioc.sent_ms.min(now_ms);
            ioc.answered_ms = ioc.answered_ms.map(|at| at.min(now_ms));
            let done = match (ioc.expected, ioc.answered_ms) {
                (Some(expected), _) if ioc.seen >= expected => true,
                (Some(_), Some(at)) => now_ms.saturating_sub(at) >= IOC_FILLS_WAIT_MS,
                _ => ioc.seen >= ioc.sz,
            };
            if !done {
                if !ioc.told && now_ms.saturating_sub(ioc.sent_ms) >= IOC_DOUBT_MS {
                    ioc.told = true;
                    ioc.lost = true;
                    notes.push(format!(
                        "no answer and no final status for a catch-up IOC in {} s: its size of {} stays reserved and nothing is sent in its place until the exchange says what became of it",
                        IOC_DOUBT_MS / 1_000,
                        px::wire(ioc.sz)
                    ));
                }
                continue;
            }
            // an answer counts in full; with none, the fills that came are the whole order
            let counted = ioc.expected.unwrap_or(Decimal::ZERO).max(ioc.seen);
            leg.taker_filled += counted;
            if leg.settled.len() >= SETTLED_IOCS {
                leg.settled.pop_front();
            }
            leg.settled.push_back((ioc.cloid, counted, ioc.seen));
            leg.ioc = None;
        }
        for text in notes {
            self.log(now_ms, "catchup", text);
        }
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
        if matches!(kind, "route" | "catchup") {
            let coin = self
                .legs
                .first()
                .map(|l| l.venue.spec.coin.clone())
                .unwrap_or_default();
            self.notes.push((coin, event.clone()));
        }
        self.events.push_back(event);
    }

    fn phase(&self) -> &'static str {
        match self.outcome {
            Some(ChaseOutcome::Done) => "done",
            Some(ChaseOutcome::Canceled) => "canceled",
            Some(ChaseOutcome::Failed) => "failed",
            None if self.closing.is_some() => "closing",
            None if self.catch_up.is_some() => "catching up",
            None if self.hold || self.is_blocked() => "paused",
            None => "working",
        }
    }

    pub fn snapshot(&self) -> RouterSnapshot {
        let filled = self.filled();
        let total = to_f64(self.budget);
        RouterSnapshot {
            id: self.id,
            is_buy: self.cfg.is_buy,
            coins: self
                .legs
                .iter()
                .map(|l| l.venue.spec.coin.clone())
                .collect(),
            split: self.is_split(),
            total_sz: px::wire(self.budget),
            filled_sz: px::wire(filled),
            filled_usd: self.fill_notional,
            avg_px: (filled > Decimal::ZERO).then(|| self.fill_notional / to_f64(filled)),
            progress: if total > 0.0 {
                (to_f64(filled) / total).min(1.0)
            } else {
                0.0
            },
            phase: self.phase(),
            outcome: self.outcome,
            reason: self.reason.clone(),
            price_limit: self.cfg.price_limit.map(px::wire),
            legs: self
                .legs
                .iter()
                .map(|l| {
                    // a venue's own log, shortened: every state push carries every task
                    let mut chase = l.chase.snapshot();
                    chase.events.truncate(LEG_EVENTS);
                    (l, chase)
                })
                .map(|(l, chase)| RouterLegSnapshot {
                    id: l.venue.id,
                    coin: l.venue.spec.coin.clone(),
                    share_sz: px::wire(l.cap() + l.taker_bound()),
                    filled_sz: px::wire(
                        l.chase.filled()
                            + l.taker_filled
                            + l.ioc.as_ref().map_or(Decimal::ZERO, |i| i.seen),
                    ),
                    taker_sz: px::wire(l.taker_bound()),
                    state: if self.outcome.is_some() && l.dead.is_none() {
                        "closed"
                    } else {
                        self.leg_state(l)
                    },
                    message: l.dead.clone().unwrap_or_default(),
                    chase,
                })
                .collect(),
            stats: self.stats.clone(),
            started_ms: self.started_ms,
            finished_ms: self.finished_ms,
            events: self.events.iter().rev().take(80).cloned().collect(),
        }
    }
}

crate::routed_task!(SmartRouter);

#[cfg(test)]
#[path = "smart_router_tests.rs"]
mod tests;
