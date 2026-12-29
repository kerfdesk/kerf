// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The core's side of the routed tasks (split orders, the Passive TWAP), the venue advisor, the
//! position protectors and two small desk helpers (size from margin, cancel one market).
//!
//! A routed task works one or more markets. Its first venue's orders carry the task's own id,
//! every other venue an id of its own (`venue_owner` maps it back), so the fills of a venue find
//! both the task and that venue's exchange stop by the id in the client order id.

use super::*;
use hl_engines::passive_twap::{plan_slices, PassiveTwap, SliceMode, TwapConfig};
use hl_engines::position_protector::{
    PositionProtector, ProtectConfig, ProtectFees, ANSWER_TIMEOUT_MS,
};
use hl_engines::smart_router::{RouterConfig, RouterVenue, SmartRouter};
use hl_engines::venue::{Route, VenueQuote, VenueSet, VenueTerms};
use hl_engines::RoutedTask;

/// Share of the free margin a `%` size button uses at 100 %: the rest covers fees and a price
/// move between the click and the fills.
const MARGIN_RESERVE: f64 = 0.95;
/// "1 engine", "2 engines".
fn counted(n: usize, what: &str) -> String {
    format!("{n} {what}{}", if n == 1 { "" } else { "s" })
}

/// A stop move a protector asked for, until the exchange has answered it.
pub(super) struct PendingStopMove {
    pub(super) stop_px: f64,
    sent_ms: u64,
    /// the stops that were moved, with the levels they had before: put back if the move is refused
    moved: Vec<(u32, BracketConfig)>,
}

/// Protectors kept at most (one per market with a position).
const MAX_PROTECTORS: usize = 32;
/// What a stop move says when the position closed while it was on its way.
pub(super) const STOP_MOVE_ABORTED: &str = "stop move aborted: position already closed";
/// Stop moves by protectors, over the whole desk, are at least this far apart.
const STOP_MOVE_SPACING_MS: u64 = 1_000;
/// Markets followed for scripts at most (`ApiRequest::Warm` and the venues of a split).
pub(super) const MAX_WARM: usize = 16;

#[derive(Debug, Clone, Deserialize)]
pub struct TwapParams {
    pub coin: String,
    pub is_buy: bool,
    /// Size in USD notional (converted at the current mid)...
    pub usd: Option<f64>,
    /// ...or in contracts / shares.
    pub size: Option<f64>,
    pub duration_min: f64,
    /// Length of a slice window in seconds (`None`: picked from the duration).
    pub slice_interval_s: Option<f64>,
    /// Vary release times by +-20 % and slice sizes by +-15 %.
    #[serde(default = "default_true")]
    pub randomize: bool,
    /// Price Guard: the highest price to buy at / the lowest to sell at.
    pub price_guard: Option<f64>,
    #[serde(default)]
    pub mode: SliceMode,
    pub max_spread_bps: Option<f64>,
    /// Split across the valid deployers of the same contract.
    #[serde(default)]
    pub split: bool,
    #[serde(default)]
    pub offset_ticks: i32,
    #[serde(default = "default_max_chase")]
    pub max_chase_bps: f64,
    pub shield_enabled: Option<bool>,
    pub exchange_stop: Option<BracketConfig>,
    /// Adaptive Slice: slices sized and timed on the live book (`None`: the even schedule).
    #[serde(default)]
    pub adaptive: Option<hl_engines::passive_twap::AdaptiveSlice>,
    /// The other side of the price corridor: past it the task waits (a bot's `slice`).
    #[serde(skip)]
    pub far_px: Option<Decimal>,
    /// What is left when the time is up is not taken.
    #[serde(skip)]
    pub leave_rest: bool,
}

/// What a line dragged on the candle chart is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MoveKind {
    Sl,
    Tp,
    Limit,
}

/// Lines a desk moves at once, at most (each waits for the cancel of its old order).
const MAX_LIMIT_MOVES: usize = 64;

/// A 1-click limit order being moved on the chart: its cancel is on its way, and the new order goes
/// out only once the cancel is confirmed, never next to the old one.
pub(super) struct LimitMove {
    coin: String,
    oid: u64,
    is_buy: bool,
    /// left on the old order, less what filled while its cancel was on its way
    left: Decimal,
    from_px: Decimal,
    to_px: Decimal,
    /// Live: when the exchange confirmed the cancel. The new order then waits for the order
    /// stream to say what was left - a fill can reach the stream after the cancel's answer.
    canceled_ms: Option<u64>,
}

/// How long a confirmed cancel waits for the order stream before the move gives up.
const LIMIT_MOVE_STREAM_WAIT_MS: u64 = 5_000;

/// Where a line may be dropped: a stop-loss or take-profit on the safe side of every price the desk
/// knows (the book's mid and the exchange's mark, which its triggers fire on), a limit order short
/// of the touch. Beyond, a stop would close the position at once and a limit would take liquidity.
/// `long_or_buy`: the position is long (stops), the order buys (limits).
pub fn chart_level_check(
    kind: MoveKind,
    long_or_buy: bool,
    level: f64,
    prices: &[f64],
) -> Result<(), String> {
    let prices: Vec<f64> = prices
        .iter()
        .copied()
        .filter(|p| p.is_finite() && *p > 0.0)
        .collect();
    if prices.is_empty() {
        return Err("no price for this market yet".into());
    }
    let (low, high) = prices.iter().fold((f64::INFINITY, 0.0f64), |(lo, hi), p| {
        (lo.min(*p), hi.max(*p))
    });
    let shown = |v: f64| format!("{}", (v * 1e8).round() / 1e8);
    let (below, what, against) = match (kind, long_or_buy) {
        (MoveKind::Sl, true) => (true, "a long's stop", "the price"),
        (MoveKind::Sl, false) => (false, "a short's stop", "the price"),
        (MoveKind::Tp, true) => (false, "a long's take-profit", "the price"),
        (MoveKind::Tp, false) => (true, "a short's take-profit", "the price"),
        (MoveKind::Limit, true) => (true, "a buy limit", "the best ask"),
        (MoveKind::Limit, false) => (false, "a sell limit", "the best bid"),
    };
    let ok = if below { level < low } else { level > high };
    if ok {
        return Ok(());
    }
    let bound = if below { low } else { high };
    let effect = if kind == MoveKind::Limit {
        "it would take liquidity"
    } else {
        "it would close the position at once"
    };
    Err(format!(
        "{what} must stay {} {against} ({}): at {} {effect}",
        if below { "below" } else { "above" },
        shown(bound),
        shown(level)
    ))
}

/// A resting order the chart may move by itself: one of the desk's own 1-click limit orders. An
/// engine's orders are re-priced by the engine, and orders from other apps are not the desk's.
fn limit_movable(order: &OrderView) -> bool {
    order.trigger_px.is_none()
        && order
            .cloid
            .as_ref()
            .and_then(parse_cloid)
            .is_some_and(|(engine, leg, _)| engine == 0 && leg == ONE_CLICK_LEG)
}

/// A size worked on one venue or split across deployers: where it goes and how much it is.
struct RoutePlan {
    venues: Vec<RouterVenue>,
    /// the first venue's market, its price and lot
    spec: MarketSpec,
    mid: f64,
    total: Decimal,
}

/// The dollars `pct` percent of the free margin can open: every leg needs `weight / leverage` of
/// margin per dollar of the first leg, and a reserve stays for fees and slippage.
pub fn usd_from_margin(available_usd: f64, pct: f64, legs: &[(u32, f64)]) -> Result<f64, String> {
    if !pct.is_finite() || pct <= 0.0 || pct > 100.0 {
        return Err("the share must be between 0 and 100 %".into());
    }
    if !available_usd.is_finite() || available_usd <= 0.0 {
        return Err("no free margin on this account".into());
    }
    let margin_per_usd: f64 = legs
        .iter()
        .map(|(leverage, weight)| weight.max(0.0) / f64::from((*leverage).max(1)))
        .sum();
    if !margin_per_usd.is_finite() || margin_per_usd <= 0.0 {
        return Err("no market to size for".into());
    }
    Ok(available_usd * MARGIN_RESERVE * pct / 100.0 / margin_per_usd)
}

impl Core {
    pub(super) fn task_owners(&self) -> Vec<Owner> {
        self.routers
            .keys()
            .map(|id| Owner::Router(*id))
            .chain(self.twaps.keys().map(|id| Owner::Twap(*id)))
            .collect()
    }

    pub(super) fn task_mut(&mut self, owner: Owner) -> Option<&mut dyn RoutedTask> {
        match owner {
            Owner::Router(id) => self
                .routers
                .get_mut(&id)
                .map(|task| task as &mut dyn RoutedTask),
            Owner::Twap(id) => self
                .twaps
                .get_mut(&id)
                .map(|task| task as &mut dyn RoutedTask),
            _ => None,
        }
    }

    pub(super) fn task_ref(&self, owner: Owner) -> Option<&dyn RoutedTask> {
        match owner {
            Owner::Router(id) => self.routers.get(&id).map(|task| task as &dyn RoutedTask),
            Owner::Twap(id) => self.twaps.get(&id).map(|task| task as &dyn RoutedTask),
            _ => None,
        }
    }

    /// The routed task that owns orders with this engine id (its own id or one of its venues').
    pub(super) fn task_of_engine(&self, engine_id: u32) -> Option<Owner> {
        if self.routers.contains_key(&engine_id) {
            Some(Owner::Router(engine_id))
        } else if self.twaps.contains_key(&engine_id) {
            Some(Owner::Twap(engine_id))
        } else {
            self.venue_owner.get(&engine_id).copied()
        }
    }

    /// Hands an event to every working routed task (only those on `coin`, if given) and runs
    /// what they return.
    pub(super) fn drive_tasks(
        &mut self,
        coin: Option<&str>,
        mut event: impl FnMut(&mut dyn RoutedTask) -> Vec<ExecCmd>,
    ) {
        if self.routers.is_empty() && self.twaps.is_empty() {
            return;
        }
        for owner in self.task_owners() {
            let Some(task) = self.task_mut(owner) else {
                continue;
            };
            if task.is_terminal()
                || coin.is_some_and(|coin| !task.venues().iter().any(|(_, venue)| *venue == coin))
            {
                continue;
            }
            let commands = event(task);
            self.run_cmds(owner, commands);
        }
    }

    /// Markets the working routed tasks trade.
    pub(super) fn task_coins(&self) -> Vec<String> {
        self.task_owners()
            .into_iter()
            .filter_map(|owner| self.task_ref(owner))
            .filter(|task| !task.is_terminal())
            .flat_map(|task| {
                task.venues()
                    .into_iter()
                    .map(|(_, coin)| coin.to_string())
                    .collect::<Vec<_>>()
            })
            .collect()
    }

    pub(super) fn active_tasks(&self) -> usize {
        self.routers.values().filter(|r| !r.is_terminal()).count()
            + self.twaps.values().filter(|t| !t.is_terminal()).count()
    }

    /// Engine ids whose resting orders belong to a working engine (their own cancel takes them).
    pub(super) fn active_engine_ids(&self) -> HashSet<u32> {
        let mut ids: HashSet<u32> = self
            .chases
            .iter()
            .filter(|(_, c)| !c.is_terminal())
            .map(|(id, _)| *id)
            .chain(
                self.pairs
                    .iter()
                    .filter(|(_, p)| !p.is_terminal())
                    .map(|(id, _)| *id),
            )
            .chain(
                self.ladders
                    .iter()
                    .filter(|(_, l)| !l.is_terminal())
                    .map(|(id, _)| *id),
            )
            .collect();
        for owner in self.task_owners() {
            if let Some(task) = self.task_ref(owner).filter(|task| !task.is_terminal()) {
                ids.extend(task.venues().into_iter().map(|(id, _)| id));
            }
        }
        ids.extend(self.entry_ids_working());
        ids.extend(self.iceberg_ids_working());
        ids.extend(self.reverse_ids_working());
        ids
    }

    /// Stops every working routed task; returns how many.
    pub(super) fn cancel_tasks(&mut self, coin: Option<&str>, now: u64) -> usize {
        let mut stopped = 0;
        self.drive_tasks(coin, |task| {
            stopped += 1;
            task.cancel(now)
        });
        stopped
    }

    /// Finished routed tasks beyond the cap leave the list; their savings stay in the session.
    pub(super) fn prune_tasks(&mut self) {
        let finished: Vec<u32> = self
            .routers
            .iter()
            .filter(|(_, r)| r.is_terminal())
            .map(|(id, _)| *id)
            .collect();
        if finished.len() > MAX_FINISHED_ENGINES {
            for id in &finished[..finished.len() - MAX_FINISHED_ENGINES] {
                self.drop_task(Owner::Router(*id));
            }
        }
        let finished: Vec<u32> = self
            .twaps
            .iter()
            .filter(|(_, t)| t.is_terminal())
            .map(|(id, _)| *id)
            .collect();
        if finished.len() > MAX_FINISHED_ENGINES {
            for id in &finished[..finished.len() - MAX_FINISHED_ENGINES] {
                self.drop_task(Owner::Twap(*id));
            }
        }
    }

    /// Removes a finished routed task from the list (false if it is still working or unknown).
    pub(super) fn drop_task(&mut self, owner: Owner) -> bool {
        if !self.task_ref(owner).is_some_and(|task| task.is_terminal()) {
            return false;
        }
        match owner {
            Owner::Router(id) => {
                if let Some(router) = self.routers.remove(&id) {
                    for part in router.savings_parts() {
                        self.stats.archived_savings_usd += part.saved_usd;
                        self.stats.archived.add(&part);
                    }
                    for part in router.shield_parts() {
                        self.stats.archived_shield.add(&part);
                    }
                }
            }
            Owner::Twap(id) => {
                if let Some(twap) = self.twaps.remove(&id) {
                    let totals = twap.savings_totals();
                    self.stats.archived_savings_usd += totals.saved_usd;
                    self.stats.archived.merge(&totals);
                    self.stats.archived_twap.merge(&totals);
                    for part in twap.shield_parts() {
                        self.stats.archived_shield.add(&part);
                    }
                }
            }
            _ => return false,
        }
        self.venue_owner.retain(|_, task| *task != owner);
        true
    }

    /// Savings of every Passive TWAP of the session against taking each slice at its start.
    pub(super) fn twap_totals(&self) -> SavingsTotals {
        let mut totals = self.stats.archived_twap.clone();
        for twap in self.twaps.values() {
            totals.merge(&twap.savings_totals());
        }
        totals
    }

    /// One listing as an order of `usd` sees it now (`personal`: a person's Smart Maker, which
    /// carries no KERF fee; a TWAP's parts do); `None` while its data cannot be trusted.
    fn venue_quote(
        &self,
        coin: &str,
        is_buy: bool,
        usd: f64,
        personal: bool,
        now: u64,
    ) -> Option<VenueQuote> {
        if self.staleness(coin, now).is_some() {
            return None;
        }
        let market = self.universe.get(coin).filter(|m| !m.is_delisted)?;
        let funding = self
            .ctxs
            .get(coin)
            .copied()
            .or(market.ctx)
            .map_or(0.0, |ctx| ctx.funding);
        let terms = VenueTerms {
            maker_fee: market.fees.maker,
            taker_fee: market.fees.taker,
            builder_fee: if personal {
                self.free_stamp(coin).rate()
            } else {
                self.fee_stamp(coin).rate()
            },
            funding,
            growth_mode: market.growth_mode,
            isolated_only: market.isolated_only(),
        };
        VenueQuote::from_book(self.books.get(coin)?, is_buy, usd, terms)
    }

    /// `coin` and the other deployers' listings of the same contract that can take an order now:
    /// live data, not held by the guard, same unit (the set drops the rest).
    fn venue_set(
        &self,
        coin: &str,
        is_buy: bool,
        usd: f64,
        personal: bool,
        now: u64,
    ) -> Result<VenueSet, String> {
        let primary = self
            .venue_quote(coin, is_buy, usd, personal, now)
            .ok_or_else(|| format!("{coin}: no live order book yet"))?;
        let others = self
            .universe
            .alternatives(coin)
            .into_iter()
            .filter(|m| !self.reduce_only.contains(&m.coin) && !self.paused.contains(&m.coin))
            .filter_map(|m| self.venue_quote(&m.coin, is_buy, usd, personal, now))
            .collect();
        Ok(VenueSet::new(is_buy, usd, primary, others))
    }

    /// The venue advisor: the comparison for one order, the better venue if there is one, and
    /// whether the order could be split.
    pub(super) fn venues_view(
        &self,
        coin: &str,
        is_buy: bool,
        usd: f64,
        taker: bool,
        now: u64,
    ) -> Result<Value, String> {
        if self.universe.get(coin).is_none() {
            return Err(format!("unknown market {coin}"));
        }
        if !usd.is_finite() || usd <= 0.0 {
            return Err("enter a size".into());
        }
        let Ok(set) = self.venue_set(coin, is_buy, usd, true, now) else {
            return Ok(
                json!({ "coin": coin, "taker": taker, "advice": null, "rows": [], "valid_venues": 0, "split": false, "mismatched": 0 }),
            );
        };
        let set = if taker { set.for_taker() } else { set };
        Ok(json!({
            "taker": taker,
            "coin": coin,
            "advice": set.advise(),
            "rows": set.rows(),
            "valid_venues": set.valid_venues(),
            "split": set.route().is_split(),
            "mismatched": set.mismatched(),
        }))
    }

    /// Where a new task of this size goes; `personal`: a person's Smart Maker, not a TWAP. Nothing is reserved yet: the ids are taken by
    /// [`Core::launch_task`].
    #[allow(clippy::too_many_arguments)]
    fn plan_route(
        &self,
        coin: &str,
        is_buy: bool,
        usd: Option<f64>,
        size: Option<f64>,
        split: bool,
        personal: bool,
        now: u64,
    ) -> Result<RoutePlan, String> {
        if self.universe.get(coin).is_none() {
            return Err(format!("unknown market {coin}"));
        }
        self.require_fresh(coin, now)?;
        let mid = self
            .mid_of(coin)
            .ok_or("no price for this market yet - select it and retry")?;
        let notional = match (size, usd) {
            (Some(size), _) if size > 0.0 => size * mid,
            (_, Some(usd)) if usd > 0.0 => usd,
            _ => return Err("enter a size".into()),
        };
        if !notional.is_finite() {
            return Err("enter a size".into());
        }
        let route = if split {
            let route = self
                .venue_set(coin, is_buy, notional, personal, now)?
                .route();
            if !route.is_split() {
                return Err("no other deployer of this contract can take a share right now (no live book yet, thin, held by the guard or a different unit) - retry in a few seconds or start it on this market alone".into());
            }
            route
        } else {
            Route::solo(coin)
        };
        for leg in route.legs() {
            if self.reduce_only.contains(leg.coin()) {
                return Err(format!(
                    "HIP-3 Guard has {} in reduce-only mode",
                    leg.coin()
                ));
            }
        }
        let first = route.legs()[0].coin();
        let spec = self
            .market_spec(first)
            .ok_or_else(|| format!("unknown market {first}"))?;
        let mid = self
            .mid_of(first)
            .ok_or("no price for this market yet - select it and retry")?;
        let total = match size {
            Some(size) if size > 0.0 => px::round_sz(px::from_f64(size), spec.sz_decimals),
            _ => hl_engines::size_for_usd(notional, mid, spec.sz_decimals),
        };
        if to_f64(total) * mid < hl_engines::MIN_ORDER_NOTIONAL {
            return Err("order must be worth at least $10".into());
        }
        let mut venues = Vec::new();
        for (i, leg) in route.legs().iter().enumerate() {
            let spec = self
                .market_spec(leg.coin())
                .ok_or_else(|| format!("unknown market {}", leg.coin()))?;
            // the split of a person's Smart Maker carries no KERF fee; a TWAP's parts do
            let fee = if personal {
                self.free_stamp(leg.coin())
            } else {
                self.fee_stamp(leg.coin())
            };
            venues.push(RouterVenue::new(
                leg,
                self.next_engine_id + i as u32,
                spec,
                fee,
            )?);
        }
        Ok(RoutePlan {
            venues,
            spec,
            mid,
            total,
        })
    }

    /// Quoting settings shared by the split orders and the TWAP.
    fn router_config(
        &self,
        is_buy: bool,
        offset_ticks: i32,
        max_chase_bps: f64,
        shield_enabled: Option<bool>,
        now: u64,
    ) -> RouterConfig {
        let mut config = RouterConfig::new(is_buy, Decimal::ZERO);
        config.offset_ticks = offset_ticks.clamp(-5, 20);
        config.max_chase_bps = max_chase_bps.clamp(0.0, 10_000.0);
        // live and paper alike: both report final order statuses
        config.await_order_final = true;
        // the exchange's book shows the desk's orders; the market data a paper desk reads does not
        config.own_in_book = self.exec_mode == ExecMode::Live;
        // Live, every re-price is cancel + replace: the size of a venue is exact only once its
        // old order's final status is in, and every order carries the builder code.
        config.reprice_mode = match self.exec_mode {
            ExecMode::Live => RepriceMode::CancelReplace,
            ExecMode::Paper => self.reprice_mode(),
        };
        if let Some(on) = shield_enabled {
            config.shield.enabled = on;
        }
        config.seed = now ^ (u64::from(self.next_engine_id) << 40) ^ 0x5DEE_CE66_D1CE_4E5B;
        config
    }

    /// Takes the ids of a new routed task's venues, gives each venue its exchange stop, hands
    /// the task the books it can start on, and runs its first commands.
    fn launch_task(&mut self, owner: Owner, is_buy: bool, stop: Option<BracketConfig>, now: u64) {
        let venues: Vec<(u32, String)> = self
            .task_ref(owner)
            .map(|task| {
                task.venues()
                    .into_iter()
                    .map(|(id, coin)| (id, coin.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        self.next_engine_id += venues.len() as u32;
        let mut start: Vec<(String, bool, Option<L2Book>)> = Vec::new();
        for (index, (id, coin)) in venues.iter().enumerate() {
            if index > 0 {
                self.venue_owner.insert(*id, owner);
            }
            if let (Some(cfg), Some(spec)) = (stop.clone(), self.market_spec(coin)) {
                self.brackets
                    .insert(*id, Bracket::new(*id, spec, is_buy, cfg));
            }
            start.push((
                coin.clone(),
                self.market_held(coin),
                self.books.get(coin).cloned(),
            ));
        }
        let mut commands = Vec::new();
        if let Some(task) = self.task_mut(owner) {
            for (coin, held, book) in &start {
                if *held {
                    commands.extend(task.set_paused(coin, true, now));
                }
                if let Some(book) = book {
                    commands.extend(task.on_book(book, now));
                }
            }
        }
        self.resync_subscriptions();
        self.run_cmds(owner, commands);
    }

    /// Every venue gets its own exchange stop from the same settings: a fixed stop price must be
    /// on the safe side of each venue's price, not only of the first one's.
    fn validate_stop_on_venues(
        &self,
        stop: &BracketConfig,
        is_buy: bool,
        plan: &RoutePlan,
    ) -> Result<(), String> {
        stop.validate(is_buy, plan.mid)?;
        // the rungs of a ladder must be worth an order even on the whole size (a venue gets less)
        self.ladder_fits(&plan.spec.coin, stop, is_buy, plan.mid, None, plan.total)?;
        for venue in &plan.venues {
            let mid = self
                .mid_of(venue.coin())
                .ok_or_else(|| format!("no price for {} yet", venue.coin()))?;
            stop.validate(is_buy, mid)
                .map_err(|e| format!("{}: {e}", venue.coin()))?;
        }
        Ok(())
    }

    /// Smart Maker with `Split across valid deployers`.
    pub(super) fn router_start(&mut self, params: &ChaseParams, now: u64) -> Result<Value, String> {
        if params.reduce_only {
            return Err("a split order opens a position on several deployers; a reduce-only order works one market".into());
        }
        if params.slice_usd.is_some_and(|usd| usd > 0.0) {
            return Err("iceberg slices and split routing cannot be combined".into());
        }
        self.follow_alternatives(&params.coin, now);
        let plan = self.plan_route(
            &params.coin,
            params.is_buy,
            params.usd,
            params.size,
            true,
            true,
            now,
        )?;
        if let Some(stop) = &params.exchange_stop {
            self.validate_stop_on_venues(stop, params.is_buy, &plan)?;
        }
        // a split order works on other markets than the position's: it is an entry whichever way it faces
        let usd = self.market_usd(
            &params.coin,
            to_f64(plan.total),
            Written::market(params.is_buy, Some(plan.mid)),
        );
        self.tilt_entry(&params.coin, usd, now)?;
        let mut config = self.router_config(
            params.is_buy,
            params.offset_ticks,
            params.max_chase_bps,
            params.shield_enabled,
            now,
        );
        config.total_sz = plan.total;
        config.zero_overfill = params.zero_overfill;
        if let Some(ms) = params.min_requote_ms {
            config.min_requote_ms = ms.clamp(50, 10_000);
        }
        let id = plan.venues[0].id();
        let coins: Vec<String> = plan.venues.iter().map(|v| v.coin().to_string()).collect();
        let router = SmartRouter::new(id, config, plan.venues, now)?;
        self.routers.insert(id, router);
        self.launch_task(
            Owner::Router(id),
            params.is_buy,
            params.exchange_stop.clone(),
            now,
        );
        Ok(json!({ "id": id, "venues": coins }))
    }

    fn twap_config(
        &self,
        params: &TwapParams,
        plan: &RoutePlan,
        now: u64,
    ) -> Result<(TwapConfig, RouterConfig), String> {
        if !params.duration_min.is_finite() || params.duration_min <= 0.0 {
            return Err("enter a duration in minutes".into());
        }
        let duration_ms = (params.duration_min * 60_000.0).round() as u64;
        let slice_interval_ms = match params.slice_interval_s {
            Some(seconds) if seconds.is_finite() && seconds > 0.0 => {
                Some((seconds * 1_000.0).round() as u64)
            }
            Some(_) => return Err("the slice interval must be a number of seconds".into()),
            None => None,
        };
        let mut quoting = self.router_config(
            params.is_buy,
            params.offset_ticks,
            params.max_chase_bps,
            params.shield_enabled,
            now,
        );
        // the way that was measured has no shield: in the default mode it is on only if asked for
        if params.mode == SliceMode::Carry && params.shield_enabled.is_none() {
            quoting.shield.enabled = false;
        }
        quoting.price_limit = match params.price_guard {
            Some(guard) if guard.is_finite() && guard > 0.0 => {
                Some(px::from_f64(guard).round_dp(9))
            }
            Some(_) => return Err("the Price Guard must be a price above zero".into()),
            None => None,
        };
        quoting.far_limit = params.far_px;
        quoting.max_spread_bps = match params.max_spread_bps {
            Some(bps) if bps.is_finite() && (0.1..=1_000.0).contains(&bps) => Some(bps),
            Some(_) => return Err("the Max Spread Guard must be between 0.1 and 1,000 bps".into()),
            None => None,
        };
        let config = TwapConfig {
            total_sz: plan.total,
            duration_ms,
            slice_interval_ms,
            randomize: params.randomize,
            mode: params.mode,
            seed: now ^ (u64::from(self.next_engine_id) << 36) ^ 0x1F83_D9AB_FB41_BD6B,
            taker_fee: plan.spec.taker_fee,
            maker_fee: plan.spec.maker_fee,
            fee: self.fee_stamp(&plan.spec.coin),
            adaptive: params.adaptive.map(|a| a.checked()).transpose()?,
            leave_rest: params.leave_rest,
        };
        Ok((config, quoting))
    }

    /// A split needs the other deployers' books. From the desk they are followed with the
    /// selected market; a script's task starts following them here, for a minute.
    fn follow_alternatives(&mut self, coin: &str, now: u64) {
        // the same bound as `ApiRequest::Warm`: a script cannot subscribe the whole universe
        let room = MAX_WARM.saturating_sub(self.warm.len());
        let others: Vec<String> = self
            .universe
            .alternatives(coin)
            .into_iter()
            .map(|m| m.coin.clone())
            .filter(|c| !self.fine_subs.contains(c) && !self.warm.contains_key(c))
            .take(room.min(4))
            .collect();
        if others.is_empty() {
            return;
        }
        for coin in others {
            self.warm.insert(coin, now + 60_000);
        }
        self.resync_subscriptions();
    }

    pub(super) fn twap_start(&mut self, params: &TwapParams, now: u64) -> Result<Value, String> {
        if params.split {
            self.follow_alternatives(&params.coin, now);
        }
        let plan = self.plan_route(
            &params.coin,
            params.is_buy,
            params.usd,
            params.size,
            params.split,
            false,
            now,
        )?;
        if let Some(stop) = &params.exchange_stop {
            self.validate_stop_on_venues(stop, params.is_buy, &plan)?;
        }
        let size = to_f64(plan.total);
        let usd = self.market_usd(
            &params.coin,
            size,
            Written::market(params.is_buy, Some(plan.mid)),
        );
        let closes = if params.split {
            self.tilt_entry(&params.coin, usd, now)?;
            false
        } else {
            self.tilt_gate(&params.coin, params.is_buy, Some(size), usd, now)?
        };
        let (config, mut quoting) = self.twap_config(params, &plan, now)?;
        quoting.reduce_only = closes;
        let id = plan.venues[0].id();
        let coins: Vec<String> = plan.venues.iter().map(|v| v.coin().to_string()).collect();
        let engines: Vec<u32> = plan.venues.iter().map(|v| v.id()).collect();
        let total = plan.total;
        let twap = PassiveTwap::new(
            id,
            config,
            quoting,
            plan.venues,
            plan.spec.sz_decimals,
            plan.mid,
            now,
        )?;
        let slices = twap.plan();
        self.twaps.insert(id, twap);
        // what only closes has no position to protect
        let stop = params.exchange_stop.clone().filter(|_| !closes);
        self.launch_task(Owner::Twap(id), params.is_buy, stop, now);
        self.note_estimate(
            estimate_desk::EstimateFor::Task(engines),
            &params.coin,
            params.is_buy,
            total,
            hl_engines::estimate::WayKind::Twap,
            None,
            if params.duration_min.is_finite() && params.duration_min > 0.0 {
                params.duration_min * 60.0
            } else {
                estimate_desk::TWAP_DEFAULT_S
            },
            now,
        );
        Ok(
            json!({ "id": id, "venues": coins, "slices": slices.slices, "slice_interval_ms": slices.interval_ms }),
        )
    }

    /// What a TWAP with these settings would do, and what it is expected to save against taking
    /// every slice: the book impact of one slice plus the fee difference, per slice.
    pub(super) fn twap_preview(&self, params: &TwapParams, now: u64) -> Result<Value, String> {
        let market = self
            .universe
            .get(&params.coin)
            .ok_or_else(|| format!("unknown market {}", params.coin))?;
        let mid = self
            .mid_of(&params.coin)
            .ok_or("no price for this market yet - select it and retry")?;
        let usd = match (params.size, params.usd) {
            (Some(size), _) if size > 0.0 => size * mid,
            (_, Some(usd)) if usd > 0.0 => usd,
            _ => return Err("enter a size".into()),
        };
        let interval = params
            .slice_interval_s
            .filter(|s| s.is_finite() && *s > 0.0)
            .map(|s| (s * 1_000.0).round() as u64);
        let duration_ms = if params.duration_min.is_finite() && params.duration_min > 0.0 {
            (params.duration_min * 60_000.0).round() as u64
        } else {
            0
        };
        let plan = plan_slices(
            usd,
            duration_ms,
            interval.or(params.mode.auto_interval_ms(params.adaptive.is_some())),
        )?;
        let slice_usd = usd / plan.slices as f64;
        let fee = self.fee_stamp(&params.coin);
        let impact = self
            .books
            .get(&params.coin)
            .filter(|_| self.staleness(&params.coin, now).is_none())
            .and_then(|book| {
                book_impact(
                    book,
                    params.is_buy,
                    px::from_f64(slice_usd / mid),
                    market.sz_decimals,
                    market.fees.taker,
                    market.fees.maker,
                    fee,
                )
            });
        // what the slices pay while they wait, so that the saving is not promised too high
        let drift = hl_engines::estimate::passive_drift_bps(
            self.flow_reading(&params.coin, params.is_buy, now)
                .and_then(|f| f.vol_bps),
        );
        Ok(json!({
            "slices": plan.slices,
            "slice_interval_ms": plan.interval_ms,
            "slice_usd": slice_usd,
            "total_usd": usd,
            "est_saved_bps": impact.as_ref().map(|i| i.est_savings_bps - drift),
            "est_saved_usd": impact.as_ref().map(|i| (i.est_savings_bps - drift) / 10_000.0 * usd),
            "taker_cost_bps": impact.as_ref().map(|i| i.taker_cost_bps),
            "passive_cost_bps": impact.as_ref().map(|i| i.maker_cost_bps + drift),
            "book_complete": impact.as_ref().map(|i| i.book_complete),
            "taker_fee_bps": market.fees.taker * 10_000.0,
            "maker_fee_bps": market.fees.maker * 10_000.0,
            "builder_fee_bps": fee.bps(),
        }))
    }

    /// Active exchange stops on this side of a market (one the person removed is none of them, also while its
    /// cancel is on its way: a protector's move would arm it again).
    pub(super) fn stops_of(&self, coin: &str, is_long: bool) -> Vec<u32> {
        let mut ids: Vec<u32> = self
            .brackets
            .iter()
            .filter(|(_, b)| b.coin() == coin && b.is_active() && b.is_long() == is_long)
            .filter(|(_, b)| !b.is_removed())
            .map(|(id, _)| *id)
            .collect();
        ids.sort_unstable();
        ids
    }

    /// The loosest stop-loss armed on the exchange for this position: the one a move improves.
    pub(super) fn loosest_stop(&self, coin: &str, is_long: bool) -> Option<f64> {
        let armed = self
            .stops_of(coin, is_long)
            .into_iter()
            .filter_map(|id| {
                self.brackets
                    .get(&id)
                    .and_then(|b| b.armed_trigger(Tpsl::Sl))
            })
            .map(to_f64);
        if is_long {
            armed.min_by(f64::total_cmp)
        } else {
            armed.max_by(f64::total_cmp)
        }
    }

    pub(super) fn protect(
        &mut self,
        coin: &str,
        cfg: Option<ProtectConfig>,
        now: u64,
    ) -> Result<Value, String> {
        let Some(cfg) = cfg else {
            let Some(mut protector) = self.protectors.remove(coin) else {
                return Err("no protection set on this position".into());
            };
            protector.cancel(now);
            self.protect_pending.remove(coin);
            self.log_exec(
                "manual",
                "protect",
                coin,
                "position protection removed (the exchange stop stays where it is)".into(),
                "removed".into(),
                true,
                Timing::default(),
            );
            self.state_dirty = true;
            return Ok(json!({ "removed": true }));
        };
        cfg.validate()?;
        let position = self.held_now(coin);
        if position.is_zero() {
            return Err(self.no_position(coin));
        }
        let market = self
            .universe
            .get(coin)
            .ok_or_else(|| format!("unknown market {coin}"))?;
        let entry = self
            .entry_of(coin)
            .ok_or("no entry price for this position yet")?;
        if !self.protectors.contains_key(coin) && self.protectors.len() >= MAX_PROTECTORS {
            return Err(format!(
                "at most {MAX_PROTECTORS} positions can be protected at once"
            ));
        }
        // Conservative, like BE: the way in may have been a taker fill, the stop's way out always is.
        let fee = market.fees.taker;
        let protector = PositionProtector::new(
            coin,
            cfg,
            position > Decimal::ZERO,
            entry,
            market.grid(),
            ProtectFees {
                entry: fee,
                exit: fee,
            },
            now,
        )?;
        let snapshot = protector.snapshot();
        let detail = format!("{}: {}", snapshot.badge, snapshot.message);
        self.protectors.insert(coin.to_string(), protector);
        self.protect_pending.remove(coin);
        self.log_exec(
            "manual",
            "protect",
            coin,
            detail,
            "armed".into(),
            true,
            Timing::default(),
        );
        self.resync_subscriptions();
        self.state_dirty = true;
        serde_json::to_value(snapshot).map_err(|e| e.to_string())
    }

    /// Once a second: every protector learns its position, whether its market data is live, and
    /// what became of the stop move it asked for.
    pub(super) fn protect_tick(&mut self, now: u64) {
        self.protect_standing_tick(now);
        if self.protectors.is_empty() {
            return;
        }
        let coins: Vec<String> = self.protectors.keys().cloned().collect();
        for coin in coins {
            let signed = self.held_now(&coin);
            let entry = self.entry_of(&coin).unwrap_or(0.0);
            let stale = self.staleness(&coin, now).is_some();
            let Some(protector) = self.protectors.get_mut(&coin) else {
                continue;
            };
            protector.on_position(signed, entry, now);
            protector.set_paused(stale, now);
            self.settle_stop_move(&coin, now);
            // A take-profit rung that fired while its fill took another way (a restart, a fill
            // read from the account's history) still counts as the first take-profit.
            let rung_done = self
                .brackets
                .values()
                .any(|b| b.coin() == coin && b.config().tp_ladder.iter().any(|rung| rung.done));
            if rung_done {
                self.protect_take_profit(&coin, now);
            }
            // Gone with its position (closed, or flipped to the other side): a finished one stays
            // for its badge only while the position it protected is open.
            let gone = signed.is_zero()
                || self
                    .protectors
                    .get(&coin)
                    .is_some_and(|p| (signed > Decimal::ZERO) != p.is_long());
            if gone && self.protectors.get(&coin).is_some_and(|p| p.is_finished()) {
                self.protectors.remove(&coin);
                self.protect_pending.remove(&coin);
            }
        }
    }

    /// Tells the protector of `coin` what became of the stop move it asked for, as soon as that
    /// is known: with the exchange's answer to the stop (`on_exec_done`) or, failing that, on
    /// the next tick. A refused move leaves the stop that rests in charge: its bracket goes back
    /// to the levels it had (and resizes that stop again, or places it again if it is gone), the
    /// reason is logged, and the protector backs off before it asks again.
    pub(super) fn settle_stop_move(&mut self, coin: &str, now: u64) {
        let Some(outcome) = self.stop_move_outcome(coin, now) else {
            return;
        };
        let Some(sent) = self.protect_pending.remove(coin) else {
            return;
        };
        if let Err(reason) = &outcome {
            for (id, before) in &sent.moved {
                if self
                    .brackets
                    .get(id)
                    .is_some_and(|b| b.refused_stop(sent.stop_px).is_some())
                {
                    // the stop goes back; a take-profit moved meanwhile (from the chart) stays
                    let Some(current) = self.brackets.get(id).map(|b| b.config()) else {
                        continue;
                    };
                    let restored = BracketConfig {
                        stop_pct: before.stop_pct,
                        stop_px: before.stop_px,
                        ..current
                    };
                    let commands = self
                        .brackets
                        .get_mut(id)
                        .map(|b| b.restore_config(restored, now))
                        .unwrap_or_default();
                    self.run_cmds(Owner::Bracket(*id), commands);
                }
            }
            let is_long = self.protectors.get(coin).is_some_and(|p| p.is_long());
            let position = self.held_now(coin);
            let open = !position.is_zero() && (position > Decimal::ZERO) == is_long;
            let text = match self.loosest_stop(coin, is_long) {
                // the position went away under the move: nothing is wrong with the stop
                _ if !open => format!(
                    "{STOP_MOVE_ABORTED} (the stop was going to {})",
                    sent.stop_px
                ),
                Some(armed) => format!(
                    "stop not moved to {}: {reason} - the stop at {armed} stays",
                    sent.stop_px
                ),
                None if open => {
                    // Nothing known to rest for an open position: the exchange's own list of
                    // trigger orders is read again at once (live).
                    if self.exec_mode == ExecMode::Live {
                        self.resync_due_ms = Some(now);
                    }
                    format!(
                        "stop not placed at {}: {reason} - the position has no exchange stop",
                        sent.stop_px
                    )
                }
                None => format!("stop not placed at {}: {reason}", sent.stop_px),
            };
            self.log_exec(
                "protect",
                "stop",
                coin,
                text,
                "refused".into(),
                false,
                Timing::default(),
            );
        }
        if let Some(protector) = self.protectors.get_mut(coin) {
            protector.on_move_result_for(sent.stop_px, outcome, now);
        }
        self.state_dirty = true;
    }

    /// What became of the stop move sent for `coin`: confirmed once every stop of the position is
    /// armed at that price or tighter, failed if the exchange refused one (or left it unanswered)
    /// at that price. `None` while open; a move older than the protector's own timeout is dropped
    /// without an answer.
    fn stop_move_outcome(&mut self, coin: &str, now: u64) -> Option<Result<(), String>> {
        let (stop_px, sent_ms) = self
            .protect_pending
            .get(coin)
            .map(|sent| (sent.stop_px, sent.sent_ms))?;
        if now.saturating_sub(sent_ms) >= ANSWER_TIMEOUT_MS {
            self.protect_pending.remove(coin);
            return None;
        }
        let is_long = self.protectors.get(coin)?.is_long();
        let stops = self.stops_of(coin, is_long);
        let mut armed = !stops.is_empty();
        for id in stops {
            let bracket = self.brackets.get(&id)?;
            let at_or_tighter = bracket
                .armed_trigger(Tpsl::Sl)
                .map(to_f64)
                .is_some_and(|px| {
                    if is_long {
                        px >= stop_px - 1e-9
                    } else {
                        px <= stop_px + 1e-9
                    }
                });
            if !at_or_tighter {
                armed = false;
                // the newest placement of this stop, also while the stop it was to replace rests
                if let Some(reason) = bracket.refused_stop(stop_px) {
                    return Some(Err(reason));
                }
                // Nothing of this stop is on its way (the tighter placement the move counted on
                // was refused): waiting would only run into the timeout.
                if !bracket.stop_in_flight() {
                    let position = self.held_now(coin);
                    let open = !position.is_zero() && (position > Decimal::ZERO) == is_long;
                    let reason = if open {
                        "the stop this move waited for was not placed"
                    } else {
                        STOP_MOVE_ABORTED
                    };
                    return Some(Err(reason.into()));
                }
            }
        }
        armed.then_some(Ok(()))
    }

    /// A take-profit of the position on `coin` fired. Auto-BE set to follow the first take-profit
    /// fires, and the stop move goes out at once with the last mark seen (not at the next mark of
    /// the market, which can be seconds away); a mark that leaves no room for the breakeven stop
    /// makes it wait, as always.
    pub(super) fn protect_take_profit(&mut self, coin: &str, now: u64) {
        let Some(protector) = self.protectors.get_mut(coin) else {
            return;
        };
        if !protector.config().mode.after_tp1()
            || !protector.is_watching()
            || protector.memory().tp1_filled
        {
            return;
        }
        protector.on_take_profit(now);
        let mark = protector.last_mark();
        self.state_dirty = true;
        if let Some(mark) = mark {
            self.protect_on_mark(coin, mark, now);
        }
    }

    /// A fresh mark of a protected market.
    pub(super) fn protect_on_mark(&mut self, coin: &str, mark: f64, now: u64) {
        if !self.protectors.get(coin).is_some_and(|p| p.is_watching())
            || self.staleness(coin, now).is_some()
        {
            return;
        }
        let is_long = self.protectors.get(coin).is_some_and(|p| p.is_long());
        let current = self.loosest_stop(coin, is_long);
        let Some(protector) = self.protectors.get_mut(coin) else {
            return;
        };
        let Some(proposal) = protector.on_mark(mark, current, now) else {
            return;
        };
        // Trailing never eats into a low request budget and never adds to a push-back from the
        // exchange: then the move waits (the protector backs off and asks again). Its own step
        // and cooldown keep it to two requests every three seconds otherwise.
        // The protectors of a desk also share one move a second, however many positions trail.
        self.last_stop_move_ms = self.last_stop_move_ms.min(now);
        let result = if !self.limiter.has_headroom(now) {
            Err(format!(
                "{RATE_GUARD}: the request budget is low - the stop move waits"
            ))
        } else if now - self.last_stop_move_ms < STOP_MOVE_SPACING_MS {
            Err("another position's stop was just moved - this one follows shortly".to_string())
        } else {
            self.tighten_stops(coin, is_long, proposal.stop_px, &proposal.reason, now)
        };
        match result {
            Ok(moved) => {
                self.last_stop_move_ms = now;
                self.protect_pending.insert(
                    coin.to_string(),
                    PendingStopMove {
                        stop_px: proposal.stop_px,
                        sent_ms: now,
                        moved,
                    },
                );
            }
            Err(error) => {
                if let Some(protector) = self.protectors.get_mut(coin) {
                    protector.on_move_result_for(proposal.stop_px, Err(error), now);
                }
            }
        }
    }

    /// "Auto-BE" or "Trailing": what the protector of `coin` is, for the logs.
    fn protector_label(&self, coin: &str) -> &'static str {
        match self.protectors.get(coin).map(|p| p.config().mode) {
            Some(hl_engines::position_protector::ProtectMode::Trail { .. }) => "Trailing",
            _ => "Auto-BE",
        }
    }

    /// Moves the exchange stop(s) of a position to `stop_px` - only those that are looser, and a
    /// new stop if the position has none. Never moves a stop toward a loss. Returns the stops it
    /// moved with the levels they had before.
    pub(super) fn tighten_stops(
        &mut self,
        coin: &str,
        is_long: bool,
        stop_px: f64,
        reason: &str,
        now: u64,
    ) -> Result<Vec<(u32, BracketConfig)>, String> {
        let by = format!("protector: {}", self.protector_label(coin));
        let position = self.held_now(coin);
        if position.is_zero() || (position > Decimal::ZERO) != is_long {
            return Err("no position on this side any more".into());
        }
        let mid = self.mid_of(coin).ok_or("no price for this market yet")?;
        self.first_stop_can_be_set(coin, now)?;
        let entry = self.entry_of(coin).unwrap_or(mid);
        let stops = self.stops_of(coin, is_long);
        let mut moved = 0;
        let mut before = Vec::new();
        // The protector works on the whole position. A task's stop that covers only part of it
        // grows to all of it and follows the account from then on: the position keeps one stop,
        // never a second one next to it (with a stop each, their sizes would add up to more than
        // the position). Grown before it moves, so the move places the whole size at once.
        let covered: Decimal = stops
            .iter()
            .filter_map(|id| self.brackets.get(id))
            .map(|b| b.position())
            .sum();
        let whole = stops
            .iter()
            .any(|id| self.brackets.get(id).is_some_and(|b| b.follows_account()));
        let mut grow = (!whole && covered < position.abs())
            .then(|| stops.first().copied())
            .flatten();
        for id in &stops {
            let Some(bracket) = self.brackets.get(id) else {
                continue;
            };
            // The level armed, or one on its way to the exchange (a Set SL not answered yet): the
            // tighter of the two is what the position will have.
            let armed = bracket.armed_trigger(Tpsl::Sl).map(to_f64);
            let placing = bracket
                .snapshot()
                .sl
                .filter(|leg| leg.state == hl_engines::bracket::LegState::Placing)
                .and_then(|leg| leg.trigger_px.parse::<f64>().ok());
            let level = match (armed, placing) {
                (Some(a), Some(p)) => Some(if is_long { a.max(p) } else { a.min(p) }),
                (a, p) => a.or(p),
            };
            let looser = level.is_none_or(|level| {
                if is_long {
                    level < stop_px
                } else {
                    level > stop_px
                }
            });
            if !looser {
                continue;
            }
            let kept = bracket.config();
            let cfg = BracketConfig {
                stop_pct: None,
                stop_px: Some(stop_px),
                tp_pct: kept.tp_pct,
                tp_px: kept.tp_px,
                tp_ladder: kept.tp_ladder.clone(),
            };
            // the rungs stay as they are: one the mark has passed is about to fire
            self.check_stop_levels(coin, Some(*id), &cfg, is_long, entry, mid, Decimal::ZERO)?;
            // only levels that are in force: with a placement on its way they are not yet
            if !bracket.stop_in_flight() {
                before.push((*id, kept));
            }
            if grow == Some(*id) {
                grow = None;
                self.cover_whole_position(*id, coin, position, now);
            }
            let commands = self
                .brackets
                .get_mut(id)
                .map(|b| b.move_levels(cfg, &by, now))
                .unwrap_or_default();
            self.run_cmds(Owner::Bracket(*id), commands);
            moved += 1;
        }
        // that stop is already at the level or tighter: it grows where it is
        if let Some(id) = grow {
            self.cover_whole_position(id, coin, position, now);
        }
        // A position without any stop gets one for all of it.
        if stops.is_empty() {
            let cfg = BracketConfig {
                stop_pct: None,
                stop_px: Some(stop_px),
                tp_pct: None,
                tp_px: None,
                tp_ladder: Vec::new(),
            };
            cfg.validate_for_position(is_long, entry, mid)?;
            let spec = self
                .market_spec(coin)
                .ok_or_else(|| format!("unknown market {coin}"))?;
            let id = self.next_engine_id;
            self.next_engine_id += 1;
            let (mut bracket, commands) =
                Bracket::for_position(id, spec, is_long, cfg, position.abs(), entry, now);
            bracket.set_by_read(self.state_stamp(coin));
            self.brackets.insert(id, bracket);
            self.run_cmds(Owner::Bracket(id), commands);
            moved += 1;
        }
        if moved > 0 {
            self.log_exec(
                "protect",
                "stop",
                coin,
                format!("exchange stop moved by {by} -> {stop_px} ({reason})"),
                "sent".into(),
                true,
                Timing::default(),
            );
        }
        Ok(before)
    }

    /// `/api/orders/move`: the exchange stop-loss or take-profit of the position on `coin`, or one
    /// of the desk's 1-click limit orders (`oid`), to a new price. The price is put on the market's
    /// tick grid here; the answer says where it went.
    pub(super) fn move_order(
        &mut self,
        coin: &str,
        kind: MoveKind,
        px: f64,
        oid: Option<u64>,
        now: u64,
    ) -> Result<Value, String> {
        let grid = self
            .universe
            .get(coin)
            .map(|m| m.grid())
            .ok_or_else(|| format!("unknown market {coin}"))?;
        if !(px.is_finite() && px > 0.0) {
            return Err("the new price must be above zero".into());
        }
        let level = px::round_px(px::from_f64(px), grid, Round::Nearest);
        if level <= Decimal::ZERO {
            return Err("the new price rounds to zero on this market's tick".into());
        }
        if kind != MoveKind::Limit && self.held_now(coin).is_zero() {
            return Err(self.no_position(coin));
        }
        // a level judged against a frozen price could be on the wrong side of the real one
        self.require_fresh(coin, now)?;
        if !self.limiter.has_headroom(now) {
            return Err(format!("{RATE_GUARD}: the request budget is low - nothing was moved, try again in a moment"));
        }
        match kind {
            MoveKind::Sl | MoveKind::Tp => {
                // a rung of a take-profit ladder moves alone
                let rung = oid.and_then(|oid| {
                    let order = self.orders_view().into_iter().find(|o| o.oid == oid)?;
                    self.rung_of_order(&order).map(|(_, rung)| rung)
                });
                // a line of one stop moves that stop only; without an order id every stop of the
                // position moves
                let only = match oid {
                    Some(oid) => Some(
                        self.orders_view()
                            .into_iter()
                            .find(|o| o.oid == oid && o.coin == coin)
                            .and_then(|o| {
                                o.owner
                                    .strip_prefix("stop#")
                                    .and_then(|id| id.parse::<u32>().ok())
                            })
                            .ok_or("that stop is no longer on the book")?,
                    ),
                    None => None,
                };
                self.move_stop_level(coin, kind, level, only, rung, now)
            }
            MoveKind::Limit => self.move_limit(
                coin,
                oid.ok_or("which order: the order id is missing")?,
                level,
            ),
        }
    }

    fn move_stop_level(
        &mut self,
        coin: &str,
        kind: MoveKind,
        level: Decimal,
        only: Option<u32>,
        rung: Option<usize>,
        now: u64,
    ) -> Result<Value, String> {
        let position = self.held_now(coin);
        if position.is_zero() {
            return Err(self.no_position(coin));
        }
        let is_long = position > Decimal::ZERO;
        let mid = self.mid_of(coin).ok_or("no price for this market yet")?;
        let mut prices = vec![mid];
        let fresh_mark = self
            .ctxs
            .get(coin)
            .filter(|_| {
                self.ctx_rx
                    .get(coin)
                    .is_some_and(|at| now.saturating_sub(*at) <= FRESH_CTX_MS)
            })
            .map(|c| c.mark_px);
        prices.extend(fresh_mark);
        let target = to_f64(level);
        chart_level_check(kind, is_long, target, &prices)?;
        let entry = self.entry_of(coin).unwrap_or(mid);
        // Every stop of the position moves (a task's and one set on the position), or only the one
        // whose line was dragged, each keeping the size it protects. All are checked before any is
        // touched.
        let mut moves = Vec::new();
        for id in self
            .stops_of(coin, is_long)
            .into_iter()
            .filter(|id| only.is_none_or(|one| one == *id))
        {
            let Some(bracket) = self.brackets.get(&id) else {
                continue;
            };
            let mut cfg = bracket.config();
            match kind {
                MoveKind::Sl => {
                    cfg.stop_px = Some(target);
                    cfg.stop_pct = None;
                }
                _ if !cfg.tp_ladder.is_empty() => {
                    let index = Self::rung_to_move(&cfg, rung)?;
                    cfg.tp_ladder[index].px = Some(target);
                    cfg.tp_ladder[index].pct = None;
                }
                _ if cfg.tp_pct.is_none() && cfg.tp_px.is_none() => continue,
                _ => {
                    cfg.tp_px = Some(target);
                    cfg.tp_pct = None;
                }
            }
            // the rung moved is checked, the others stay as they are (a take-profit adopted
            // without a stop is checked on its own)
            self.check_stop_levels(
                coin,
                Some(id),
                &cfg,
                is_long,
                entry,
                mid,
                bracket.position(),
            )?;
            moves.push((id, cfg));
        }
        if moves.is_empty() {
            return Err(match kind {
                MoveKind::Sl => {
                    "this position has no exchange stop to move - set one with Set SL first"
                }
                _ => "this position has no take-profit to move",
            }
            .into());
        }
        if kind == MoveKind::Sl {
            self.hand_over_from_protector(coin, is_long, target, now);
        }
        let count = moves.len();
        for (id, cfg) in moves {
            let commands = self
                .brackets
                .get_mut(&id)
                .map(|b| b.set_config(cfg, now))
                .unwrap_or_default();
            self.run_cmds(Owner::Bracket(id), commands);
        }
        let what = if kind == MoveKind::Sl {
            "stop"
        } else {
            "take-profit"
        };
        self.log_exec(
            "manual",
            "stop",
            coin,
            format!(
                "exchange {what} moved by user -> {} (chart)",
                px::wire(level)
            ),
            "sent".into(),
            true,
            Timing::default(),
        );
        self.state_dirty = true;
        Ok(json!({ "kind": kind, "px": px::wire(level), "moved": count }))
    }

    /// The user moves the stop of a protected position by hand. A move of the protector still on
    /// its way is dropped first: two moves of one stop in flight would race. A level looser than
    /// the stop the protector already moved ends the protection: the protector only ever tightens,
    /// so it would pull the stop straight back.
    pub(super) fn hand_over_from_protector(
        &mut self,
        coin: &str,
        is_long: bool,
        level: f64,
        now: u64,
    ) {
        if !self.protectors.contains_key(coin) {
            return;
        }
        let label = self.protector_label(coin);
        if self.protect_pending.remove(coin).is_some() {
            if let Some(protector) = self.protectors.get_mut(coin) {
                protector.forget_move(now);
            }
        }
        // looser than the stop the protector itself set and saw confirmed
        let own = self.protectors.get(coin).and_then(|p| p.snapshot().stop_px);
        let looser = own.is_some_and(|own| if is_long { level < own } else { level > own });
        if looser {
            if let Some(mut protector) = self.protectors.remove(coin) {
                protector.cancel(now);
            }
            let text = format!("{label} removed: the exchange stop was moved by hand to a looser level ({level}) that the protector would pull back");
            self.log_exec(
                "manual",
                "protect",
                coin,
                text,
                "removed".into(),
                true,
                Timing::default(),
            );
        }
    }

    fn move_limit(&mut self, coin: &str, oid: u64, level: Decimal) -> Result<Value, String> {
        let order = self
            .orders_view()
            .into_iter()
            .find(|o| o.oid == oid && o.coin == coin)
            .ok_or("that order is no longer on the book")?;
        if !limit_movable(&order) {
            return Err("only the desk's own 1-click limit orders can be moved here - an engine re-prices its own orders".into());
        }
        if self.limit_moves.values().any(|m| m.oid == oid) {
            return Err("this order is being moved already".into());
        }
        if self.limit_moves.len() >= MAX_LIMIT_MOVES {
            return Err("too many orders are being moved at once - try again in a moment".into());
        }
        let book = self
            .books
            .get(coin)
            .ok_or("no order book for this market yet")?;
        let touch = if order.is_buy {
            book.best_ask()
        } else {
            book.best_bid()
        }
        .map(|l| to_f64(l.px))
        .ok_or("one side of the book is empty")?;
        chart_level_check(MoveKind::Limit, order.is_buy, to_f64(level), &[touch])?;
        let from_px =
            Decimal::from_str(&order.px).map_err(|_| "the order's price cannot be read")?;
        if level == from_px {
            return Ok(json!({ "kind": MoveKind::Limit, "px": px::wire(level), "moved": 0 }));
        }
        let left = Decimal::from_str(&order.sz).map_err(|_| "the order's size cannot be read")?;
        let notional = to_f64(left) * to_f64(level);
        if notional < hl_engines::MIN_ORDER_NOTIONAL {
            return Err(format!("{} left at {} is ${notional:.2}: under Hyperliquid's $10 minimum - cancel the order instead", px::wire(left), px::wire(level)));
        }
        let asset = self
            .universe
            .get(coin)
            .map(|m| m.asset_id)
            .ok_or("unknown market")?;
        let req_id = self.next_manual_req();
        self.limit_moves.insert(
            req_id,
            LimitMove {
                coin: coin.to_string(),
                oid,
                is_buy: order.is_buy,
                left,
                from_px,
                to_px: level,
                canceled_ms: None,
            },
        );
        let text = format!(
            "limit order {oid}: {} -> {} (chart), placed again once its cancel is confirmed",
            px::wire(from_px),
            px::wire(level)
        );
        self.log_exec(
            "manual",
            "move",
            coin,
            text,
            "sent".into(),
            true,
            Timing::default(),
        );
        self.exec(
            Owner::Manual,
            ExecCmd::Cancel {
                req_id,
                coin: coin.to_string(),
                asset,
                oid,
            },
        );
        Ok(json!({ "kind": MoveKind::Limit, "px": px::wire(level), "moved": 1 }))
    }

    /// The answer to the cancel of an order being moved. Paper fills are applied as they happen,
    /// so what was left is known now and the new order goes out. Live, the order stream says what
    /// was left (see `limit_move_closed`).
    pub(super) fn finish_limit_move(&mut self, req_id: u64, result: &ExecResult) {
        let Some(mut mv) = self.limit_moves.remove(&req_id) else {
            return;
        };
        let (from, to) = (px::wire(mv.from_px), px::wire(mv.to_px));
        match result {
            ExecResult::Canceled if self.exec_mode == ExecMode::Paper => self.place_moved(mv),
            ExecResult::Canceled => {
                mv.canceled_ms = Some(now_ms());
                self.limit_moves.insert(req_id, mv);
            }
            ExecResult::Rejected {
                kind: RejectKind::MissingOrder,
                ..
            } => {
                let text = format!("limit move aborted: order {} filled or was canceled before it could move from {from} to {to}", mv.oid);
                self.log_exec(
                    "manual",
                    "move",
                    &mv.coin,
                    text,
                    "aborted".into(),
                    false,
                    Timing::default(),
                );
            }
            ExecResult::Rejected {
                kind: RejectKind::Transport,
                message,
            } => {
                let text = format!(
                    "limit move of order {}: its cancel got no answer ({message}) - the order may still rest at {from} or be gone; nothing was placed at {to}, KERF checks with the exchange",
                    mv.oid
                );
                self.log_exec(
                    "manual",
                    "move",
                    &mv.coin,
                    text.clone(),
                    "unknown".into(),
                    false,
                    Timing::default(),
                );
                self.alert(AlertLevel::Info, &mv.coin, text);
                self.request_resync_working("a chart move's cancel without an answer");
            }
            ExecResult::Rejected { message, .. } => {
                let text = format!(
                    "limit move failed: order {} stays at {from} ({message})",
                    mv.oid
                );
                self.log_exec(
                    "manual",
                    "move",
                    &mv.coin,
                    text.clone(),
                    "refused".into(),
                    false,
                    Timing::default(),
                );
                self.alert(AlertLevel::Info, &mv.coin, text);
            }
            _ => {}
        }
    }

    /// The new order of a move, with what the old one had left: nothing when that is under $10,
    /// or when the market data went stale meanwhile (the price was judged on a book that may be
    /// gone).
    fn place_moved(&mut self, mv: LimitMove) {
        let Some(market) = self.universe.get(&mv.coin) else {
            return;
        };
        let (asset, szd) = (market.asset_id, market.sz_decimals);
        let to = px::wire(mv.to_px);
        let left = px::round_sz(mv.left, szd);
        if to_f64(left) * to_f64(mv.to_px) < hl_engines::MIN_ORDER_NOTIONAL {
            let text = format!("limit order {}: {} filled while its cancel was on its way - nothing worth placing again at {to}", mv.oid, if left.is_zero() { "all of it" } else { "most of it" });
            self.log_exec(
                "manual",
                "move",
                &mv.coin,
                text,
                "done".into(),
                true,
                Timing::default(),
            );
            return;
        }
        if let Err(reason) = self.require_fresh(&mv.coin, now_ms()) {
            let text = format!(
                "limit order {} canceled but not placed again at {to}: {reason}",
                mv.oid
            );
            self.log_exec(
                "manual",
                "move",
                &mv.coin,
                text.clone(),
                "not placed".into(),
                false,
                Timing::default(),
            );
            self.alert(AlertLevel::Info, &mv.coin, text);
            return;
        }
        let new_req = self.next_manual_req();
        let cloid = make_cloid(0, ONE_CLICK_LEG, new_req);
        // Post-only, through the certified path like every order of the desk.
        let place = ExecCmd::Place {
            req_id: new_req,
            coin: mv.coin.clone(),
            asset,
            is_buy: mv.is_buy,
            px: mv.to_px,
            sz: left,
            tif: Tif::Alo,
            reduce_only: false,
            cloid,
        };
        self.exec(Owner::Manual, place);
    }

    /// Live: the order stream's last word on an order being moved. Canceled: what it says was left
    /// goes out at the new price. Filled or removed by the exchange: nothing moves.
    pub(super) fn limit_move_closed(&mut self, oid: u64, status: &str, left: Decimal) {
        let Some(req_id) = self
            .limit_moves
            .iter()
            .find(|(_, m)| m.oid == oid)
            .map(|(id, _)| *id)
        else {
            return;
        };
        let Some(mut mv) = self.limit_moves.remove(&req_id) else {
            return;
        };
        if status == "canceled" {
            mv.left = left.max(Decimal::ZERO);
            self.place_moved(mv);
        } else {
            let text = format!("limit move aborted: order {oid} ended as {status} before it could move from {} to {}", px::wire(mv.from_px), px::wire(mv.to_px));
            self.log_exec(
                "manual",
                "move",
                &mv.coin,
                text,
                "aborted".into(),
                false,
                Timing::default(),
            );
        }
    }

    /// Live moves whose cancel was confirmed but which the order stream never closed: given up out
    /// loud - the old order is gone and nothing was placed.
    pub(super) fn expire_limit_moves(&mut self, now: u64) {
        let late: Vec<u64> = self
            .limit_moves
            .iter()
            .filter(|(_, m)| {
                m.canceled_ms
                    .is_some_and(|at| now.saturating_sub(at) >= LIMIT_MOVE_STREAM_WAIT_MS)
            })
            .map(|(id, _)| *id)
            .collect();
        for id in late {
            let Some(mv) = self.limit_moves.remove(&id) else {
                continue;
            };
            let text = format!(
                "limit order {} was canceled, but the order stream never said what was left of it: nothing was placed at {} - place it again by hand",
                mv.oid,
                px::wire(mv.to_px)
            );
            self.log_exec(
                "manual",
                "move",
                &mv.coin,
                text.clone(),
                "not placed".into(),
                false,
                Timing::default(),
            );
            self.alert(AlertLevel::Critical, &mv.coin, text);
        }
    }

    /// CANCEL ALL, FLATTEN ALL and the exit stop every move still in flight: whatever its cancel
    /// brings back, nothing is placed again.
    pub(super) fn drop_limit_moves(&mut self, why: &str) {
        let moves: Vec<LimitMove> = self.limit_moves.drain().map(|(_, mv)| mv).collect();
        for mv in moves {
            let text = format!(
                "limit move of order {} to {} dropped: {why}",
                mv.oid,
                px::wire(mv.to_px)
            );
            self.log_exec(
                "manual",
                "move",
                &mv.coin,
                text,
                "dropped".into(),
                true,
                Timing::default(),
            );
        }
    }

    /// Part of an order being moved filled while its cancel was on its way: less to place again.
    pub(super) fn limit_move_filled(&mut self, coin: &str, oid: u64, sz: Decimal) {
        for mv in self
            .limit_moves
            .values_mut()
            .filter(|m| m.oid == oid && m.coin == coin)
        {
            mv.left = (mv.left - sz).max(Decimal::ZERO);
        }
    }

    /// The orders for the browser, each saying whether its line can be dragged on the chart.
    pub(super) fn orders_for_ui(&self) -> Vec<Value> {
        self.orders_view()
            .into_iter()
            .map(|order| {
                let stop = order
                    .owner
                    .strip_prefix("stop#")
                    .and_then(|id| id.parse::<u32>().ok());
                let movable = match (&order.tpsl, stop) {
                    (Some(_), Some(id)) => self
                        .brackets
                        .get(&id)
                        .is_some_and(|b| b.is_active() && !b.position().is_zero()),
                    (None, _) => {
                        limit_movable(&order)
                            && !self.limit_moves.values().any(|m| m.oid == order.oid)
                    }
                    _ => false,
                };
                let mut value = serde_json::to_value(&order).unwrap_or_default();
                value["movable"] = json!(movable);
                if let Some(rung) = self.rung_tag(&order) {
                    value["rung"] = rung;
                }
                value
            })
            .collect()
    }

    /// The stop of this session that adopted the earlier session's trigger order with this client
    /// id (its fills are that stop's too, see `deliver_fill`).
    pub(super) fn adopter_of(&self, cloid: &Cloid) -> Option<u32> {
        self.brackets
            .iter()
            .find(|(_, b)| b.adopted() && b.owns(*cloid))
            .map(|(id, _)| *id)
    }

    /// The tool that works an order of this session's task. The owner of its fill is the number of the task
    /// (`engine#12`) whatever the tool, and Results counted Smart Maker, TWAP and Ladder as one row. A slice is its
    /// parent's: the Smart Maker of a TWAP is `twap`. A task of urgency Now is a market order with a stop: the person
    /// pressed Market, so its result is where a market order without one is (`manual`), not the Smart Maker's. A bot's is `chase`.
    /// Empty where no task of this session has the number.
    pub(super) fn tool_of(&self, cloid: Option<&Cloid>) -> &'static str {
        let Some((id, _, _)) = cloid.and_then(parse_cloid) else {
            return "";
        };
        match self.task_of_engine(id) {
            Some(Owner::Twap(_)) => return "twap",
            Some(Owner::Router(_)) => return "split",
            _ => {}
        }
        if let Some(pair) = self.pairs.get(&id) {
            return match pair.config().kind {
                PairKind::Spread => "pair",
                PairKind::Carry => "carry",
            };
        }
        if let Some(chase) = self.chases.get(&id) {
            if chase.urgency() == hl_engines::urgency::Urgency::Now
                && !self.bot_chases.contains(&id)
            {
                "manual"
            } else {
                "chase"
            }
        } else if self.ladders.contains_key(&id) {
            "ladder"
        } else if self.icebergs.contains_key(&id) {
            "iceberg"
        } else if self.reverses.contains_key(&id) {
            "reverse"
        } else if self.entries.map.contains_key(&id) {
            "entry"
        } else {
            ""
        }
    }

    /// Who owns a fill, as the desk shows it: an earlier session's trigger order that a stop of
    /// this session adopted is that stop's, whatever id the old order carries; a stop leg no stop
    /// of this session placed is an earlier session's, also when that session drew this tag. The order that closes what
    /// a bot holds has the client id of any market order of the desk, and is the bot's by the desk's own note of it.
    pub(super) fn owner_of(&self, cloid: Option<&Cloid>) -> String {
        if let Some(cloid) = cloid {
            if let Some(id) = self.adopter_of(cloid) {
                return Owner::Bracket(id).label();
            }
            if let Some((id, _, _)) = parse_cloid(cloid).filter(|(id, leg, _)| {
                *id != 0 && (*leg == bracket::LEG_SL || *leg == bracket::LEG_TP)
            }) {
                if !self.brackets.get(&id).is_some_and(|b| b.owns(*cloid)) {
                    return format!("earlier#{id}");
                }
            }
        }
        let owner = owner_of_cloid(cloid.map(|c| c.to_hex()).as_deref());
        match cloid.and_then(|c| self.bot_owner(c)) {
            Some(bot) if owner == "manual" => format!("bot#{bot}"),
            _ => owner,
        }
    }

    /// The owners of the stops among `orders`, by claim, not by the clock: a trigger an earlier
    /// session left that a stop of this session adopted is that stop's; a stop leg with this
    /// session's tag that no stop of this session claims (placing, resting or being canceled) is
    /// not ours - an earlier session drew the same tag, or it is gone already - so it shows as
    /// `earlier#<id>`: no chart handle, and x cancels that order alone, never this session's stop
    /// with the same number.
    pub(super) fn show_owners(&self, orders: &mut [OrderView]) {
        let session = hl_engines::current_cloid_session();
        for order in orders {
            let Some(cloid) = order.cloid else { continue };
            let Some((id, _, _)) = parse_cloid(&cloid).filter(|(id, leg, _)| {
                *id != 0 && (*leg == bracket::LEG_SL || *leg == bracket::LEG_TP)
            }) else {
                continue;
            };
            if let Some(adopter) = self.adopter_of(&cloid) {
                order.owner = Owner::Bracket(adopter).label();
            } else if cloid_session(&cloid) == Some(session)
                && !self
                    .brackets
                    .get(&id)
                    .is_some_and(|b| b.trigger_of(cloid).is_some())
            {
                order.owner = format!("earlier#{id}");
            }
        }
    }

    /// A trigger with this session's tag is this session's own only if this session sent it, and
    /// sent it after it started (`placed_ms` is the exchange's time). Anything else is an earlier
    /// session's that drew the same tag: never an orphan to cancel. Both tests are needed: the
    /// clock alone would take an earlier stop placed just before the start for an orphan when the
    /// local clock is behind, the record alone would do so for one whose client id this session
    /// happened to send again.
    pub(super) fn own_trigger(&self, cloid: &Cloid, placed_ms: u64) -> bool {
        self.placed_triggers.contains(cloid) && placed_ms >= self.started_ms
    }

    /// Live: the account's positions on the dex of `coin` have been read this session. Until then
    /// a missing position is unknown, not flat.
    pub(super) fn positions_read(&self, coin: &str) -> bool {
        self.dex_seq.contains_key(hip3::split_coin(coin).0)
    }

    /// Exchange stops an earlier KERF session left on Hyperliquid. A reduce-only stop-loss or
    /// take-profit trigger that protects a position of this account (it sells for a long, buys
    /// for a short) becomes a stop of this session with an id of its own (`stop#<id>`, never one
    /// a task of this session has): it shows and moves on the chart, resizes and goes away with
    /// the position, and CANCEL ALL keeps it, like every stop of the desk. The stop-loss and the
    /// take-profit one earlier stop placed (same market, side and size) are adopted together. A
    /// trigger without a position on its side is kept as it is (said once) and adopted if such a
    /// position opens. Nothing is canceled here (a stop larger than what is left of the position
    /// is resized, its old order canceled only once the smaller one rests), and an order adopted or
    /// removed once is never adopted again. Runs with every re-sync and every account snapshot (live).
    pub(super) fn adopt_earlier_stops(&mut self, now: u64) {
        if self.exec_mode != ExecMode::Live {
            return;
        }
        let session = hl_engines::current_cloid_session();
        // (market, session tag, the earlier stop's id) -> its trigger orders
        let mut groups: BTreeMap<(String, u8, u32), Vec<bracket::AdoptedLeg>> = BTreeMap::new();
        // whether each of them buys, and the exchange's time of it
        let mut listed: HashMap<Cloid, (bool, u64)> = HashMap::new();
        // (market, buys) -> its stop-losses and the exchange's times of them
        let mut stop_losses: BTreeMap<(String, bool), Vec<(Cloid, u64)>> = BTreeMap::new();
        for order in self.live_orders.values() {
            let (Some(cloid), Some(trigger)) = (order.cloid, order.trigger_px.as_deref()) else {
                continue;
            };
            let (Some((engine_id, leg, _)), Some(tag)) =
                (parse_cloid(&cloid), cloid_session(&cloid))
            else {
                continue;
            };
            // another session's tag, or this one drawn again by an earlier session
            let earlier = tag != session || !self.own_trigger(&cloid, order.t_ms);
            let tpsl = match (order.tpsl.as_deref(), leg) {
                (Some("sl"), bracket::LEG_SL) => Tpsl::Sl,
                (Some("tp"), bracket::LEG_TP) => Tpsl::Tp,
                _ => continue,
            };
            if !earlier
                || engine_id == 0
                || !is_protective_trigger(order)
                || self.earlier_taken.contains(&cloid)
                || self.brackets.values().any(|b| b.owns(cloid))
            {
                continue;
            }
            let (Ok(trigger_px), Ok(sz)) =
                (Decimal::from_str(trigger), Decimal::from_str(&order.sz))
            else {
                continue;
            };
            if trigger_px <= Decimal::ZERO || sz <= Decimal::ZERO {
                continue;
            }
            listed.insert(cloid, (order.is_buy, order.t_ms));
            if tpsl == Tpsl::Sl {
                let of = (order.coin.clone(), order.is_buy);
                let stops = stop_losses.entry(of).or_default();
                stops.push((cloid, order.t_ms));
            }
            groups
                .entry((order.coin.clone(), tag, engine_id))
                .or_default()
                .push(bracket::AdoptedLeg {
                    tpsl,
                    cloid,
                    trigger_px,
                    sz,
                });
        }
        // one more order of a stop that an earlier read named by another one is that stop's
        for ((coin, is_buy), stops) in &mut stop_losses {
            stops.retain(|(cloid, t_ms)| {
                let leg = groups.values().flatten().find(|l| l.cloid == *cloid);
                !leg.is_some_and(|leg| self.stop_takes_in(coin, leg, *is_buy, *t_ms, now))
            });
        }
        for legs in groups.values_mut() {
            legs.retain(|l| !self.earlier_taken.contains(&l.cloid));
        }
        // a stop-loss placed in the place of another, that one not taken off yet: the newest is kept
        let mut replaced_by: HashMap<Cloid, Vec<bracket::AdoptedLeg>> = HashMap::new();
        for (newest, replaced) in stop_losses
            .values()
            .flat_map(|stops| bracket::unfinished_moves(stops))
        {
            let mut old = Vec::new();
            for legs in groups.values_mut() {
                old.extend(legs.iter().filter(|l| replaced.contains(&l.cloid)));
                legs.retain(|l| !replaced.contains(&l.cloid));
            }
            replaced_by.insert(newest, old);
        }
        let (mut adopted, mut kept): (Vec<String>, usize) = (Vec::new(), 0);
        for ((coin, _, earlier_id), legs) in groups {
            // spot has no exchange stops: a stop there could not even be canceled by this session
            let Some(spec) = self.market_spec(&coin).filter(|spec| !spec.spot) else {
                continue;
            };
            if !self.position_told(&coin) {
                continue;
            }
            let position = self.held_now(&coin);
            let by_fill = self.position_by_fill(&coin).map(|(_, fill_ms)| fill_ms);
            let (protecting, idle): (Vec<bracket::AdoptedLeg>, Vec<bracket::AdoptedLeg>) =
                legs.into_iter().partition(|l| {
                    let buys = listed.get(&l.cloid).map(|(is_buy, _)| *is_buy);
                    !position.is_zero() && buys == Some(position < Decimal::ZERO)
                });
            kept += idle.len();
            let stops: Vec<Vec<bracket::AdoptedLeg>> = match protecting.as_slice() {
                [a, b] if a.tpsl != b.tpsl && a.sz == b.sz => vec![protecting.clone()],
                _ => protecting.iter().map(|l| vec![*l]).collect(),
            };
            let is_long = position > Decimal::ZERO;
            let entry = self.entry_of(&coin).unwrap_or(0.0);
            for set in stops {
                let id = self.next_engine_id;
                self.next_engine_id += 1;
                for leg in &set {
                    self.earlier_taken.insert(leg.cloid);
                }
                let held = position.abs();
                let sized_for = set
                    .iter()
                    .find(|l| l.tpsl == Tpsl::Sl)
                    .map_or(held, |l| self.sized_for(&coin, l.sz, position));
                let (mut stop, mut commands) =
                    Bracket::adopt(id, spec.clone(), is_long, &set, sized_for, entry, now);
                if let Some(leg) = set.iter().find(|l| l.tpsl == Tpsl::Sl) {
                    if let Some((_, placed_ms)) = listed.get(&leg.cloid) {
                        stop.set_adopted_from(*leg, *placed_ms);
                        stop.set_sizes_before(self.sizes_before_fills(&coin, is_long));
                    }
                }
                for replaced in set.iter().filter_map(|l| replaced_by.get(&l.cloid)) {
                    for leg in replaced {
                        self.earlier_taken.insert(leg.cloid);
                    }
                    commands.extend(stop.take_off_replaced(replaced));
                }
                if let (Some(fill_ms), true) = (by_fill, sized_for < held) {
                    commands.extend(stop.on_account_position_at(
                        position,
                        entry,
                        Some(fill_ms),
                        now,
                    ));
                }
                self.brackets.insert(id, stop);
                let levels: Vec<String> = set
                    .iter()
                    .map(|l| {
                        format!(
                            "{} @ {}",
                            if l.tpsl == Tpsl::Sl {
                                "stop-loss"
                            } else {
                                "take-profit"
                            },
                            px::wire(l.trigger_px)
                        )
                    })
                    .collect();
                let detail = format!(
                    "exchange {} for the {} left by an earlier KERF session (earlier#{earlier_id}): managed as this session's stop",
                    levels.join(" and "),
                    if is_long { "long" } else { "short" }
                );
                self.log_exec(
                    Owner::Bracket(id).label(),
                    "stop",
                    &coin,
                    detail,
                    "adopted".into(),
                    true,
                    Timing::default(),
                );
                self.run_cmds(Owner::Bracket(id), commands);
                adopted.push(format!(
                    "{} {}",
                    self.display_name(&coin),
                    levels.join(", ")
                ));
            }
        }
        if !adopted.is_empty() {
            let text = format!(
                "{} exchange stop(s) an earlier KERF session left on Hyperliquid adopted ({}): they protect as before and are managed like this session's stops - drag them on the chart, x removes them",
                adopted.len(),
                adopted.join("; ")
            );
            self.alert(AlertLevel::Info, "", text);
            self.state_dirty = true;
        }
        if kept > 0 && !self.leftover_stops_noted {
            self.leftover_stops_noted = true;
            let text = format!(
                "{kept} exchange stop(s) from an earlier KERF session rest on Hyperliquid with no position on their side: kept as they are, and adopted if such a position opens (they would act on it) - remove them with the x button in Open orders if no longer wanted"
            );
            self.alert(AlertLevel::Info, "", text);
        }
    }

    /// The position a stop of `size` that an earlier session left was sized for: the one before the fills of this session,
    /// if there were any.
    fn sized_for(&self, coin: &str, size: Decimal, position: Decimal) -> Decimal {
        let held = position.abs();
        let before = || self.sizes_before_fills(coin, position > Decimal::ZERO);
        if size < held && before().contains(&size) {
            size
        } else {
            held
        }
    }

    /// The last session ended in the middle of a move of a stop, and an earlier read of the open orders named only one of
    /// its two orders: the stop adopted from that one takes in `leg`, the other one, and one of the two stays. False: `leg`
    /// is an order of no such stop.
    fn stop_takes_in(
        &mut self,
        coin: &str,
        leg: &bracket::AdoptedLeg,
        is_buy: bool,
        placed_ms: u64,
        now: u64,
    ) -> bool {
        let position = self.held_now(coin);
        if !self.position_told(coin) || position.is_zero() || is_buy != (position < Decimal::ZERO) {
            return false;
        }
        let was_all = self.sized_for(coin, leg.sz, position) < position.abs();
        let entry = self.entry_of(coin).unwrap_or(0.0);
        let by_fill = self.position_by_fill(coin).map(|(_, fill_ms)| fill_ms);
        for (id, stop) in &mut self.brackets {
            if stop.coin() != coin || stop.is_long() == is_buy {
                continue;
            }
            let taken = stop.adopt_another(leg, placed_ms, position, entry, was_all, now);
            let Some(mut commands) = taken else {
                continue;
            };
            if let (Some(fill_ms), true) = (by_fill, was_all) {
                commands.extend(stop.on_account_position_at(position, entry, Some(fill_ms), now));
            }
            let owner = Owner::Bracket(*id);
            self.earlier_taken.insert(leg.cloid);
            let detail = format!(
                "exchange stop-loss @ {} left by an earlier KERF session: one more order of this stop, and one of them stays",
                px::wire(leg.trigger_px)
            );
            self.log_exec(
                owner.label(),
                "stop",
                coin,
                detail,
                "adopted".into(),
                true,
                Timing::default(),
            );
            self.run_cmds(owner, commands);
            self.state_dirty = true;
            return true;
        }
        false
    }

    /// Free margin for new positions: the account's (live), or what the open positions' margin
    /// leaves of the paper account's equity, which is the Equity tile of a desk with no account.
    pub(super) fn free_margin(&self) -> Option<f64> {
        match self.exec_mode {
            ExecMode::Live => self.withdrawable,
            ExecMode::Paper => {
                let mut free = self.paper.equity(|coin| self.paper_mark(coin));
                for (coin, position) in self.paper.positions() {
                    let size = to_f64(position.szi);
                    if size == 0.0 {
                        continue;
                    }
                    let mark = self.paper_mark(coin).unwrap_or(position.entry_px);
                    free -= (mark * size).abs() / f64::from(self.leverage_of(coin).0.value.max(1));
                }
                Some(free.max(0.0))
            }
        }
    }

    /// The equity and the free margin the screen shows and an order's plan is measured by. A PAPER desk whose address holds nothing on
    /// Hyperliquid trades its paper account all the same: it shows that account's, not a dash and "$0.00 free" that stop an order the
    /// paper account has the money for (v1.3.1). So does a PAPER desk with no address at all: a size by "Risk %" is counted from the
    /// equity on the screen. An address whose balance is not read yet is still unknown.
    pub(super) fn shown_money(&self) -> (Option<f64>, Option<f64>) {
        let nothing_there = match self.account_value {
            Some(value) => value <= 0.0,
            None => self.user.is_none(),
        };
        if self.exec_mode == ExecMode::Paper && nothing_there {
            let equity = self.paper.equity(|coin| self.paper_mark(coin));
            return (Some(equity), self.free_margin());
        }
        (self.account_value, self.withdrawable)
    }

    /// The `10% | 25% | 50% | 100%` buttons: the size that share of the free margin opens at the
    /// market's leverage (per leg, for a pair).
    pub(super) fn size_pct(
        &self,
        coin: &str,
        pct: f64,
        leg_b: Option<&str>,
        beta: Option<f64>,
    ) -> Result<Value, String> {
        match self.universe.get(coin) {
            None => return Err(format!("unknown market {coin}")),
            Some(market) if market.is_spot() => return self.spot_size_pct(coin, pct),
            Some(_) => {}
        }
        // The size is what that share of the free margin opens at the leverage of each leg: the
        // account's, as the exchange named it. Until it has, no size is offered (`core_margin.rs`).
        let now = now_ms();
        let mut legs = Vec::new();
        let mut setting = None;
        let mut unread = None;
        let leg_markets = std::iter::once((coin, 1.0)).chain(
            leg_b
                .filter(|b| !b.is_empty())
                .map(|b| (b, beta.filter(|b| b.is_finite() && *b > 0.0).unwrap_or(1.0))),
        );
        for (leg, weight) in leg_markets {
            if self.universe.get(leg).is_none() {
                return Err(format!("unknown market {leg}"));
            }
            match self.account_leverage(leg, now) {
                Ok((own, _)) => {
                    setting.get_or_insert(own);
                    legs.push((own.value, weight));
                }
                Err(why) => {
                    unread.get_or_insert(why);
                }
            }
        }
        let available = self
            .free_margin()
            .ok_or("the account balance is not known yet")?;
        if let Some(why) = unread {
            return Ok(json!({
                "usd": null,
                "available_usd": available,
                "leverage": null,
                "cross": null,
                "leverage_source": "unread",
                "note": format!("Size {pct:.0}%: {why}"),
            }));
        }
        let setting = setting.ok_or("no leverage for this market")?;
        let usd = usd_from_margin(available, pct, &legs)?;
        let margin = if setting.cross { "cross" } else { "isolated" };
        let source = if self.exec_mode == ExecMode::Paper {
            "paper balance"
        } else {
            "free margin"
        };
        let leverage_source = if self.exec_mode == ExecMode::Paper {
            "paper"
        } else {
            "account"
        };
        let note = format!(
            "{pct:.0}% of ${available:.0} {source} at {}x {margin}, 5% kept for fees and slippage",
            setting.value
        );
        Ok(
            json!({ "usd": usd, "available_usd": available, "leverage": setting.value, "cross": setting.cross, "leverage_source": leverage_source, "note": note }),
        )
    }

    /// Pulls KERF's working orders on one market: its engines stop, anything else of ours that
    /// rests there is canceled. Exchange stops stay, and so does every other market.
    pub(super) fn cancel_market(&mut self, coin: &str, now: u64) -> Result<Value, String> {
        let asset = self
            .universe
            .get(coin)
            .map(|m| m.asset_id)
            .ok_or_else(|| format!("unknown market {coin}"))?;
        self.drop_held_entries("CANCEL MARKET", Some(coin));
        // a grid being moved must not start again after the cancel
        self.drop_ladder_moves_on(coin);
        let mut engines = 0;
        let ids: Vec<u32> = self
            .chases
            .iter()
            .filter(|(_, c)| !c.is_terminal() && c.coin() == coin)
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            engines += 1;
            let commands = self
                .chases
                .get_mut(&id)
                .map(|c| c.cancel(now))
                .unwrap_or_default();
            self.run_cmds(Owner::Chase(id), commands);
        }
        let ids: Vec<u32> = self
            .ladders
            .iter()
            .filter(|(_, l)| !l.is_terminal() && l.coin() == coin)
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            engines += 1;
            let commands = self
                .ladders
                .get_mut(&id)
                .map(|l| l.cancel_all(now))
                .unwrap_or_default();
            self.run_cmds(Owner::Ladder(id), commands);
        }
        // A pair keeps hedging what has filled; only its entry stops, as with CANCEL ALL.
        let ids: Vec<u32> = self
            .pairs
            .iter()
            .filter(|(_, p)| !p.is_terminal() && p.coins().contains(&coin))
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            engines += 1;
            self.pairs_stopped.insert(id);
            let commands = self
                .pairs
                .get_mut(&id)
                .map(|p| p.set_paused(true, now))
                .unwrap_or_default();
            self.run_cmds(Owner::Pair(id), commands);
        }
        engines += self.cancel_tasks(Some(coin), now);
        engines += self.cancel_entries(Some(coin), "stopped by CANCEL MARKET", now);
        let active = self.active_engine_ids();
        let others: Vec<u64> = self
            .orders_view()
            .into_iter()
            // KERF's own only: an order placed from another client is not ours to pull here
            .filter(|o| {
                o.coin == coin
                    && o.trigger_px.is_none()
                    && !o.owner.starts_with("stop#")
                    && o.owner != "external"
            })
            .filter(|o| {
                o.owner
                    .strip_prefix("engine#")
                    .and_then(|id| id.parse::<u32>().ok())
                    .is_none_or(|id| !active.contains(&id))
            })
            .map(|o| o.oid)
            .collect();
        let orders = others.len();
        if !others.is_empty() {
            let req_id = self.next_manual_req();
            self.exec(
                Owner::Manual,
                ExecCmd::CancelBatch {
                    req_id,
                    coin: coin.to_string(),
                    cancels: others.into_iter().map(|oid| (asset, oid)).collect(),
                },
            );
        }
        self.log_exec(
            "manual",
            "kill",
            coin,
            format!(
                "cancel {coin}: {} stopped, {} canceled (exchange stops kept)",
                counted(engines, "engine"),
                counted(orders, "other order")
            ),
            "sent".into(),
            true,
            Timing::default(),
        );
        Ok(json!({ "engines": engines, "orders": orders }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn margin_sizing_cross_isolated_and_pairs() {
        let close = |a: f64, b: f64| assert!((a - b).abs() < 1e-6, "{a} vs {b}");
        // $10,000 free, 10x: 25 % opens $23,750 (5 % kept back)
        close(
            usd_from_margin(10_000.0, 25.0, &[(10, 1.0)]).unwrap(),
            23_750.0,
        );
        close(
            usd_from_margin(10_000.0, 100.0, &[(10, 1.0)]).unwrap(),
            95_000.0,
        );
        // isolated at 3x locks a third of the notional
        close(
            usd_from_margin(10_000.0, 50.0, &[(3, 1.0)]).unwrap(),
            14_250.0,
        );
        close(
            usd_from_margin(10_000.0, 100.0, &[(1, 1.0)]).unwrap(),
            9_500.0,
        );
        // a pair: leg A at 10x, leg B at 5x with beta 1.5 -> 0.1 + 0.3 of margin per dollar of A
        close(
            usd_from_margin(10_000.0, 100.0, &[(10, 1.0), (5, 1.5)]).unwrap(),
            23_750.0,
        );
        // leverage 0 counts as 1x, never a division by zero
        close(
            usd_from_margin(10_000.0, 100.0, &[(0, 1.0)]).unwrap(),
            9_500.0,
        );
        for (available, pct) in [
            (0.0, 50.0),
            (-5.0, 50.0),
            (f64::NAN, 50.0),
            (1e4, 0.0),
            (1e4, 101.0),
            (1e4, f64::NAN),
            (f64::INFINITY, 10.0),
        ] {
            assert!(
                usd_from_margin(available, pct, &[(10, 1.0)]).is_err(),
                "{available} {pct}"
            );
        }
        assert!(usd_from_margin(1e4, 50.0, &[]).is_err());
    }
}
