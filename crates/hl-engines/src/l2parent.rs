// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A large order in the replay: one parent that works a size over a set time, by itself or through
//! the lab's own strategies, and takes what is left at the end with an IOC, so that every way is
//! compared on the whole size.
//!
//! One child works at a time. At the end of a slice it is wound down first (its order pulled, its
//! final status in), and only then is the rest taken or handed to the next slice: the size is never
//! at the exchange twice. The ladder, and the order that waits for the part of somebody's TWAP, have
//! several children at once: then each is given only what none of the others holds.

use super::*;
use crate::passive_twap::{PassiveTwap, SliceMode, TwapConfig};
use crate::smart_router::{RouterConfig, RouterVenue};
use crate::venue::Route;
use hl_core::px;

/// Children carry the parent's number in the low bits of theirs.
const CHILD_SHIFT: u32 = 20;
/// The leg in the client ids of the parent's own taking orders.
const TAKE_LEG: u8 = 9;
/// Request numbers of the parent's own orders start here; the children's are far below.
const TAKE_REQ: u64 = 1 << 62;
/// The exchange's TWAP: a part every this long, and at most this many usual parts at once.
const HL_PART_MS: u64 = 30_000;
const HL_CATCH_UP: u64 = 3;
/// How far through the mid a taking order may reach: the exchange's limit for a TWAP's part.
const TAKE_SLIP: f64 = 0.03;
/// Taking orders sent for what is left at the end, at most.
const LAST_TAKES: u32 = 20;
/// Children beside the one of the slice are numbered from here; all numbers are under the last one.
const BESIDE: u32 = 1_024;
const MAX_CHILDREN: u32 = 4_000;
/// The order is cut in this many parts where a way speaks of a part.
const PARTS: u32 = 20;
/// The size shown by an iceberg is counted in the usual size at the best prices over this long.
const DEPTH_MS: u64 = 300_000;
/// The hunter does not take twice from the same size: a replay does not show what it took, and at
/// the exchange the size comes back in about this long.
const HIT_PAUSE_MS: u64 = 5_000;
/// An order for a TWAP's part is there this long before the part is due, and this long after.
const STRIKE_LEAD_MS: u64 = 3_000;
const STRIKE_LATE_MS: u64 = 2_000;

/// The round an engine's number belongs to: its own, or the one of the parent that made it.
pub(super) fn owner(engine: u32) -> u32 {
    engine & ((1 << CHILD_SHIFT) - 1)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ParentWay {
    /// the whole size at once, through the book
    #[default]
    Take,
    /// the exchange's own TWAP
    HlTwap,
    /// slices, each worked by the Chase order
    Chase,
    /// slices, each worked by the Smart Maker (the parent alone decides when to take)
    SmartMaker,
    /// KERF's Passive TWAP, strictly passive
    Twap,
    /// KERF's Passive TWAP, catching up with its schedule at the end of each window
    TwapCatchUp,
    /// the desk's Passive TWAP in its default mode: two-minute slices worked like `Chase`, what
    /// one leaves in the next, the rest taken at the end
    TwapCarry,
    /// a Chase order of a part of the size at a time, the next one when it is filled
    Iceberg,
    /// the iceberg that also takes the best price of the other side when a large size stands there
    Hunter,
    /// a set share of what the market trades: passively, and taking what falls a part behind
    Pace,
    /// what is left, evenly over the best price and the ticks behind it
    Ladder,
    /// the slices of `Chase`, and beside them an order for each part of a TWAP going the other way
    Meet,
}

/// A part of somebody's TWAP that is due, as the public trades tell it beforehand.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Strike {
    /// when it can be known
    pub known_ms: u64,
    pub due_ms: u64,
    /// the TWAP buys
    pub buy: bool,
    /// the usual size of its part
    pub usd: f64,
}

/// How a large order is worked.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct ParentPlan {
    pub way: ParentWay,
    /// what is not filled by then is taken
    pub duration_ms: u64,
    /// the length of a slice; 0: the whole size is one slice
    pub slice_ms: u64,
    /// what a slice did not fill goes to the next one, not to a taking order
    pub carry: bool,
    /// Iceberg and Hunter: what it shows, in percent of the usual size at the best price
    pub clip_pct: u32,
    /// Hunter: it takes where at least this many parts of the order stand, and no more than that
    pub hit_parts: u32,
    /// Hunter: never at a worse price than the mid of the start
    pub hit_capped: bool,
    /// Pace: the share of the market's trades, in percent
    pub pace_pct: u32,
    /// Ladder: the ticks behind the best price
    pub rungs: u32,
}

impl ParentPlan {
    pub fn checked(self) -> Result<ParentPlan, String> {
        if !(60_000..=3_600_000).contains(&self.duration_ms) {
            return Err("a large order is worked for 1 to 60 minutes".into());
        }
        if self.slice_ms != 0 && !(5_000..=self.duration_ms).contains(&self.slice_ms) {
            return Err("a slice is 5 s to the whole time of the order".into());
        }
        let given = match self.way {
            ParentWay::Iceberg => self.clip_pct > 0,
            ParentWay::Hunter => self.clip_pct > 0 && self.hit_parts > 0,
            ParentWay::Pace => (1..=100).contains(&self.pace_pct),
            ParentWay::Ladder => (1..=20).contains(&self.rungs),
            _ => true,
        };
        if !given {
            return Err("the way of the large order lacks its number".into());
        }
        Ok(self)
    }

    /// Slices of the order, and the length of one.
    fn slices(&self) -> (u64, u64) {
        match self.way {
            ParentWay::HlTwap => ((self.duration_ms / HL_PART_MS).max(1), HL_PART_MS),
            ParentWay::Chase | ParentWay::Meet | ParentWay::SmartMaker if self.slice_ms > 0 => {
                (self.duration_ms / self.slice_ms, self.slice_ms)
            }
            _ => (1, self.duration_ms),
        }
    }
}

enum Child {
    Chase(Box<JoinStrategy>),
    Smart(Box<ChaseStrategy>),
    Twap(Box<PassiveTwap>),
}

impl Child {
    fn filled(&self) -> Decimal {
        match self {
            Child::Chase(c) => c.filled(),
            Child::Smart(c) => c.0.filled(),
            Child::Twap(t) => t.filled(),
        }
    }

    /// What it may still fill.
    fn holds(&self) -> Decimal {
        match self {
            Child::Chase(c) => (c.total - c.filled()).max(Decimal::ZERO),
            // these two work alone: nothing is left beside them
            _ => Decimal::MAX,
        }
    }

    /// Nothing of it is at the exchange or on its way, and nothing more will be.
    fn over(&self, winding: bool) -> bool {
        match self {
            Child::Chase(c) => {
                matches!(c.state, JoinState::Idle)
                    && (winding || !matches!(c.state(), RoundState::Working))
            }
            Child::Smart(c) => c.0.is_terminal(),
            Child::Twap(t) => t.is_terminal(),
        }
    }

    fn wind_down(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        match self {
            Child::Chase(c) => c.set_paused(true, now_ms),
            Child::Smart(c) => c.0.cancel(now_ms),
            Child::Twap(t) => t.cancel(now_ms),
        }
    }

    fn on_book(&mut self, raw: &Book, view: &L2Book, now_ms: u64) -> Vec<ExecCmd> {
        match self {
            Child::Chase(c) => c.on_book(raw, view, now_ms),
            Child::Smart(c) => c.on_book(raw, view, now_ms),
            Child::Twap(t) => t.on_book(view, now_ms),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stage {
    Work,
    /// the slice is over: its child is giving back what it did not fill
    Winding,
    /// a taking order is due, or on its way (its request)
    Taking(Option<u64>),
    Done,
}

pub(super) struct Parent {
    plan: ParentPlan,
    params: Params,
    spec: MarketSpec,
    stamp: FeeStamp,
    px_decimals: u32,
    is_buy: bool,
    id: u32,
    round: u32,
    total: Decimal,
    start_ms: u64,
    /// the slice being worked, from 0
    slice: u64,
    stage: Stage,
    child: Option<Child>,
    children: u32,
    /// the children beside it: (number, child, when it is to go)
    beside: Vec<(u32, Child, u64)>,
    hired_beside: u32,
    /// the taking order under way is one of the middle of the work: the work goes on after it
    amid: bool,
    hit_ms: u64,
    /// the mid of the start
    mid0: Option<Decimal>,
    /// the size at the best prices: (time, lots)
    depth: VecDeque<(u64, i64)>,
    /// what the market traded since the start
    traded: Decimal,
    /// the best price the ladder hangs from
    hung: Option<Decimal>,
    /// the last due part an order was sent for
    met_ms: u64,
    /// what the children that are gone filled, and the parent's own taking orders
    before: Decimal,
    takes: u32,
    last_takes: u32,
    flow: FlowMeter,
    last: Option<(Book, L2Book)>,
    paused: bool,
    counts: RoundCounts,
}

impl Parent {
    pub(super) fn new(ctx: &RoundCtx<'_>, plan: ParentPlan) -> Self {
        Parent {
            plan,
            params: ctx.params.clone(),
            spec: ctx.spec.clone(),
            stamp: ctx.stamp,
            px_decimals: ctx.px_decimals,
            is_buy: ctx.is_buy,
            id: ctx.id,
            round: ctx.round,
            total: ctx.total_sz,
            start_ms: ctx.now_ms,
            slice: 0,
            stage: if matches!(plan.way, ParentWay::Take | ParentWay::HlTwap) {
                Stage::Taking(None)
            } else {
                Stage::Work
            },
            child: None,
            children: 0,
            beside: Vec::new(),
            hired_beside: 0,
            amid: false,
            hit_ms: 0,
            mid0: None,
            depth: VecDeque::new(),
            traded: Decimal::ZERO,
            hung: None,
            met_ms: 0,
            before: Decimal::ZERO,
            takes: 0,
            last_takes: 0,
            flow: ctx.flow.clone(),
            last: None,
            paused: false,
            counts: RoundCounts::default(),
        }
    }

    fn filled(&self) -> Decimal {
        self.before
            + self
                .child
                .as_ref()
                .map_or(Decimal::ZERO, |child| child.filled())
            + self
                .beside
                .iter()
                .map(|(_, child, _)| child.filled())
                .sum::<Decimal>()
    }

    /// What is neither filled nor in the hands of a child.
    fn free(&self) -> Decimal {
        let held: Decimal = self
            .child
            .iter()
            .chain(self.beside.iter().map(|(_, child, _)| child))
            .map(|child| child.holds().min(self.total))
            .sum();
        (self.total - self.filled() - held).max(Decimal::ZERO)
    }

    fn part(&self) -> Decimal {
        px::round_sz(self.total / Decimal::from(PARTS), self.spec.sz_decimals)
    }

    /// The usual size at the best prices.
    fn usual_depth(&self) -> Decimal {
        let mut lots: Vec<i64> = self.depth.iter().map(|d| d.1).collect();
        lots.sort_unstable();
        decimal_of(
            lots.get(lots.len() / 2).copied().unwrap_or(0),
            self.spec.sz_decimals,
        )
    }

    /// The best price of its own side.
    fn best(&self) -> Option<Decimal> {
        let (raw, _) = self.last.as_ref()?;
        let px = if self.is_buy {
            raw.best_bid()
        } else {
            raw.best_ask()
        }?;
        Some(decimal_of(px, self.px_decimals))
    }

    /// Size the hunter takes now from the best price of the other side, and that price.
    fn prey(&self, now_ms: u64) -> Option<(Decimal, Decimal)> {
        if self.plan.way != ParentWay::Hunter || now_ms < self.hit_ms + HIT_PAUSE_MS {
            return None;
        }
        let (raw, _) = self.last.as_ref()?;
        let (near, far) = if self.is_buy {
            (raw.bids.first()?, raw.asks.first()?)
        } else {
            (raw.asks.first()?, raw.bids.first()?)
        };
        let (near, px) = (
            decimal_of(near.0, self.px_decimals),
            decimal_of(far.0, self.px_decimals),
        );
        let inside = px::step_px(near, if self.is_buy { 1 } else { -1 }, self.spec.grid());
        let most = self.part() * Decimal::from(self.plan.hit_parts);
        let worse = self
            .mid0
            .is_none_or(|mid| if self.is_buy { px > mid } else { px < mid });
        if inside != px
            || decimal_of(far.1, self.spec.sz_decimals) < most
            || (self.plan.hit_capped && worse)
        {
            return None;
        }
        let sz = most.min(self.total - self.filled());
        self.sendable(sz).then_some((sz, px))
    }

    /// The whole size stands evenly on its levels; it is hung anew when a level was filled and the
    /// price has gone on.
    fn step_ladder(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let Some(best) = self.best() else {
            return Vec::new();
        };
        if self.beside.is_empty() {
            let left = self.total - self.filled();
            if !self.sendable(left) {
                return Vec::new();
            }
            self.hung = Some(best);
            let levels = self.plan.rungs + 1;
            let each = px::round_sz(left / Decimal::from(levels), self.spec.sz_decimals);
            let mut out = Vec::new();
            for level in 0..levels {
                let sz = if !self.sendable(each) {
                    left
                } else if level + 1 == levels {
                    left - each * Decimal::from(level)
                } else {
                    each
                };
                out.extend(self.hire_beside(sz, u64::MAX, Some(level as i32), now_ms));
                if sz == left {
                    break;
                }
            }
            return out;
        }
        let grid = self.spec.grid();
        let gone = self.hung.is_none_or(|hung| {
            best > px::step_px(hung, 1, grid) || best < px::step_px(hung, -1, grid)
        });
        if !gone {
            return Vec::new();
        }
        self.hung = Some(best);
        let (levels, all) = (self.beside.len() as u32, self.plan.rungs + 1);
        if levels == all {
            // every level is there, and each moves with the price by itself
            return Vec::new();
        }
        self.beside
            .iter_mut()
            .flat_map(|(_, child, until)| {
                *until = now_ms;
                child.wind_down(now_ms)
            })
            .collect()
    }

    /// An order for the parts of the TWAPs against us that are due now.
    fn step_meet(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let strikes = self.params.strikes.clone();
        let from = strikes.partition_point(|s| s.due_ms + STRIKE_LATE_MS <= now_ms);
        let due: Vec<&Strike> = strikes[from..]
            .iter()
            .take_while(|s| s.due_ms <= now_ms + STRIKE_LEAD_MS)
            .filter(|s| s.buy != self.is_buy && s.known_ms <= now_ms && s.due_ms > self.met_ms)
            .collect();
        let (Some(last), Some(mid)) = (due.last(), self.mid()) else {
            return Vec::new();
        };
        let lots = due.iter().map(|s| s.usd).sum::<f64>() / px_f(mid);
        let sz = px::round_sz(px::from_f64(lots), self.spec.sz_decimals).min(self.free());
        if !self.sendable(sz) {
            return Vec::new();
        }
        let until = last.due_ms + STRIKE_LATE_MS;
        self.met_ms = last.due_ms;
        self.hire_beside(sz, until, None, now_ms)
    }

    /// The children beside the slice's: those that are done or whose time is over go.
    fn step_beside(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = Vec::new();
        let mut i = 0;
        while i < self.beside.len() {
            let (_, child, until) = &mut self.beside[i];
            let late = now_ms >= *until;
            if child.over(late) {
                let (_, child, _) = self.beside.remove(i);
                self.settle(child);
                continue;
            }
            if let (true, Child::Chase(c)) = (late, child) {
                c.paused = true;
                if matches!(c.state, JoinState::Resting) {
                    out.extend(c.cancel_now());
                }
            }
            i += 1;
        }
        out
    }

    fn hire_beside(
        &mut self,
        sz: Decimal,
        until: u64,
        rung: Option<i32>,
        now_ms: u64,
    ) -> Vec<ExecCmd> {
        let number = BESIDE + self.hired_beside + 1;
        if number >= MAX_CHILDREN {
            return Vec::new();
        }
        self.hired_beside += 1;
        let Ok(mut child) = self.make(number, sz, now_ms) else {
            return Vec::new();
        };
        if let Child::Chase(c) = &mut child {
            c.rung = rung.map(|ticks| (ticks, None));
        }
        let out = self
            .last
            .as_ref()
            .map(|(raw, view)| child.on_book(raw, view, now_ms))
            .unwrap_or_default();
        self.beside.push((number, child, until));
        out
    }

    /// The child a number belongs to.
    fn child_of(&mut self, number: u32) -> Option<&mut Child> {
        if number > BESIDE && self.beside_way() {
            return self
                .beside
                .iter_mut()
                .find(|(n, _, _)| *n == number)
                .map(|(_, child, _)| child);
        }
        // what comes late for a child that is gone is already counted: not once more in the next
        if matches!(self.child, Some(Child::Chase(_))) && number != self.children {
            return None;
        }
        self.child.as_mut()
    }

    fn beside_way(&self) -> bool {
        matches!(self.plan.way, ParentWay::Ladder | ParentWay::Meet)
    }

    /// What should be filled at the end of the slice being worked.
    fn target(&self) -> Decimal {
        let (slices, _) = self.plan.slices();
        if self.slice + 1 >= slices {
            return self.total;
        }
        px::round_sz(
            self.total * Decimal::from(self.slice + 1) / Decimal::from(slices),
            self.spec.sz_decimals,
        )
    }

    fn is_last(&self) -> bool {
        self.slice + 1 >= self.plan.slices().0
    }

    fn mid(&self) -> Option<Decimal> {
        let (raw, _) = self.last.as_ref()?;
        let at = |units| decimal_of(units, self.px_decimals);
        Some((at(raw.best_bid()?) + at(raw.best_ask()?)) / Decimal::TWO)
    }

    /// Whether the exchange takes an order of this size.
    fn sendable(&self, sz: Decimal) -> bool {
        sz > Decimal::ZERO
            && self
                .mid()
                .is_some_and(|mid| px_f(sz * mid) >= MIN_ORDER_NOTIONAL * 1.01)
    }

    fn hire(&mut self, sz: Decimal, now_ms: u64) -> Result<Child, String> {
        self.children += 1;
        self.make(self.children, sz, now_ms)
    }

    fn make(&mut self, number: u32, sz: Decimal, now_ms: u64) -> Result<Child, String> {
        let id = self.id + (number << CHILD_SHIFT);
        let ctx = RoundCtx {
            is_buy: self.is_buy,
            round: self.round,
            id,
            spec: &self.spec,
            px_decimals: self.px_decimals,
            total_sz: sz,
            params: &self.params,
            stamp: self.stamp,
            now_ms,
            flow: &self.flow,
        };
        // answers to a child that is gone are not taken for answers to the one after it
        let first_req = (u64::from(number) << 32) + 1;
        Ok(match self.plan.way {
            ParentWay::SmartMaker => {
                let mut cfg = smart_config(&ctx);
                cfg.slice_sz = None;
                cfg.urgency.take_after_ms = None;
                Child::Smart(Box::new(ChaseStrategy(
                    MakerChase::new(id, cfg, self.spec.clone(), now_ms)
                        .with_req_base(first_req)
                        .with_flow(self.flow.clone()),
                )))
            }
            ParentWay::Twap | ParentWay::TwapCatchUp | ParentWay::TwapCarry => {
                let cfg = TwapConfig {
                    leave_rest: false,
                    total_sz: sz,
                    duration_ms: self.plan.duration_ms,
                    slice_interval_ms: None,
                    randomize: true,
                    mode: match self.plan.way {
                        ParentWay::Twap => SliceMode::StrictPassive,
                        ParentWay::TwapCarry => SliceMode::Carry,
                        _ => SliceMode::CatchUp,
                    },
                    seed: ENGINE_SEED,
                    taker_fee: self.spec.taker_fee,
                    maker_fee: self.spec.maker_fee,
                    fee: self.stamp,
                    adaptive: None,
                };
                let mut quoting = RouterConfig::new(self.is_buy, Decimal::ZERO);
                quoting.await_order_final = true;
                quoting.reprice_mode = self.params.reprice;
                quoting.min_requote_ms = self.params.min_requote_ms;
                quoting.max_chase_bps = self.params.max_chase_bps;
                quoting.shield.enabled =
                    self.params.anti_snipe && self.plan.way != ParentWay::TwapCarry;
                quoting.seed = ENGINE_SEED;
                let venues = Route::solo(self.spec.coin.clone())
                    .legs()
                    .iter()
                    .map(|leg| RouterVenue::new(leg, id, self.spec.clone(), self.stamp))
                    .collect::<Result<Vec<_>, _>>()?;
                let mid = self.mid().map_or(0.0, px_f);
                Child::Twap(Box::new(PassiveTwap::new(
                    id,
                    cfg,
                    quoting,
                    venues,
                    self.spec.sz_decimals,
                    mid,
                    now_ms,
                )?))
            }
            _ => {
                let mut chase = JoinStrategy::new(&ctx);
                chase.chase = Some((self.spec.grid(), self.params.min_requote_ms));
                chase.next_req = first_req;
                Child::Chase(Box::new(chase))
            }
        })
    }

    /// The child that is over goes; what it filled stays.
    fn let_go(&mut self) {
        if let Some(child) = self.child.take() {
            self.settle(child);
        }
    }

    fn settle(&mut self, child: Child) {
        self.before += child.filled();
        let counts = match &child {
            Child::Chase(c) => c.counts(),
            Child::Smart(c) => c.counts(),
            Child::Twap(_) => RoundCounts::default(),
        };
        self.counts.requotes += counts.requotes;
        self.counts.shield_retreats += counts.shield_retreats;
        self.counts.edge.add(counts.edge);
    }

    fn take(&mut self, sz: Decimal) -> Vec<ExecCmd> {
        let Some(mid) = self.mid() else {
            return Vec::new();
        };
        let way = if self.is_buy { TAKE_SLIP } else { -TAKE_SLIP };
        let px = px::round_px(
            mid * px::from_f64(1.0 + way),
            self.spec.grid(),
            px::Round::Nearest,
        );
        self.take_to(sz, px)
    }

    fn take_to(&mut self, sz: Decimal, px: Decimal) -> Vec<ExecCmd> {
        self.takes += 1;
        let req_id = TAKE_REQ + u64::from(self.takes);
        self.stage = Stage::Taking(Some(req_id));
        vec![ExecCmd::Place {
            req_id,
            coin: self.spec.coin.clone(),
            asset: self.spec.asset_id,
            is_buy: self.is_buy,
            px,
            sz,
            tif: Tif::Ioc,
            reduce_only: false,
            cloid: make_cloid(self.id, TAKE_LEG, u64::from(self.takes)),
        }]
    }

    /// The slice is behind: the next one, or the end.
    fn next_slice(&mut self) {
        if self.is_last() {
            self.stage = Stage::Done;
            return;
        }
        self.slice += 1;
        self.stage = if self.plan.way == ParentWay::HlTwap {
            Stage::Taking(None)
        } else {
            Stage::Work
        };
    }

    /// The exchange's TWAP: a part at the start of each window, up to where the schedule is at its
    /// end; what the last one leaves is taken at the end of the time.
    fn step_hl_twap(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let (slices, every) = self.plan.slices();
        let at_end = now_ms >= self.start_ms + self.plan.duration_ms;
        if now_ms < self.start_ms + self.slice * every && !at_end {
            return Vec::new();
        }
        let left = if at_end { self.total } else { self.target() } - self.filled();
        if !self.sendable(left) {
            self.next_slice();
            return Vec::new();
        }
        let usual = px::round_sz(self.total / Decimal::from(slices), self.spec.sz_decimals);
        self.take(left.min(usual * Decimal::from(HL_CATCH_UP)))
    }

    fn step(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if self.paused || self.last.is_none() {
            return Vec::new();
        }
        let (_, every) = self.plan.slices();
        match self.stage {
            Stage::Done | Stage::Taking(Some(_)) => Vec::new(),
            Stage::Taking(None) if self.plan.way == ParentWay::HlTwap => self.step_hl_twap(now_ms),
            Stage::Taking(None) => {
                let left = self.target() - self.filled();
                if !self.sendable(left) {
                    self.next_slice();
                    return Vec::new();
                }
                self.take(left)
            }
            Stage::Work => {
                if self.child.as_ref().is_some_and(|child| child.over(false)) {
                    self.let_go();
                }
                if now_ms >= self.start_ms + (self.slice + 1) * every {
                    return self.wind(now_ms);
                }
                let mut out = self.step_beside(now_ms);
                match self.plan.way {
                    ParentWay::Ladder => {
                        out.extend(self.step_ladder(now_ms));
                        return out;
                    }
                    ParentWay::Iceberg | ParentWay::Hunter | ParentWay::Pace => {
                        out.extend(self.step_clips(now_ms));
                        return out;
                    }
                    ParentWay::Meet => out.extend(self.step_meet(now_ms)),
                    _ => {}
                }
                let left = (self.target() - self.filled()).min(self.free());
                if let Some(Child::Chase(c)) = self.child.as_mut() {
                    // a replace sent before a fill was known put up more than is wanted
                    if matches!(c.state, JoinState::Resting) && c.filled() >= c.total {
                        out.extend(c.cancel_now());
                        return out;
                    }
                } else if left <= Decimal::ZERO && self.is_last() && self.child.is_none() {
                    self.stage = Stage::Done;
                }
                // one child a slice: one that gave up leaves its size to the end of the slice
                if self.child.is_some()
                    || u64::from(self.children) > self.slice
                    || !self.sendable(left)
                {
                    return out;
                }
                self.children = self.slice as u32;
                out.extend(self.start_child(left, now_ms));
                out
            }
            Stage::Winding => {
                let out = self.step_beside(now_ms);
                if self.child.as_ref().is_some_and(|child| !child.over(true)) {
                    // a chase whose order was on its way out when the slice ended
                    return match self.child.as_mut() {
                        Some(Child::Chase(c)) if matches!(c.state, JoinState::Resting) => {
                            c.cancel_now()
                        }
                        _ => out,
                    };
                }
                if !self.beside.is_empty() {
                    return out;
                }
                self.let_go();
                if self.amid {
                    self.amid = false;
                    self.stage = Stage::Work;
                } else if self.is_last() || !self.plan.carry {
                    self.stage = Stage::Taking(None);
                } else {
                    self.next_slice();
                }
                self.step(now_ms)
            }
        }
    }

    /// Everything that rests is pulled.
    fn wind(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        self.stage = Stage::Winding;
        let mut out = self
            .child
            .as_mut()
            .map(|child| child.wind_down(now_ms))
            .unwrap_or_default();
        for (_, child, until) in &mut self.beside {
            *until = now_ms;
            out.extend(child.wind_down(now_ms));
        }
        out
    }

    fn start_child(&mut self, sz: Decimal, now_ms: u64) -> Vec<ExecCmd> {
        let Ok(mut child) = self.hire(sz, now_ms) else {
            return Vec::new();
        };
        let out = self
            .last
            .as_ref()
            .map(|(raw, view)| child.on_book(raw, view, now_ms))
            .unwrap_or_default();
        self.child = Some(child);
        out
    }

    /// The ways that show a part of the size at a time.
    fn step_clips(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        if let Some((sz, px)) = self.prey(now_ms) {
            self.amid = true;
            if sz > self.free() {
                // the size is in the resting order: that one goes first
                return self.wind(now_ms);
            }
            self.hit_ms = now_ms;
            return self.take_to(sz, px);
        }
        let left = self.total - self.filled();
        let (want, sz) = if self.plan.way == ParentWay::Pace {
            let due = self.traded * Decimal::from(self.plan.pace_pct) / Decimal::ONE_HUNDRED;
            let behind = px::round_sz(due.min(self.total) - self.filled(), self.spec.sz_decimals);
            if behind > self.part() {
                self.amid = true;
                if self.child.is_some() {
                    return self.wind(now_ms);
                }
                return self.take(behind.min(left));
            }
            // not for crumbs: a fifth of a part, or all that is left
            let least = self.part() / Decimal::from(5);
            (behind >= least.min(left), behind)
        } else if self.child.is_some() {
            (false, Decimal::ZERO)
        } else {
            let clip =
                self.usual_depth() * Decimal::from(self.plan.clip_pct) / Decimal::ONE_HUNDRED;
            let clip = px::round_sz(clip, self.spec.sz_decimals);
            (true, clip)
        };
        if let Some(Child::Chase(c)) = self.child.as_mut() {
            if matches!(c.state, JoinState::Resting) && c.filled() >= c.total {
                return c.cancel_now();
            }
            return Vec::new();
        }
        let sz = if self.sendable(left - sz) { sz } else { left };
        if !want || !self.sendable(sz) || self.children + 1 >= MAX_CHILDREN {
            return Vec::new();
        }
        self.start_child(sz, now_ms)
    }
}

impl Strategy for Parent {
    fn on_book(&mut self, raw: &Book, view: &L2Book, now_ms: u64) -> Vec<ExecCmd> {
        self.last = Some((raw.clone(), view.clone()));
        if self.mid0.is_none() {
            self.mid0 = self.mid();
        }
        if let (Some(bid), Some(ask)) = (raw.bids.first(), raw.asks.first()) {
            self.depth.push_back((now_ms, (bid.1 + ask.1) / 2));
            while self.depth.front().is_some_and(|d| d.0 + DEPTH_MS < now_ms) {
                self.depth.pop_front();
            }
        }
        let mut out = self
            .child
            .as_mut()
            .map(|child| child.on_book(raw, view, now_ms))
            .unwrap_or_default();
        for (_, child, _) in &mut self.beside {
            out.extend(child.on_book(raw, view, now_ms));
        }
        out.extend(self.step(now_ms));
        out
    }
    fn on_tick(&mut self, now_ms: u64) -> Vec<ExecCmd> {
        let mut out = match self.child.as_mut() {
            Some(Child::Chase(c)) => c.on_tick(now_ms),
            Some(Child::Smart(c)) => c.on_tick(now_ms),
            Some(Child::Twap(t)) => t.on_tick(now_ms),
            None => Vec::new(),
        };
        out.extend(self.step(now_ms));
        out
    }
    fn on_trade(&mut self, trade: &Trade, now_ms: u64) {
        self.traded += trade.sz;
        if self.plan.way == ParentWay::SmartMaker {
            let (price, size) = (px_f(trade.px), px_f(trade.sz));
            self.flow.on_trade(now_ms, price, size, trade.side == "B");
        }
        match self.child.as_mut() {
            Some(Child::Smart(c)) => c.on_trade(trade, now_ms),
            Some(Child::Twap(t)) => t.on_trade(trade, now_ms),
            _ => {}
        }
    }
    fn on_exec_result(&mut self, req_id: u64, result: ExecResult, now_ms: u64) -> Vec<ExecCmd> {
        if req_id >= TAKE_REQ {
            if self.stage == Stage::Taking(Some(req_id)) {
                if let ExecResult::Filled { total_sz, .. } = result {
                    self.before += total_sz;
                }
                if std::mem::take(&mut self.amid) {
                    self.stage = Stage::Work;
                    return self.step(now_ms);
                }
                let over = now_ms >= self.start_ms + self.plan.duration_ms
                    || self.plan.way == ParentWay::Take;
                if self.plan.way == ParentWay::HlTwap && !self.is_last() {
                    // a part that came short is made up for by the next ones
                    self.next_slice();
                } else if over || self.is_last() {
                    self.last_takes += 1;
                    self.stage = if self.last_takes >= LAST_TAKES {
                        Stage::Done
                    } else {
                        // the rest is taken from the next book
                        Stage::Taking(None)
                    };
                } else {
                    self.next_slice();
                }
            }
            return Vec::new();
        }
        let mut out = match self.child_of((req_id >> 32) as u32) {
            Some(Child::Chase(c)) => c.on_exec_result(req_id, result, now_ms),
            Some(Child::Smart(c)) => c.on_exec_result(req_id, result, now_ms),
            Some(Child::Twap(t)) => t.on_exec_result(req_id, result, Timing::default(), now_ms),
            None => Vec::new(),
        };
        out.extend(self.step(now_ms));
        out
    }
    fn on_fill(&mut self, fill: &Fill, now_ms: u64) -> Vec<ExecCmd> {
        let parsed = fill.cloid.and_then(|cloid| parse_cloid(&cloid));
        // the parent's own orders are counted by their answers
        if parsed.is_some_and(|(engine, leg, _)| engine == self.id && leg == TAKE_LEG) {
            return Vec::new();
        }
        let number = parsed.map_or(0, |(engine, _, _)| engine >> CHILD_SHIFT);
        let mut out = match self.child_of(number) {
            Some(Child::Chase(c)) => c.on_fill(fill, now_ms),
            Some(Child::Smart(c)) => c.on_fill(fill, now_ms),
            Some(Child::Twap(t)) => t.on_fill(fill, now_ms),
            None => Vec::new(),
        };
        out.extend(self.step(now_ms));
        out
    }
    fn on_order_final(&mut self, cloid: &Cloid, filled: Decimal, now_ms: u64) -> Vec<ExecCmd> {
        let parsed = parse_cloid(cloid);
        if parsed.is_some_and(|(engine, _, _)| engine == self.id) {
            return Vec::new();
        }
        let number = parsed.map_or(0, |(engine, _, _)| engine >> CHILD_SHIFT);
        let mut out = match self.child_of(number) {
            Some(Child::Chase(c)) => c.on_order_final(cloid, filled, now_ms),
            Some(Child::Smart(c)) => c.on_order_final(cloid, filled, now_ms),
            Some(Child::Twap(t)) => t.on_order_final(cloid, filled, now_ms),
            None => Vec::new(),
        };
        out.extend(self.step(now_ms));
        out
    }
    fn set_paused(&mut self, paused: bool, now_ms: u64) -> Vec<ExecCmd> {
        self.paused = paused;
        // a child that is winding down stays stopped
        if self.stage == Stage::Winding && !paused {
            return Vec::new();
        }
        let coin = self.spec.coin.clone();
        let mut out = match self.child.as_mut() {
            Some(Child::Chase(c)) => c.set_paused(paused, now_ms),
            Some(Child::Smart(c)) => c.set_paused(paused, now_ms),
            Some(Child::Twap(t)) => t.set_paused(&coin, paused, now_ms),
            None => Vec::new(),
        };
        for (_, child, until) in &mut self.beside {
            if let Child::Chase(c) = child {
                // one whose time is over stays stopped
                if paused || now_ms < *until {
                    out.extend(c.set_paused(paused, now_ms));
                }
            }
        }
        out
    }
    fn state(&self) -> RoundState {
        if self.stage == Stage::Done {
            RoundState::Done
        } else {
            RoundState::Working
        }
    }
    fn counts(&self) -> RoundCounts {
        self.counts
    }
}
