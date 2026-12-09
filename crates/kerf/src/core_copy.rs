//! A desk among several (one per account, all in one process) and its part in copy trading.
//!
//! * [`Core::desk_summary`]: what the list of running desks shows for this one (account, mode,
//!   engines at work, equity, positions).
//! * Leading: while a copier follows this desk ([`ApiRequest::CopyLead`]), every fill of the
//!   account goes out as a [`CopyFill`] with the position it started from: Hyperliquid's own
//!   `startPosition` in live mode, the desk's ledger of its paper fills otherwise. The copier
//!   mirrors fills, never positions read later, so a follower is never sent the same move twice.
//! * Following: [`Core::copy_order`] places a copier's order on this desk's account. The part
//!   that closes the leader's position only reduces the follower's (reduce-only, never more than
//!   it holds); the part that opens is clipped to the follower's own limits (largest order,
//!   largest position) and refused under the exchange's $10 minimum. Both are IOC orders within a
//!   slippage cap of the touch, through the same guards as any order of the desk. The same plan
//!   can be asked for without sending anything ([`Core::copy_preview`]): the page's preview shows
//!   what each follower would do and why something is cut.
//! * The group of desks that copy (see `crate::desks_group`): what this account made or lost since
//!   the UTC day began ([`DayLedger`], read as `ApiRequest::DayPnl`), the reason a breached group
//!   limit or FLATTEN ALL ACCOUNTS writes into this desk's log ([`Core::group_note`]), and the rule
//!   that a desk that is flattening takes no copied order.

use super::*;

/// The size of the broadcast of a leader's fills: a copier that falls this far behind is told
/// how many it missed.
pub const COPY_FILLS: usize = 256;

/// A fill of the leading account, as a copier sees it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CopyFill {
    pub tid: u64,
    pub coin: String,
    pub is_buy: bool,
    pub sz: f64,
    pub px: f64,
    /// the signed position on the market just before the fill
    pub start_position: f64,
    pub time_ms: u64,
    pub spot: bool,
}

impl CopyFill {
    /// The part of the fill that closed the position it started from, and the part that opened
    /// (or added to) one: a sell of 3 against a long of 1 closes 1 and opens a short of 2.
    pub fn split(&self) -> (f64, f64) {
        let against = (self.start_position > 0.0 && !self.is_buy)
            || (self.start_position < 0.0 && self.is_buy);
        let reduce = if against {
            self.sz.min(self.start_position.abs())
        } else {
            0.0
        };
        (reduce, (self.sz - reduce).max(0.0))
    }
}

/// What a copier asks a follower desk to trade.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct CopyOrderParams {
    pub coin: String,
    pub is_buy: bool,
    /// size that only reduces the follower's position (coins)
    pub reduce_sz: f64,
    /// size that opens or adds (coins)
    pub open_sz: f64,
    /// how far beyond the touch the IOC may fill, in bps
    pub slippage_bps: f64,
    /// the follower's largest copied order, in USD
    pub max_order_usd: Option<f64>,
    /// the follower's largest position on one market, in USD
    pub max_position_usd: Option<f64>,
    /// for the execution log: what this copies
    pub source: String,
}

/// How a follower desk says that the opening part of a copied order was not sent for being under
/// the exchange's minimum. The copier keeps that size and adds it to the next copy on the same
/// side (`desks::OwedOpens`).
pub const OPEN_UNDER_MIN: &str = "is under the $10 minimum";

/// The slippage cap a copied order may have, in bps.
pub const MAX_COPY_SLIPPAGE_BPS: f64 = 500.0;

const DAY_MS: u64 = 86_400_000;

/// What this account has realized (after fees) since the UTC day began, from the fills the desk
/// has seen: its own session's, counted as they come, and the journal's rows from before the
/// session started, read once off the trading thread. The unrealized part is read from the
/// positions when the figure is asked for.
#[derive(Debug, Default)]
pub struct DayLedger {
    /// days since the epoch the figures belong to
    day: u64,
    realized_usd: f64,
    fills: u32,
    /// the fills counted today, by (trade id, exchange time): a fill that reaches the desk twice
    /// (the exchange replays the account's recent fills when the desk connects, and the journal
    /// has them too) is counted once
    counted: HashSet<(u64, u64)>,
    /// the position each recent fill started from, by trade id (the preview's example)
    starts: VecDeque<(u64, f64)>,
    backfill: Backfill,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum Backfill {
    /// not asked for yet
    #[default]
    None,
    /// the journal is being read
    Asked,
    /// the journal's rows are in (or there is no journal to read)
    Done,
}

impl DayLedger {
    fn roll_to(&mut self, day: u64) {
        if day > self.day {
            self.day = day;
            self.realized_usd = 0.0;
            self.fills = 0;
            self.counted.clear();
        }
    }

    /// A fill (trade `tid`) at `t_ms` that realized `net_usd` (fees taken off). A fill of an
    /// earlier day than the one counted is not today's, and a fill is counted once.
    pub fn add(&mut self, tid: u64, t_ms: u64, net_usd: f64) {
        let day = t_ms / DAY_MS;
        self.roll_to(day);
        if day == self.day && net_usd.is_finite() && self.counted.insert((tid, t_ms)) {
            self.realized_usd += net_usd;
            self.fills += 1;
        }
    }

    /// Remembers the position a fill started from.
    pub fn note_start(&mut self, tid: u64, start: f64) {
        if self.starts.len() >= 64 {
            self.starts.pop_front();
        }
        self.starts.push_back((tid, start));
    }

    /// The position the fill of trade `tid` started from, when it was told.
    pub fn start_of(&self, tid: u64) -> Option<f64> {
        self.starts
            .iter()
            .rev()
            .find(|(t, _)| *t == tid)
            .map(|(_, s)| *s)
    }

    /// The day's start, in ms, that `now` belongs to.
    pub fn day_start(now: u64) -> u64 {
        now / DAY_MS * DAY_MS
    }

    /// The figure as of `now` (a day that ended is counted from zero).
    pub fn view(&mut self, now: u64) -> (f64, u32) {
        self.roll_to(now / DAY_MS);
        (self.realized_usd, self.fills)
    }

    /// Whether the journal's rows from before the session are in.
    pub fn complete(&self) -> bool {
        self.backfill == Backfill::Done
    }
}

/// What the realized part of a fill is, for the day's figure: the exchange's own `closedPnl` (or
/// the paper book's) minus the fee, which already holds the builder's share.
pub fn fill_net(realized: Option<f64>, fee: Option<f64>) -> f64 {
    realized.filter(|r| r.is_finite()).unwrap_or(0.0) - fee.filter(|f| f.is_finite()).unwrap_or(0.0)
}

/// The rows of a journal that count towards today's figure: from the start of the UTC day that
/// `now` is in, and from before `session_ms` (what the session saw is counted as it comes; the
/// exchange's replay of recent fills when the desk connects is the same fills, counted once).
pub fn journal_rows(
    fills: impl IntoIterator<Item = (u64, u64, Option<f64>, Option<f64>)>,
    now: u64,
    session_ms: u64,
) -> Vec<(u64, u64, f64)> {
    let start = DayLedger::day_start(now);
    fills
        .into_iter()
        .filter(|(_, t_ms, _, _)| *t_ms >= start && *t_ms < session_ms)
        .map(|(tid, t_ms, realized, fee)| (tid, t_ms, fill_net(realized, fee)))
        .collect()
}

/// What a follower desk makes of a copier's order before anything is sent.
struct CopyPlan {
    name: String,
    asset: u32,
    mid: f64,
    reduce: Decimal,
    open: Decimal,
    skipped: Vec<String>,
}

impl Core {
    /// One line of the desks list.
    pub(super) fn desk_summary(&self) -> Value {
        let positions: Vec<Value> = self
            .positions_view()
            .into_iter()
            .filter(|p| p.szi.parse::<f64>().is_ok_and(|s| s != 0.0))
            .map(|p| json!({ "coin": p.coin, "szi": p.szi, "upnl": p.upnl }))
            .collect();
        let upnl: f64 = positions
            .iter()
            .filter_map(|p| p["upnl"].as_f64())
            .filter(|v| v.is_finite())
            .sum();
        // the account's value as the exchange reports it (a paper desk of a saved account reads
        // the real account; without one there is none, and equity-proportional copying says so)
        let account_value = self.account_value;
        json!({
            "account": self.user.map(|u| u.to_hex()),
            "network": self.network,
            "exec_mode": self.exec_mode,
            "active": self.active_engine_count(),
            "account_value": account_value,
            "upnl": upnl,
            "positions": positions,
            "copy_lead": self.copy_ledger.is_some(),
            "ws_connected": self.ws_connected,
            // what a real order of this account needs: its own agent key on this machine, and
            // the exchange's word that the agent is approved for it (the group's arming reads it)
            "agent": self.agent.as_ref().map(|a| a.address().to_hex()),
            "agent_approved": self.agent_approved,
            "live_blockers": self.live_blockers_now(),
            "role": accounts_desk::role_view(self.account_role),
            // the builder fee of this account's own VIP tier: what its copied orders carry
            // a FLATTEN ALL of this desk is still sweeping the account
            "flattening": self.flatten.is_some(),
            "fee_tier": self.fee_standing.tier(),
            "fee_bps": self.fee_stamp_for_tier(FeeTier::of(false)).bps(),
        })
    }

    /// Starts (`true`) or stops offering this account's fills to a copier. Starting takes the
    /// positions as they are as the ledger the paper fills are counted from.
    pub(super) fn set_copy_lead(&mut self, on: bool) -> Value {
        if on {
            let ledger: HashMap<String, Decimal> = match self.exec_mode {
                ExecMode::Paper => self
                    .paper
                    .positions()
                    .iter()
                    .map(|(coin, p)| (coin.clone(), p.szi))
                    .collect(),
                ExecMode::Live => self
                    .live_positions
                    .iter()
                    .filter_map(|p| Some((p.coin.clone(), Decimal::from_str(&p.szi).ok()?)))
                    .collect(),
            };
            self.copy_ledger = Some(ledger);
        } else {
            self.copy_ledger = None;
        }
        json!({ "copy_lead": on })
    }

    /// A fill of this account, offered to the copier (only while one follows this desk).
    pub(super) fn publish_copy_fill(&mut self, fill: &Fill) {
        let start_position = self.incoming_start_position.take();
        let Some(ledger) = self.copy_ledger.as_mut() else {
            return;
        };
        let signed = if fill.is_buy { fill.sz } else { -fill.sz };
        let entry = ledger.entry(fill.coin.clone()).or_insert(Decimal::ZERO);
        // the exchange says where the position stood; the ledger follows it
        let start = start_position.unwrap_or(*entry);
        *entry = start + signed;
        let spot = self.universe.get(&fill.coin).is_some_and(|m| m.is_spot());
        let event = CopyFill {
            tid: fill.tid,
            coin: fill.coin.clone(),
            is_buy: fill.is_buy,
            sz: to_f64(fill.sz),
            px: to_f64(fill.px),
            start_position: to_f64(start),
            time_ms: if fill.time_ms > 0 {
                fill.time_ms
            } else {
                now_ms()
            },
            spot,
        };
        let _ = self.copy_tx.send(event);
    }

    /// What the order of a copier comes to on this account: the closing part is only what is held
    /// against the order's side, the opening part is cut to the account's own limits and dropped
    /// under the exchange's minimum. Nothing is sent and nothing changes here.
    fn plan_copy(&self, p: &CopyOrderParams) -> Result<CopyPlan, String> {
        let market = self
            .universe
            .get(&p.coin)
            .ok_or_else(|| format!("unknown market {}", p.coin))?;
        let (spot, sz_decimals, asset) = (market.is_spot(), market.sz_decimals, market.asset_id);
        let name = self.display_name(&p.coin);
        if spot {
            return Err(format!("{name}: spot fills are not copied"));
        }
        let finite = |v: f64| v.is_finite() && v >= 0.0;
        if !finite(p.reduce_sz) || !finite(p.open_sz) || p.reduce_sz + p.open_sz <= 0.0 {
            return Err(format!("{name}: nothing to copy"));
        }
        if !(1.0..=MAX_COPY_SLIPPAGE_BPS).contains(&p.slippage_bps) {
            return Err(format!(
                "the slippage cap of a copied order is 1 to {MAX_COPY_SLIPPAGE_BPS:.0} bps"
            ));
        }
        let mid = self
            .mid_of(&p.coin)
            .ok_or_else(|| format!("{name}: no price yet"))?;
        let position = self.position_of(&p.coin);
        let mut skipped: Vec<String> = Vec::new();
        // the closing part: only what the follower holds against the order's side
        let held_against = if p.is_buy {
            (-position).max(Decimal::ZERO)
        } else {
            position.max(Decimal::ZERO)
        };
        let mut reduce = px::round_sz(px::from_f64(p.reduce_sz), sz_decimals).min(held_against);
        if p.reduce_sz > 0.0 && held_against.is_zero() {
            skipped.push("nothing to reduce: the follower holds no position on that side".into());
        }
        // a reduce-only order under $10 is fine when it closes the whole position
        if !reduce.is_zero()
            && to_f64(reduce) * mid < hl_engines::MIN_ORDER_NOTIONAL
            && reduce < held_against
        {
            skipped.push(format!(
                "a close of {} (${:.2}) is under $10 and not the whole position",
                px::wire(reduce),
                to_f64(reduce) * mid
            ));
            reduce = Decimal::ZERO;
        }
        // the opening part, within the follower's limits
        let mut open = px::round_sz(px::from_f64(p.open_sz), sz_decimals);
        if !open.is_zero() && (self.reduce_only.contains(&p.coin) || self.paused.contains(&p.coin))
        {
            skipped.push("the HIP-3 Guard holds this market: nothing opens".into());
            open = Decimal::ZERO;
        }
        if !open.is_zero() {
            if let Some(cap) = p.max_order_usd.filter(|c| c.is_finite() && *c > 0.0) {
                let room = (cap - to_f64(reduce) * mid).max(0.0);
                let fits = hl_engines::size_for_usd(room, mid, sz_decimals);
                if open > fits {
                    skipped.push(format!(
                        "clipped by the largest order of ${cap:.2}: {} instead of {}",
                        px::wire(fits),
                        px::wire(open)
                    ));
                    open = fits.min(open);
                    open = px::round_sz(open, sz_decimals);
                }
            }
        }
        if !open.is_zero() {
            if let Some(cap) = p.max_position_usd.filter(|c| c.is_finite() && *c > 0.0) {
                // what the follower holds on the opening side once the closing part is done
                let signed_after_reduce = if p.is_buy {
                    position + reduce
                } else {
                    position - reduce
                };
                let on_side = if p.is_buy {
                    signed_after_reduce.max(Decimal::ZERO)
                } else {
                    (-signed_after_reduce).max(Decimal::ZERO)
                };
                let room_usd = (cap - to_f64(on_side) * mid).max(0.0);
                let room = px::round_sz(px::from_f64(room_usd / mid), sz_decimals);
                if open > room {
                    skipped.push(format!(
                        "clipped by the largest position of ${cap:.2}: {} instead of {}",
                        px::wire(room),
                        px::wire(open)
                    ));
                    open = room;
                }
            }
        }
        if !open.is_zero() && to_f64(open) * mid < hl_engines::MIN_ORDER_NOTIONAL {
            skipped.push(format!(
                "an open of {} (${:.2}) {OPEN_UNDER_MIN}",
                px::wire(open),
                to_f64(open) * mid
            ));
            open = Decimal::ZERO;
        }
        Ok(CopyPlan {
            name,
            asset,
            mid,
            reduce,
            open,
            skipped,
        })
    }

    /// A copier's order on this account (see the module comment).
    ///
    /// `close_only`: the order was decided before a kill switch of this desk (its panic epoch is
    /// older): the part that closes still goes, the part that opens is dropped.
    pub(super) fn copy_order(
        &mut self,
        p: &CopyOrderParams,
        now: u64,
        close_only: bool,
    ) -> Result<Value, String> {
        // FLATTEN ALL (of this desk, or of the whole group) sweeps the account for a few seconds:
        // an order that reaches the desk meanwhile would open what the sweep just closed
        if self.flatten.is_some() {
            return Err(format!(
                "{}: this desk is flattening, so a copied order is not sent",
                self.display_name(&p.coin)
            ));
        }
        let CopyPlan {
            name,
            asset,
            reduce,
            mut open,
            mut skipped,
            ..
        } = self.plan_copy(p)?;
        if close_only && !open.is_zero() {
            skipped.push(format!(
                "{PANIC_BARRIER}: an open of {} was decided before the kill switch of this desk and is not sent",
                px::wire(open)
            ));
            open = Decimal::ZERO;
        }
        if reduce.is_zero() && open.is_zero() {
            let why = if skipped.is_empty() {
                "nothing left to send".to_string()
            } else {
                skipped.join("; ")
            };
            self.log_exec(
                "copy",
                "copy",
                &p.coin,
                format!("{}: nothing sent - {why}", p.source),
                "skipped".into(),
                false,
                Timing::default(),
            );
            return Ok(json!({ "sent": [], "skipped": skipped }));
        }
        self.require_fresh(&p.coin, now)?;
        let limit = self.ioc_limit_at(&p.coin, p.is_buy, p.slippage_bps)?;
        // the part that opens asks the Tilt Guard; the part that reduces never does
        if !open.is_zero() {
            let size = to_f64(open);
            self.tilt_gate(&p.coin, p.is_buy, None, Some(size * to_f64(limit)), now)?;
        }
        let mut sent = Vec::new();
        for (sz, reduce_only) in [(reduce, true), (open, false)] {
            if sz.is_zero() {
                continue;
            }
            let req_id = self.next_manual_req();
            self.exec(
                Owner::Manual,
                ExecCmd::Place {
                    req_id,
                    coin: p.coin.clone(),
                    asset,
                    is_buy: p.is_buy,
                    px: limit,
                    sz,
                    tif: Tif::Ioc,
                    reduce_only,
                    cloid: make_cloid(0, 9, req_id),
                },
            );
            sent.push(json!({
                "size": px::wire(sz),
                "reduce_only": reduce_only,
                "limit_px": px::wire(limit),
            }));
        }
        let side = if p.is_buy { "BUY" } else { "SELL" };
        let text = format!(
            "{}: {side} {} reduce-only + {} IOC within {} bps{}",
            p.source,
            px::wire(reduce),
            px::wire(open),
            p.slippage_bps,
            if skipped.is_empty() {
                String::new()
            } else {
                format!(" ({})", skipped.join("; "))
            }
        );
        self.log_exec(
            "copy",
            "copy",
            &p.coin,
            text,
            "sent".into(),
            true,
            Timing::default(),
        );
        self.state_dirty = true;
        Ok(json!({ "name": name, "sent": sent, "skipped": skipped }))
    }

    /// What this desk would do with a copier's order, worked out like `copy_order` and never
    /// sent: the orders (size, whether reduce-only, notional), what was cut or dropped and why,
    /// what would hold the order back at this moment, and the builder fee the order would carry
    /// (the rate of this account's own VIP tier).
    pub(super) fn copy_preview(&self, p: &CopyOrderParams, now: u64) -> Result<Value, String> {
        let plan = self.plan_copy(p)?;
        let mut held_back: Option<String> = None;
        if self.flatten.is_some() {
            held_back = Some("this desk is flattening: a copied order is not sent".into());
        } else if plan.reduce.is_zero() && plan.open.is_zero() {
            // nothing to send: the reasons are in `skipped`
        } else if let Err(why) = self.require_fresh(&p.coin, now) {
            held_back = Some(why);
        } else if let Err(why) = self.ioc_limit_at(&p.coin, p.is_buy, p.slippage_bps) {
            held_back = Some(why);
        } else if !plan.open.is_zero() {
            // a Hard lock of the Tilt Guard refuses an order that opens, whoever sends it
            let view = self.tilt_view(now);
            if view["lock"]["enforced"] == true {
                held_back = Some(format!(
                    "the Tilt Guard holds new entries: {}",
                    view["lock"]["reason"].as_str().unwrap_or("a lock is on")
                ));
            }
        }
        let orders: Vec<Value> = [(plan.reduce, true), (plan.open, false)]
            .into_iter()
            .filter(|(sz, _)| !sz.is_zero())
            .map(|(sz, reduce_only)| {
                json!({
                    "size": px::wire(sz),
                    "reduce_only": reduce_only,
                    "notional_usd": to_f64(sz) * plan.mid,
                })
            })
            .collect();
        let stamp = self.fee_stamp(&p.coin);
        Ok(json!({
            "name": plan.name,
            "mid": plan.mid,
            "orders": orders,
            "skipped": plan.skipped,
            "held_back": held_back,
            "fee_bps": stamp.bps(),
            "fee_tier": self.fee_standing.tier(),
            "exec_mode": self.exec_mode,
        }))
    }

    /// The desk's last burst of fills as a copier would take it: the fills on one market and side
    /// that came within `COPY_BATCH_MS` of each other, summed, with the position the first of
    /// them started from (the position now, less what the burst moved it by).
    pub(super) fn last_burst(&self) -> Result<Value, String> {
        let last = self
            .fill_journal
            .back()
            .ok_or("this desk has made no fill yet in this session")?;
        let (coin, is_buy) = (last.coin.clone(), last.is_buy);
        let mut sz = 0.0;
        let mut edge = last.t_ms;
        let mut fills = 0u32;
        let mut tid = last.tid;
        let mut told_start = None;
        for record in self.fill_journal.iter().rev() {
            if record.coin != coin
                || record.is_buy != is_buy
                || edge.saturating_sub(record.t_ms) > crate::desks::COPY_BATCH_MS
            {
                break;
            }
            sz += record.sz;
            edge = record.t_ms;
            fills += 1;
            tid = record.tid;
            told_start = self.day_ledger.start_of(record.tid);
        }
        let spot = self.universe.get(&coin).is_some_and(|m| m.is_spot());
        let held = to_f64(self.position_of(&coin));
        let signed = if is_buy { sz } else { -sz };
        Ok(json!({
            "tid": tid,
            "coin": coin,
            "name": last.name,
            "is_buy": is_buy,
            "sz": sz,
            "px": last.px,
            // the exchange's own word for the first fill of the burst; the position now less
            // the burst otherwise (right as long as nothing came after it, and on a paper desk)
            "start_position": told_start.unwrap_or(held - signed),
            "time_ms": last.t_ms,
            "spot": spot,
            "fills": fills,
        }))
    }

    /// A fill of this account, counted towards today's figure.
    pub(super) fn day_ledger_fill(&mut self, fill: &Fill, realized: Option<f64>, at: u64) {
        let net = fill_net(realized, fill.fee);
        self.day_ledger.add(fill.tid, at, net);
        if let Some(start) = self.incoming_start_position {
            self.day_ledger.note_start(fill.tid, to_f64(start));
        }
    }

    /// What this account made or lost since the UTC day began: the realized part (after fees)
    /// from the ledger, the unrealized part from the open positions, and whether the journal's
    /// earlier rows of the day are in.
    pub(super) fn day_pnl_view(&mut self, now: u64) -> Value {
        let (realized, fills) = self.day_ledger.view(now);
        let positions = self.positions_view();
        let unrealized: f64 = positions
            .iter()
            .filter(|p| p.szi.parse::<f64>().is_ok_and(|s| s != 0.0))
            .filter_map(|p| p.upnl)
            .filter(|v| v.is_finite())
            .sum();
        json!({
            "day_start_ms": DayLedger::day_start(now),
            "realized_usd": realized,
            "unrealized_usd": unrealized,
            "total_usd": realized + unrealized,
            "fills": fills,
            "complete": self.day_ledger.complete(),
            "account_value": self.account_value,
        })
    }

    /// The first ask for the day's figure reads the journal's rows from before this session,
    /// away from the trading thread; the answer comes back through `DayPnlBackfilled`.
    pub(super) fn day_pnl_request(&mut self, reply: oneshot::Sender<Result<Value, String>>) {
        if self.day_ledger.backfill != Backfill::None {
            let now = now_ms();
            let _ = reply.send(Ok(self.day_pnl_view(now)));
            return;
        }
        let Some(path) = self.journal.as_ref().map(|j| j.path().to_path_buf()) else {
            self.day_ledger.backfill = Backfill::Done;
            let now = now_ms();
            let _ = reply.send(Ok(self.day_pnl_view(now)));
            return;
        };
        self.day_ledger.backfill = Backfill::Asked;
        let (tx, session_ms) = (self.tx.clone(), self.started_ms);
        tokio::task::spawn_blocking(move || {
            let data = crate::journal::read(&path, crate::journal::JOURNAL_LIMIT);
            let rows = journal_rows(
                data.fills.iter().map(|entry| {
                    (
                        entry.fill.tid,
                        entry.fill.t_ms,
                        entry.fill.realized_pnl_usd,
                        entry.fill.fee_usd,
                    )
                }),
                now_ms(),
                session_ms,
            );
            let _ = tx.send(CoreMsg::Api(ApiRequest::DayPnlBackfilled { rows }, reply));
        });
    }

    /// The journal's rows are in: they are today's figure from before the session.
    pub(super) fn day_pnl_backfilled(&mut self, rows: Vec<(u64, u64, f64)>) -> Value {
        for (tid, t_ms, net) in rows {
            self.day_ledger.add(tid, t_ms, net);
        }
        self.day_ledger.backfill = Backfill::Done;
        let now = now_ms();
        self.day_pnl_view(now)
    }

    /// The group's word in this desk's own log and alerts: why copying stopped, what was cancelled
    /// and flattened. `critical`: a limit was breached or the emergency button was pressed.
    pub(super) fn group_note(&mut self, text: String, critical: bool) -> Value {
        self.log_exec(
            "group",
            "group",
            "",
            text.clone(),
            if critical { "stopped" } else { "noted" }.into(),
            !critical,
            Timing::default(),
        );
        self.alert(
            if critical {
                AlertLevel::Critical
            } else {
                AlertLevel::Info
            },
            "",
            text,
        );
        self.state_dirty = true;
        json!({ "ok": true })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fill(is_buy: bool, sz: f64, start: f64) -> CopyFill {
        CopyFill {
            tid: 1,
            coin: "ETH".into(),
            is_buy,
            sz,
            px: 1_600.0,
            start_position: start,
            time_ms: 1,
            spot: false,
        }
    }

    #[test]
    fn a_fill_splits_into_what_it_closed_and_what_it_opened() {
        assert_eq!(fill(true, 2.0, 0.0).split(), (0.0, 2.0), "a fresh long");
        assert_eq!(fill(true, 1.0, 3.0).split(), (0.0, 1.0), "added to a long");
        assert_eq!(
            fill(false, 1.0, 3.0).split(),
            (1.0, 0.0),
            "part of a long closed"
        );
        assert_eq!(
            fill(false, 3.0, 1.0).split(),
            (1.0, 2.0),
            "a long flipped to a short"
        );
        assert_eq!(
            fill(true, 0.5, -2.0).split(),
            (0.5, 0.0),
            "part of a short closed"
        );
        assert_eq!(
            fill(true, 3.0, -2.0).split(),
            (2.0, 1.0),
            "a short flipped to a long"
        );
    }

    // ----- what a follower desk makes of an order (`plan_copy`), on an offline core -----------

    /// A LIVE offline core with the account's positions as given (coin, signed size).
    fn desk_holding(held: &[(&str, &str)]) -> Core {
        let (mut core, _rx, _ui) = super::super::offline_core(8);
        core.exec_mode = ExecMode::Live;
        for (coin, szi) in held {
            core.live_positions.push(PositionView {
                coin: coin.to_string(),
                szi: szi.to_string(),
                entry_px: 10.0,
                mark_px: None,
                notional: None,
                upnl: Some(0.0),
                realized: None,
                margin_used: None,
                liquidation_px: None,
                leverage: None,
                cross: None,
                adl_index: None,
                adl_rank: None,
            });
        }
        core
    }

    fn order(coin: &str, is_buy: bool, reduce: f64, open: f64) -> CopyOrderParams {
        CopyOrderParams {
            coin: coin.into(),
            is_buy,
            reduce_sz: reduce,
            open_sz: open,
            slippage_bps: 30.0,
            max_order_usd: None,
            max_position_usd: None,
            source: "test".into(),
        }
    }

    // SOAK0 trades at 10.00 and SOAK2 at 24.60 on the offline core, both with two size decimals.
    #[test]
    fn the_hard_cap_per_trade_clips_an_open_and_says_so() {
        let core = desk_holding(&[]);
        let plan = core
            .plan_copy(&CopyOrderParams {
                max_order_usd: Some(15.0),
                ..order("SOAK2", true, 0.0, 1.0)
            })
            .unwrap();
        assert_eq!(px::wire(plan.open), "0.6", "$15 at 24.60 is 0.60");
        assert_eq!(plan.skipped.len(), 1, "{:?}", plan.skipped);
        assert_eq!(
            plan.skipped[0],
            "clipped by the largest order of $15.00: 0.6 instead of 1"
        );
        // no cap: the order as it is
        let plain = core.plan_copy(&order("SOAK2", true, 0.0, 1.0)).unwrap();
        assert_eq!((px::wire(plain.open), plain.skipped.len()), ("1".into(), 0));
        // a cap that leaves less than $10 drops the order, with both reasons
        let tiny = core
            .plan_copy(&CopyOrderParams {
                max_order_usd: Some(8.0),
                ..order("SOAK2", true, 0.0, 1.0)
            })
            .unwrap();
        assert!(tiny.open.is_zero());
        assert!(
            tiny.skipped
                .last()
                .unwrap()
                .contains("under the $10 minimum"),
            "{:?}",
            tiny.skipped
        );
    }

    #[test]
    fn an_open_under_ten_dollars_is_dropped_and_the_largest_position_clips() {
        let core = desk_holding(&[("SOAK2", "0.5")]);
        // $3 of SOAK0
        let small = core.plan_copy(&order("SOAK0", true, 0.0, 0.3)).unwrap();
        assert!(small.open.is_zero());
        assert_eq!(
            small.skipped,
            ["an open of 0.3 ($3.00) is under the $10 minimum"]
        );
        // the follower holds 0.5 SOAK2 ($12.30) and may hold $30: room for 0.71 more
        let clipped = core
            .plan_copy(&CopyOrderParams {
                max_position_usd: Some(30.0),
                ..order("SOAK2", true, 0.0, 2.0)
            })
            .unwrap();
        assert_eq!(px::wire(clipped.open), "0.71");
        assert!(
            clipped.skipped[0]
                .starts_with("clipped by the largest position of $30.00: 0.71 instead of 2"),
            "{:?}",
            clipped.skipped
        );
        // both caps together: the tighter one wins
        let both = core
            .plan_copy(&CopyOrderParams {
                max_order_usd: Some(20.0),
                max_position_usd: Some(30.0),
                ..order("SOAK2", true, 0.0, 2.0)
            })
            .unwrap();
        assert_eq!(
            px::wire(both.open),
            "0.71",
            "0.81 by the order cap, 0.71 by the position cap"
        );
    }

    #[test]
    fn a_close_is_never_more_than_the_follower_holds_and_never_opens() {
        let core = desk_holding(&[("SOAK2", "0.5"), ("SOAK0", "-0.3")]);
        // the leader sold 2 against a long of 2: this follower holds 0.5, so it closes 0.5, whole
        let held = core.plan_copy(&order("SOAK2", false, 2.0, 0.0)).unwrap();
        assert_eq!(
            (px::wire(held.reduce), held.open.is_zero()),
            ("0.5".into(), true)
        );
        // a close of $3 that is not the whole position is dropped
        let part = core.plan_copy(&order("SOAK0", true, 0.1, 0.0)).unwrap();
        assert!(part.reduce.is_zero() && part.open.is_zero());
        assert_eq!(
            part.skipped,
            ["a close of 0.1 ($1.00) is under $10 and not the whole position"]
        );
        // the whole of a $3 short may close: closing the whole position is allowed under $10
        let whole = core.plan_copy(&order("SOAK0", true, 0.3, 0.0)).unwrap();
        assert_eq!(px::wire(whole.reduce), "0.3");
        // a follower on the other side of the leader's close: nothing to reduce, and nothing opens
        let wrong_side = core.plan_copy(&order("SOAK2", true, 1.0, 0.0)).unwrap();
        assert!(wrong_side.reduce.is_zero() && wrong_side.open.is_zero());
        assert_eq!(
            wrong_side.skipped,
            ["nothing to reduce: the follower holds no position on that side"]
        );
        // a flat follower
        let flat = core.plan_copy(&order("SOAK4", false, 1.0, 0.0)).unwrap();
        assert!(flat.reduce.is_zero() && flat.open.is_zero());
    }

    #[test]
    fn a_preview_is_the_plan_with_its_reasons_and_the_fee_and_it_sends_nothing() {
        let mut core = desk_holding(&[]);
        core.builder = BuilderConfig::new(
            Address::from_hex("0x8c967E73E7B15087c42A10D344cFf4c96D877f1D").unwrap(),
        );
        let preview = core
            .copy_preview(
                &CopyOrderParams {
                    max_order_usd: Some(15.0),
                    ..order("SOAK2", true, 0.0, 1.0)
                },
                now_ms(),
            )
            .unwrap();
        assert_eq!(preview["orders"][0]["size"], "0.6");
        assert_eq!(preview["orders"][0]["reduce_only"], false);
        let notional = preview["orders"][0]["notional_usd"].as_f64().unwrap();
        assert!((notional - 14.76).abs() < 1e-9, "{notional}");
        assert_eq!(
            preview["skipped"][0],
            "clipped by the largest order of $15.00: 0.6 instead of 1"
        );
        // the Standard tier of a validator perp: 0.5 bps
        assert_eq!(preview["fee_bps"], 0.5);
        assert_eq!(preview["fee_tier"], "standard");
        assert!(core.exec_mode == ExecMode::Live);
        assert!(
            core.fill_journal.is_empty() && core.live_orders.is_empty(),
            "nothing was sent or logged"
        );
        // a market that is not known, a spot fill, an empty order: refused in the core's words
        assert!(core
            .copy_preview(&order("NOPE", true, 0.0, 1.0), now_ms())
            .is_err());
        assert!(core
            .copy_preview(&order("SOAK0", true, 0.0, 0.0), now_ms())
            .unwrap_err()
            .ends_with("nothing to copy"));
    }

    #[test]
    fn a_desk_that_is_flattening_takes_no_copied_order() {
        let mut core = desk_holding(&[]);
        core.flatten = Some(Flatten {
            started_ms: 1,
            sweeps: vec![10],
            held: Default::default(),
            looked_ms: 1,
            closing: Default::default(),
            unanswered: Default::default(),
            sends: 0,
            refunded: 0,
            refused_429: 0,
            caps_bps: vec![300.0, 300.0],
            anchors: Default::default(),
            step: 0,
            reason: "FLATTEN ALL",
            first_done: false,
            flat_ms: None,
            dust: Default::default(),
            unread_asked_ms: 0,
            stale_from_ms: 1,
            found: Vec::new(),
        });
        let refused = core
            .copy_order(&order("SOAK2", true, 0.0, 1.0), now_ms(), false)
            .unwrap_err();
        assert!(refused.contains("this desk is flattening"), "{refused}");
        let preview = core
            .copy_preview(&order("SOAK2", true, 0.0, 1.0), now_ms())
            .unwrap();
        assert_eq!(
            preview["held_back"],
            "this desk is flattening: a copied order is not sent"
        );
    }

    // ----- the day's figure -------------------------------------------------------------------

    const DAY: u64 = 86_400_000;

    #[test]
    fn the_day_counts_from_the_utc_midnight_and_starts_over_after_it() {
        let day_one = 20_000 * DAY;
        let mut ledger = DayLedger::default();
        ledger.add(1, day_one + 1_000, -3.0);
        ledger.add(2, day_one + 5_000, 1.5);
        assert_eq!(ledger.view(day_one + 6_000), (-1.5, 2));
        // a fill of yesterday arrives late: it is not today's
        ledger.add(3, day_one - 1, -100.0);
        assert_eq!(ledger.view(day_one + 7_000), (-1.5, 2));
        // the same fill twice (the exchange replays recent fills, the journal has them): once
        ledger.add(2, day_one + 5_000, 1.5);
        assert_eq!(ledger.view(day_one + 8_000), (-1.5, 2));
        // the next UTC day: the figure starts over, also for a view that comes before any fill
        assert_eq!(ledger.view(day_one + DAY), (0.0, 0));
        ledger.add(4, day_one + DAY + 10, -2.0);
        assert_eq!(ledger.view(day_one + DAY + 20), (-2.0, 1));
        assert_eq!(DayLedger::day_start(day_one + 12_345), day_one);
        // a figure that is not a number is no fill
        ledger.add(5, day_one + DAY + 30, f64::NAN);
        assert_eq!(ledger.view(day_one + DAY + 40), (-2.0, 1));
        // the position a fill started from is kept for a while
        ledger.note_start(9, 1.5);
        assert_eq!((ledger.start_of(9), ledger.start_of(10)), (Some(1.5), None));
    }

    #[test]
    fn a_fill_is_its_realized_pnl_less_its_fee() {
        assert_eq!(fill_net(Some(-1.5), Some(0.25)), -1.75);
        assert_eq!(
            fill_net(None, Some(0.25)),
            -0.25,
            "an opening fill costs its fee"
        );
        assert_eq!(fill_net(Some(2.0), None), 2.0);
        assert_eq!(fill_net(Some(f64::NAN), Some(f64::INFINITY)), 0.0);
        assert_eq!(fill_net(Some(1.0), Some(-0.1)), 1.1, "a rebate adds");
    }

    #[test]
    fn the_journal_gives_the_rows_of_today_from_before_the_session_only() {
        let today = 20_000 * DAY;
        let now = today + 10 * 3_600_000;
        let session = today + 8 * 3_600_000;
        let rows = journal_rows(
            [
                (1, today - 5, Some(-9.0), Some(0.1)),
                (2, today + 60_000, Some(-2.0), Some(0.2)),
                (3, today + 7 * 3_600_000, None, Some(0.05)),
                (4, session, Some(5.0), None),
                (5, session + 1, Some(7.0), None),
            ],
            now,
            session,
        );
        assert_eq!(
            rows,
            vec![(2, today + 60_000, -2.2), (3, today + 7 * 3_600_000, -0.05)],
            "yesterday's, and the session's own (counted live), are left out"
        );
    }
}
