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
    /// the closing size that is not sent now and is owed (see [`CopyBook`]): the desk has not
    /// seen yet what its own orders left of the position
    owed: Decimal,
}

/// A copied order waits this long for the exchange's answer before the desk stops counting it as
/// on its way (the REST call gives up sooner).
const COPY_ANSWER_MS: u64 = 15_000;
/// After the answer, the fills of a copied order are waited for on the stream this long: past
/// it the snapshot alone says what the account holds, as before.
const COPY_SETTLE_MS: u64 = 3_000;
/// A close that could not be sent is tried again this often...
const COPY_OWED_RETRY_MS: u64 = 200;
/// ...and for this long, after which the desk says that it could not be sent.
pub(super) const COPY_OWED_MS: u64 = 60_000;
/// A state stamped after a fill that shows another position than the fill left is not believed
/// for this long after the fill: the read may have been answered by a node that has not caught
/// up with the fill (the stamp is then the time of the answer, not of what it holds). A state
/// that agrees with the fill, or a later one, replaces the stream's position at once.
const COPY_STATE_GRACE_MS: u64 = 2_000;
/// While a close is owed the account is read this often (every 5 s otherwise): the snapshot is
/// what tells a desk that saw none of its own fills where it stands. The extra read is held back
/// while the exchange is pushing back (HTTP 429 to anything this desk sent, the rate guard's
/// backoff) and while the IP address's minute is heavy: it waits, the debt does not.
const COPY_OWED_READ_MS: u64 = 1_000;
/// A close the exchange refused with HTTP 429 (or the rate guard refused locally) is sent again
/// no sooner than this; the rate guard spaces the tries further while it pushes back.
const COPY_REFUSED_RETRY_MS: u64 = 1_000;
/// After a 429 the extra account read pauses this long, doubling with each further 429 up to
/// `COPY_READ_PAUSE_MAX_MS`; thirty quiet seconds start it over.
const COPY_READ_PAUSE_MS: u64 = 1_000;
const COPY_READ_PAUSE_MAX_MS: u64 = 10_000;
const COPY_READ_QUIET_MS: u64 = 30_000;

/// What a follower desk knows of its own position on a market beyond the account snapshot.
///
/// The snapshot (`clearinghouseState`, a REST read asked for after every fill) is behind the
/// account for a moment after each of the desk's own fills, and for as long as the read fails
/// (HTTP 429: every desk is behind the same IP address). A copied close cut to that snapshot was
/// skipped, or cut short, when it came in that moment - and the follower kept a position its
/// leader had closed. So for a copied order the desk counts three things the snapshot lacks:
///
/// * its own fills on the stream: Hyperliquid stamps each with the position it started from, so
///   the position after the newest fill is known at once, until a state taken after it is in
///   (one that agrees with the fill, or is stamped `COPY_STATE_GRACE_MS` later);
/// * the copied orders it has sent whose fills it has not seen yet: what such a close is about
///   to take off is not closed a second time, and while one is on its way the position is not
///   settled;
/// * the closing size it could not send while the position was not settled: owed, and sent as
///   soon as it is (never more than the desk then holds, reduce-only as ever).
#[derive(Debug, Default)]
pub(super) struct CopyBook {
    /// market -> this account's newest fill on the stream
    stream: HashMap<String, StreamFill>,
    /// dex -> the state the desk's positions on it come from: the exchange's time of it (when
    /// stamped) and when the desk asked for it
    states: HashMap<String, (Option<u64>, u64)>,
    /// request id -> a copied order whose outcome the position does not show yet
    unsettled: HashMap<u64, UnsettledCopy>,
    /// market -> the closing size still to send
    owed: HashMap<String, OwedClose>,
    /// when the owed closes were last looked at
    checked_ms: u64,
    /// when the account was last asked for on their behalf
    read_ms: u64,
    /// the newest HTTP 429 of the client already counted for the pause of that read
    seen_429_ms: u64,
    /// how many 429s in a row the pause has doubled for, and until when the read is paused
    read_pause_level: u32,
    read_pause_until_ms: u64,
    /// tests only: the debt's deadline in place of `COPY_OWED_MS`
    #[cfg(test)]
    owed_ms_for_tests: Option<u64>,
}

impl CopyBook {
    /// How long a close may stay owed.
    fn owed_ms(&self) -> u64 {
        #[cfg(test)]
        if let Some(ms) = self.owed_ms_for_tests {
            return ms;
        }
        COPY_OWED_MS
    }
}

/// Why a copied order was sent, kept with it so that a close the exchange refused for its rate
/// limit can go back into the debt as it was: the slippage cap it was asked with, the line it
/// carries in the log, when the close was first wanted (the debt's deadline counts from it,
/// however many tries the limit takes) and how many times the limit has refused it so far.
#[derive(Debug, Clone)]
struct CopyWhy {
    slippage_bps: f64,
    source: String,
    since_ms: u64,
    refusals: u32,
}

#[derive(Debug, Clone, Copy)]
struct StreamFill {
    /// the exchange's time of the fill
    fill_ms: u64,
    /// when it reached the desk
    seen_ms: u64,
    /// the signed position before and after it (`None`: the fill did not say, or two fills of
    /// the same millisecond came in an order that cannot be told)
    start: Option<Decimal>,
    after: Option<Decimal>,
}

/// How the newest fill of the stream stands to the state the desk's positions come from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamStanding {
    /// no state taken after the fill is in: the fill says where the position is
    Newer,
    /// a state stamped after the fill shows another position, within `COPY_STATE_GRACE_MS` of it
    Disputed,
    /// the state holds the fill: the snapshot is the position
    Held,
}

impl StreamFill {
    /// `state`: the exchange's stamp of the dex's state (when it has one) and when the desk asked
    /// for it; `snapshot`: the position that state shows on the fill's market.
    fn standing(&self, state: Option<(Option<u64>, u64)>, snapshot: Decimal) -> StreamStanding {
        // by the exchange's clock when the state is stamped, by the desk's otherwise
        let (state_at, fill_at) = match state {
            None => return StreamStanding::Newer,
            Some((Some(state_ms), _)) => (state_ms, self.fill_ms),
            Some((None, requested_ms)) => (requested_ms, self.seen_ms),
        };
        if state_at <= fill_at {
            StreamStanding::Newer
        } else if self.after.is_some_and(|after| after != snapshot)
            && state_at < fill_at + COPY_STATE_GRACE_MS
        {
            StreamStanding::Disputed
        } else {
            StreamStanding::Held
        }
    }
}

#[derive(Debug, Clone)]
struct UnsettledCopy {
    coin: String,
    cloid: Cloid,
    is_buy: bool,
    reduce_only: bool,
    sz: Decimal,
    sent_ms: u64,
    /// what the exchange's answer said was filled, and when the answer came (`None` as the size:
    /// the answer was lost on the way, so the order may have filled)
    answered: Option<(Option<Decimal>, u64)>,
    /// what the stream has shown of it
    seen: Decimal,
    why: CopyWhy,
}

impl UnsettledCopy {
    /// What this order may still take off (or add to) the position without the desk having seen
    /// it.
    fn pending(&self) -> Decimal {
        let filled = match self.answered {
            Some((Some(filled), _)) => filled,
            _ => self.sz,
        };
        (filled - self.seen).max(Decimal::ZERO)
    }
}

#[derive(Debug, Clone)]
struct OwedClose {
    is_buy: bool,
    sz: Decimal,
    since_ms: u64,
    slippage_bps: f64,
    source: String,
    /// the last refusal for the rate limit that sent a close back into this debt, and how many
    /// there were: past the deadline such a debt is not sent again, it is said
    refused: Option<(String, u32)>,
    /// not sent before this (a refused close waits a moment before it is tried again)
    not_before_ms: u64,
}

/// The words of a rate-limit refusal in an answer: the exchange's HTTP 429 or the rate guard's own
/// refusal, one error for a whole batch counting for each of its orders.
fn rate_limited(result: &ExecResult) -> Option<String> {
    match result {
        ExecResult::Rejected {
            kind: RejectKind::RateLimited,
            message,
        } => Some(message.clone()),
        ExecResult::Batch(items) if !items.is_empty() => {
            let all = items.iter().all(|r| rate_limited(r).is_some());
            all.then(|| items.first().and_then(rate_limited)).flatten()
        }
        _ => None,
    }
}

impl Core {
    /// Tests only: the debt's deadline, in place of `COPY_OWED_MS`.
    #[cfg(test)]
    pub(super) fn copy_owed_deadline_for_tests(&mut self, ms: u64) {
        self.copy_book.owed_ms_for_tests = Some(ms);
    }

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
        // the position as far as the desk knows it, and whether that is settled (`CopyBook`)
        let (position, settled) = self.copy_view(&p.coin);
        let mut skipped: Vec<String> = Vec::new();
        // the closing part: only what the follower holds against the order's side, less what its
        // closes already on their way are about to take off
        let held_against = self.copy_closable(&p.coin, p.is_buy, position);
        let wanted = px::round_sz(px::from_f64(p.reduce_sz), sz_decimals);
        let mut reduce = wanted.min(held_against);
        if p.reduce_sz > 0.0 && held_against.is_zero() && settled {
            skipped.push("nothing to reduce: the follower holds no position on that side".into());
        }
        // a reduce-only order under $10 is fine when it closes the whole position
        if !reduce.is_zero()
            && to_f64(reduce) * mid < hl_engines::MIN_ORDER_NOTIONAL
            && reduce < held_against
        {
            if settled {
                skipped.push(format!(
                    "a close of {} (${:.2}) is under $10 and not the whole position",
                    px::wire(reduce),
                    to_f64(reduce) * mid
                ));
            }
            reduce = Decimal::ZERO;
        }
        // what the desk cannot close on a position it has not seen settle is owed, not dropped
        let owed = if settled {
            Decimal::ZERO
        } else {
            wanted - reduce
        };
        if !owed.is_zero() {
            skipped.push(format!(
                "a close of {} waits until this desk has seen its own position (an order of its own is on its way, or the account is not read yet): it is sent then",
                px::wire(owed)
            ));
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
            owed,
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
            owed,
            ..
        } = self.plan_copy(p)?;
        // the closing size this desk cannot send yet is kept and sent when its position is settled
        if !owed.is_zero() {
            self.copy_owe(&p.coin, p.is_buy, owed, p.slippage_bps, &p.source, now);
        }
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
        // a close held back by the state of the market data (stale, no price to cap it with) is
        // owed too: it goes as soon as the data is live again, the part that opens does not
        let limit = match self
            .require_fresh(&p.coin, now)
            .and_then(|()| self.ioc_limit_at(&p.coin, p.is_buy, p.slippage_bps))
        {
            Ok(limit) => limit,
            Err(why) => {
                if !reduce.is_zero() {
                    self.copy_owe(&p.coin, p.is_buy, reduce, p.slippage_bps, &p.source, now);
                }
                return Err(why);
            }
        };
        // the part that opens asks the Tilt Guard; the part that reduces never does
        if !open.is_zero() {
            let size = to_f64(open);
            self.tilt_gate(&p.coin, p.is_buy, None, Some(size * to_f64(limit)), now)?;
        }
        let mut sent = Vec::new();
        let why = CopyWhy {
            slippage_bps: p.slippage_bps,
            source: p.source.clone(),
            since_ms: now,
            refusals: 0,
        };
        for (sz, reduce_only) in [(reduce, true), (open, false)] {
            if sz.is_zero() {
                continue;
            }
            self.copy_place(&p.coin, asset, p.is_buy, limit, sz, reduce_only, now, &why);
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

    /// One IOC of a copied order, counted as on its way until the desk has seen what it did.
    #[allow(clippy::too_many_arguments)]
    fn copy_place(
        &mut self,
        coin: &str,
        asset: u32,
        is_buy: bool,
        limit: Decimal,
        sz: Decimal,
        reduce_only: bool,
        now: u64,
        why: &CopyWhy,
    ) {
        let req_id = self.next_manual_req();
        let cloid = make_cloid(0, 9, req_id);
        if self.exec_mode == ExecMode::Live {
            self.copy_book.unsettled.insert(
                req_id,
                UnsettledCopy {
                    coin: coin.to_string(),
                    cloid,
                    is_buy,
                    reduce_only,
                    sz,
                    sent_ms: now,
                    answered: None,
                    seen: Decimal::ZERO,
                    why: why.clone(),
                },
            );
        }
        self.exec(
            Owner::Manual,
            ExecCmd::Place {
                req_id,
                coin: coin.to_string(),
                asset,
                is_buy,
                px: limit,
                sz,
                tif: Tif::Ioc,
                reduce_only,
                cloid,
            },
        );
    }

    /// The signed position on `coin` as far as the desk knows it for a copied order, and whether
    /// that is settled: nothing of the desk's own is on its way there and the account was read.
    /// Paper positions are exact. Live: the snapshot, or the position after the account's newest
    /// fill on the stream while no state taken after that fill is in ([`CopyBook`]).
    fn copy_view(&self, coin: &str) -> (Decimal, bool) {
        let snapshot = self.position_of(coin);
        if self.exec_mode == ExecMode::Paper {
            return (snapshot, true);
        }
        let book = &self.copy_book;
        let state = book.states.get(hip3::split_coin(coin).0).copied();
        let on_its_way = book.unsettled.values().any(|u| u.coin == coin);
        let Some(fill) = book.stream.get(coin) else {
            return (snapshot, state.is_some() && !on_its_way);
        };
        match (fill.standing(state, snapshot), fill.after) {
            (StreamStanding::Held, _) => (snapshot, state.is_some() && !on_its_way),
            (StreamStanding::Newer, Some(after)) => (after, !on_its_way),
            // the state and the fill disagree, and it is too early to tell which is behind
            (StreamStanding::Disputed, Some(after)) => (after, false),
            (_, None) => (snapshot, false),
        }
    }

    /// What a copied close on `coin` may take off now: the position held against the order's side,
    /// less what the desk's closes already on their way are about to take off it.
    fn copy_closable(&self, coin: &str, is_buy: bool, position: Decimal) -> Decimal {
        let held_against = if is_buy {
            (-position).max(Decimal::ZERO)
        } else {
            position.max(Decimal::ZERO)
        };
        let closing: Decimal = self
            .copy_book
            .unsettled
            .values()
            .filter(|u| u.coin == coin && u.reduce_only && u.is_buy == is_buy)
            .map(UnsettledCopy::pending)
            .sum();
        (held_against - closing).max(Decimal::ZERO)
    }

    /// A closing size that could not be sent is owed from now on. What is owed the other way on
    /// the market is taken off first: the leader closed a long and then a short, and the follower
    /// saw neither settle.
    fn copy_owe(
        &mut self,
        coin: &str,
        is_buy: bool,
        sz: Decimal,
        slippage_bps: f64,
        source: &str,
        now: u64,
    ) {
        let why = CopyWhy {
            slippage_bps,
            source: source.to_string(),
            since_ms: now,
            refusals: 0,
        };
        if !self.owe_into(coin, is_buy, sz, &why, None) {
            return;
        }
        // the account is read at once: the position is what the close waits for (unless the
        // exchange is pushing back: the next tick's read waits for that to pass)
        if self.copy_read_allowed(now) {
            self.last_account_ms = 0;
        }
        self.copy_book.read_ms = now;
        self.copy_book.checked_ms = 0;
    }

    /// Adds `sz` to what is owed on `coin` (netted as in [`Core::copy_owe`]). `refused`: the
    /// words of the rate-limit refusal that sends a close back, and when: the debt keeps the
    /// deadline of the first try, remembers the refusal and waits a moment before it is sent
    /// again. `false`: nothing is owed (paper, or no size).
    fn owe_into(
        &mut self,
        coin: &str,
        is_buy: bool,
        sz: Decimal,
        why: &CopyWhy,
        refused: Option<(&str, u64)>,
    ) -> bool {
        if self.exec_mode == ExecMode::Paper || sz <= Decimal::ZERO {
            return false;
        }
        let fresh = |sz: Decimal| OwedClose {
            is_buy,
            sz,
            since_ms: why.since_ms,
            slippage_bps: why.slippage_bps,
            source: why.source.clone(),
            refused: None,
            not_before_ms: 0,
        };
        let entry = self
            .copy_book
            .owed
            .entry(coin.to_string())
            .or_insert_with(|| fresh(Decimal::ZERO));
        if entry.is_buy == is_buy {
            entry.sz += sz;
            // the older of the two wants: a close that was refused keeps the time it was first wanted
            entry.since_ms = entry.since_ms.min(why.since_ms);
        } else if entry.sz > sz {
            entry.sz -= sz;
        } else {
            *entry = fresh(sz - entry.sz);
        }
        if let Some((message, now)) = refused {
            let before = entry.refused.as_ref().map_or(0, |(_, tries)| *tries);
            entry.refused = Some((message.to_string(), before.max(why.refusals) + 1));
            entry.not_before_ms = now + COPY_REFUSED_RETRY_MS;
        }
        if entry.sz.is_zero() {
            self.copy_book.owed.remove(coin);
        }
        true
    }

    /// Whether the extra read of the account that a debt asks for every second may go now. Not
    /// while the exchange pushes back: after an HTTP 429 to anything this desk sent (the limit is
    /// the IP address's, whichever request it was) the read pauses, one second, doubling with each
    /// further 429 up to ten, and starts over after thirty quiet seconds; nor while the rate guard
    /// itself is backing off; nor while the address's minute has no room for it
    /// (`ip_room_for`, the same ceiling the reads that can wait keep). Only the extra read waits:
    /// the debt is looked at every tick, and the account is still read every five seconds.
    fn copy_read_allowed(&mut self, now: u64) -> bool {
        let last = self.client.last_rate_limited_ms();
        let book = &mut self.copy_book;
        if last > book.seen_429_ms {
            book.seen_429_ms = last;
            book.read_pause_level = (book.read_pause_level + 1).min(8);
            let pause =
                (COPY_READ_PAUSE_MS << (book.read_pause_level - 1)).min(COPY_READ_PAUSE_MAX_MS);
            book.read_pause_until_ms = now + pause;
        } else if book.read_pause_level > 0 && now.saturating_sub(last) >= COPY_READ_QUIET_MS {
            book.read_pause_level = 0;
        }
        if now < self.copy_book.read_pause_until_ms || self.limiter.is_backing_off(now) {
            return false;
        }
        // 2 of weight for each hot dex and 2 for the spot wallet
        let cost = 2 * (self.hot_dexs(now).len().max(1) as u32 + 1);
        self.ip_room_for(cost)
    }

    /// A fill of this account on the stream (live): where it left the position, and what it
    /// settles of the copied orders on their way.
    pub(super) fn copy_note_fill(&mut self, fill: &Fill) {
        if self.exec_mode != ExecMode::Live
            || self.universe.get(&fill.coin).is_some_and(|m| m.is_spot())
        {
            return;
        }
        let now = now_ms();
        let signed = if fill.is_buy { fill.sz } else { -fill.sz };
        let start = self.incoming_start_position;
        let fresh = StreamFill {
            fill_ms: if fill.time_ms > 0 { fill.time_ms } else { now },
            seen_ms: now,
            start,
            after: start.map(|start| start + signed),
        };
        let book = &mut self.copy_book;
        match book.stream.get_mut(&fill.coin) {
            // an older fill than the newest one known: that one's position already holds it
            Some(known) if known.fill_ms > fresh.fill_ms => {}
            // the same millisecond (the fills of one IOC): the one that starts where the other
            // ended is the later one; when neither does, the order cannot be told
            Some(known) if known.fill_ms == fresh.fill_ms => {
                if fresh.start.is_some() && fresh.start == known.after {
                    known.after = fresh.after;
                    known.seen_ms = now;
                } else if fresh.after.is_some() && fresh.after == known.start {
                    known.start = fresh.start;
                } else {
                    known.after = None;
                    known.seen_ms = now;
                }
            }
            _ => {
                book.stream.insert(fill.coin.clone(), fresh);
            }
        }
        if let Some(cloid) = fill.cloid {
            let settled: Vec<u64> = book
                .unsettled
                .iter_mut()
                .filter(|(_, u)| u.cloid == cloid)
                .filter_map(|(id, u)| {
                    u.seen += fill.sz;
                    let all = match u.answered {
                        Some((Some(filled), _)) => u.seen >= filled,
                        _ => u.seen >= u.sz,
                    };
                    all.then_some(*id)
                })
                .collect();
            for id in settled {
                book.unsettled.remove(&id);
            }
        }
        book.checked_ms = 0;
    }

    /// The exchange's answer to a copied order: what filled is waited for on the stream, anything
    /// else is over. An answer lost on the way leaves the order in doubt for a few seconds.
    pub(super) fn copy_order_answered(&mut self, req_id: u64, result: &ExecResult, now: u64) {
        let Some(order) = self.copy_book.unsettled.get_mut(&req_id) else {
            return;
        };
        let over = match result {
            ExecResult::Filled { total_sz, .. } => {
                order.answered = Some((Some(*total_sz), now));
                order.seen >= *total_sz
            }
            ExecResult::Rejected {
                kind: RejectKind::Transport,
                ..
            } => {
                order.answered = Some((None, now));
                false
            }
            _ => true,
        };
        if over {
            if let Some(order) = self.copy_book.unsettled.remove(&req_id) {
                // refused for the rate limit - by the exchange (HTTP 429) or by the rate guard
                // here - it never reached the matching engine: a close goes back into the debt
                if let Some(message) = rate_limited(result) {
                    self.copy_refused_by_limit(order, message, now);
                }
            }
        }
        self.copy_book.checked_ms = 0;
    }

    /// A copied order that was refused for the rate limit. An order that opens is not tried again
    /// (a late open is worse than none); one that closes goes back into the debt with the
    /// deadline of its first try, is sent again through the rate guard (which holds it while it
    /// pushes back) and is capped to what the account holds when it goes, as ever.
    fn copy_refused_by_limit(&mut self, order: UnsettledCopy, message: String, now: u64) {
        let side = if order.is_buy { "BUY" } else { "SELL" };
        if !order.reduce_only {
            self.log_exec(
                "copy",
                "copy",
                &order.coin,
                format!("{}: {side} {} IOC that opens", order.why.source, px::wire(order.sz)),
                format!(
                    "refused for the rate limit ({message}) - an open is not tried again: a late open is worse than none"
                ),
                false,
                Timing::default(),
            );
            return;
        }
        let left = (order.sz - order.seen).max(Decimal::ZERO);
        if !self.owe_into(
            &order.coin,
            order.is_buy,
            left,
            &order.why,
            Some((&message, now)),
        ) {
            return;
        }
        let owed_ms = self.copy_book.owed_ms();
        self.log_exec(
            "copy",
            "copy",
            &order.coin,
            format!("{}: {side} {} reduce-only", order.why.source, px::wire(left)),
            format!(
                "refused for the rate limit ({message}) - back in the debt: sent again through the rate guard until {} s after the leader closed, never more than the account holds",
                owed_ms / 1000
            ),
            false,
            Timing::default(),
        );
        self.state_dirty = true;
    }

    /// The account's positions on `dexs` were replaced by a state asked for at `requested_ms`.
    pub(super) fn copy_note_state(
        &mut self,
        dexs: &HashSet<String>,
        state_ms: &HashMap<String, u64>,
        requested_ms: u64,
    ) {
        for dex in dexs {
            self.copy_book
                .states
                .insert(dex.clone(), (state_ms.get(dex).copied(), requested_ms));
        }
        // a fill the state already holds needs no place of its own any more
        let held: Vec<String> = self
            .copy_book
            .stream
            .iter()
            .filter(|(coin, fill)| {
                let state = self.copy_book.states.get(hip3::split_coin(coin).0).copied();
                fill.standing(state, self.position_of(coin)) == StreamStanding::Held
            })
            .map(|(coin, _)| coin.clone())
            .collect();
        for coin in held {
            self.copy_book.stream.remove(&coin);
        }
        self.copy_book.checked_ms = 0;
    }

    /// On the tick: copied orders that never settled stop counting, and the closes owed are sent
    /// as far as the position the desk now knows allows. Once the position is settled, what is
    /// still owed beyond it is dropped: the follower holds less than its leader closed. A close
    /// that could not be sent in `COPY_OWED_MS` is said loudly - the account may hold a position
    /// its leader no longer has.
    pub(super) fn copy_tick(&mut self, now: u64) {
        if self.copy_book.unsettled.is_empty() && self.copy_book.owed.is_empty() {
            return;
        }
        if now.saturating_sub(self.copy_book.checked_ms) < COPY_OWED_RETRY_MS {
            return;
        }
        self.copy_book.checked_ms = now;
        // a close the rate guard still holds is on its way: it keeps counting until it is sent
        // and answered, so that it is neither forgotten nor sent a second time
        let held: HashSet<u64> = self.deferred.iter().map(|held| held.cmd.req_id()).collect();
        self.copy_book.unsettled.retain(|id, u| {
            held.contains(id)
                || match u.answered {
                    Some((_, at)) => now.saturating_sub(at) < COPY_SETTLE_MS,
                    None => now.saturating_sub(u.sent_ms) < COPY_ANSWER_MS,
                }
        });
        if !self.copy_book.owed.is_empty()
            && now.saturating_sub(self.copy_book.read_ms) >= COPY_OWED_READ_MS
            && self.copy_read_allowed(now)
        {
            self.copy_book.read_ms = now;
            self.last_account_ms = 0;
        }
        let coins: Vec<String> = self.copy_book.owed.keys().cloned().collect();
        for coin in coins {
            let Some(owed) = self.copy_book.owed.get(&coin).cloned() else {
                continue;
            };
            // a FLATTEN ALL of this desk closes the position itself
            if self.flatten.is_some() {
                self.copy_book.owed.remove(&coin);
                continue;
            }
            // a close the exchange refused for its rate limit waits a moment
            if now < owed.not_before_ms {
                continue;
            }
            let expired = now.saturating_sub(owed.since_ms) >= self.copy_book.owed_ms();
            let (position, settled) = self.copy_view(&coin);
            let closable = self.copy_closable(&coin, owed.is_buy, position);
            let mut send = owed.sz.min(closable);
            let mut why_not: Option<String> = None;
            let mut small = false;
            // Past its deadline a close that the rate limit kept refusing is not sent once
            // more into it: the debt is dropped and said below, as one that could not be sent.
            if expired && !send.is_zero() {
                if let Some((message, tries)) = &owed.refused {
                    why_not = Some(format!(
                        "the exchange refused it for its rate limit {tries} time(s), the last time with: {message}"
                    ));
                    send = Decimal::ZERO;
                }
            }
            if !send.is_zero() {
                match self.copy_close_now(&coin, &owed, send, closable, now) {
                    Ok(true) => {}
                    // under $10 and not the whole position: as for any copied close
                    Ok(false) => {
                        small = true;
                        send = Decimal::ZERO;
                    }
                    Err(why) => {
                        // the market data is not live: tried again on the next round
                        why_not = Some(why);
                        send = Decimal::ZERO;
                    }
                }
            }
            let left = owed.sz - send;
            let held_back = why_not.is_some();
            if left.is_zero() || (settled && !held_back) {
                self.copy_book.owed.remove(&coin);
                if !left.is_zero() {
                    self.log_exec(
                        "copy",
                        "copy",
                        &coin,
                        format!(
                            "{}: {} of the close is not sent - {}",
                            owed.source,
                            px::wire(left),
                            if small {
                                "it is under $10 and not the whole position"
                            } else {
                                "this account holds no more on that side"
                            }
                        ),
                        "skipped".into(),
                        false,
                        Timing::default(),
                    );
                }
            } else if expired {
                self.copy_book.owed.remove(&coin);
                let name = self.display_name(&coin);
                let reason = why_not.unwrap_or_else(|| {
                    "the desk could not see its own position settle".to_string()
                });
                self.alert(
                    AlertLevel::Critical,
                    &coin,
                    format!(
                        "COPY: a close of {} {name} copied from the leader could not be sent in {} s ({reason}) - this account may hold a position its leader has closed: check it, FLATTEN ALL closes it",
                        px::wire(left),
                        self.copy_book.owed_ms() / 1000
                    ),
                );
            } else if let Some(entry) = self.copy_book.owed.get_mut(&coin) {
                entry.sz = left;
            }
        }
    }

    /// Sends `send` of an owed close as a reduce-only IOC. `Ok(false)`: nothing was sent because
    /// it is under $10 and not the whole of what can be closed.
    fn copy_close_now(
        &mut self,
        coin: &str,
        owed: &OwedClose,
        send: Decimal,
        closable: Decimal,
        now: u64,
    ) -> Result<bool, String> {
        let asset = self
            .universe
            .get(coin)
            .map(|m| m.asset_id)
            .ok_or_else(|| format!("unknown market {coin}"))?;
        let mid = self
            .mid_of(coin)
            .ok_or_else(|| format!("{}: no price yet", self.display_name(coin)))?;
        if to_f64(send) * mid < hl_engines::MIN_ORDER_NOTIONAL && send < closable {
            return Ok(false);
        }
        self.require_fresh(coin, now)?;
        let limit = self.ioc_limit_at(coin, owed.is_buy, owed.slippage_bps)?;
        let why = CopyWhy {
            slippage_bps: owed.slippage_bps,
            source: owed.source.clone(),
            since_ms: owed.since_ms,
            refusals: owed.refused.as_ref().map_or(0, |(_, tries)| *tries),
        };
        self.copy_place(coin, asset, owed.is_buy, limit, send, true, now, &why);
        let side = if owed.is_buy { "BUY" } else { "SELL" };
        self.log_exec(
            "copy",
            "copy",
            coin,
            format!(
                "{}: {side} {} reduce-only within {} bps - a close kept from the leader's fill and sent now",
                owed.source,
                px::wire(send),
                owed.slippage_bps
            ),
            "sent".into(),
            true,
            Timing::default(),
        );
        self.state_dirty = true;
        Ok(true)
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

    fn held(coin: &str, szi: &str) -> PositionView {
        PositionView {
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
        }
    }

    /// A LIVE offline core with the account's positions as given (coin, signed size), read from
    /// a state the exchange stamped at 1 ms.
    fn desk_holding(positions: &[(&str, &str)]) -> Core {
        let (mut core, _rx, _ui) = super::super::offline_core(8);
        core.exec_mode = ExecMode::Live;
        for (coin, szi) in positions {
            core.live_positions.push(held(coin, szi));
        }
        core.copy_book.states.insert(String::new(), (Some(1), 1));
        core
    }

    fn d(text: &str) -> Decimal {
        Decimal::from_str(text).unwrap()
    }

    /// A fill of the account on the stream at the exchange's time `time_ms`.
    fn stream_fill(coin: &str, is_buy: bool, sz: &str, time_ms: u64, cloid: Option<Cloid>) -> Fill {
        Fill {
            coin: coin.into(),
            oid: time_ms,
            cloid,
            tid: time_ms,
            px: d("24.6"),
            sz: d(sz),
            is_buy,
            fee: None,
            builder_fee: None,
            fee_base: None,
            crossed: true,
            time_ms,
        }
    }

    fn main_dex() -> HashSet<String> {
        HashSet::from([String::new()])
    }

    fn stamped(ms: u64) -> HashMap<String, u64> {
        HashMap::from([(String::new(), ms)])
    }

    /// A copied close on its way: sent, not answered, nothing of it on the stream.
    fn close_on_its_way(core: &mut Core, req_id: u64, coin: &str, sz: &str) -> Cloid {
        let cloid = make_cloid(0, 9, req_id);
        core.copy_book.unsettled.insert(
            req_id,
            UnsettledCopy {
                coin: coin.into(),
                cloid,
                is_buy: false,
                reduce_only: true,
                sz: d(sz),
                sent_ms: 1_000,
                answered: None,
                seen: Decimal::ZERO,
                why: CopyWhy {
                    slippage_bps: 30.0,
                    source: "test".into(),
                    since_ms: 1_000,
                    refusals: 0,
                },
            },
        );
        cloid
    }

    // ----- (v1.2.2) the position a copied order is cut to: the snapshot, the account's own
    // fills on the stream, the copied orders on their way (`CopyBook`) ------------------------

    /// The account's own fill moves the position at once: a close copied before the next
    /// snapshot is in is sent in full. A state taken before the fill changes nothing; one taken
    /// after it is the position from then on.
    #[test]
    fn a_fill_on_the_stream_is_the_position_until_a_state_taken_after_it_is_in() {
        let mut core = desk_holding(&[]);
        // v1.2.1: the snapshot shows nothing, so the leader's close was "nothing to reduce"
        assert_eq!(core.copy_view("SOAK2"), (Decimal::ZERO, true));
        core.incoming_start_position = Some(Decimal::ZERO);
        core.copy_note_fill(&stream_fill("SOAK2", true, "1", 1_000, None));
        assert_eq!(core.copy_view("SOAK2"), (Decimal::ONE, true));
        let plan = core.plan_copy(&order("SOAK2", false, 1.0, 0.0)).unwrap();
        assert_eq!(
            (px::wire(plan.reduce), plan.owed, plan.skipped.len()),
            ("1".into(), Decimal::ZERO, 0),
            "{:?}",
            plan.skipped
        );
        // a state from before the fill (a read that was on its way, a node that lags)
        core.copy_note_state(&main_dex(), &stamped(900), 2_000);
        assert_eq!(core.copy_view("SOAK2"), (Decimal::ONE, true));
        // the second fill of the same order, in the same millisecond: it starts where the first
        // ended, whichever of the two comes first
        core.incoming_start_position = Some(Decimal::ONE);
        core.copy_note_fill(&stream_fill("SOAK2", true, "0.5", 1_000, None));
        assert_eq!(core.copy_view("SOAK2").0, d("1.5"));
        // (on another market) the later of the two reaches the desk first
        core.incoming_start_position = Some(Decimal::ONE);
        core.copy_note_fill(&stream_fill("SOAK0", true, "0.5", 1_000, None));
        core.incoming_start_position = Some(Decimal::ZERO);
        core.copy_note_fill(&stream_fill("SOAK0", true, "1", 1_000, None));
        assert_eq!(core.copy_view("SOAK0"), (d("1.5"), true));
        // two fills of one millisecond that do not follow each other: not guessed at
        core.incoming_start_position = Some(d("7"));
        core.copy_note_fill(&stream_fill("SOAK0", true, "1", 1_000, None));
        assert_eq!(core.copy_view("SOAK0"), (Decimal::ZERO, false));
        // an older fill never moves it back
        core.incoming_start_position = Some(Decimal::ZERO);
        core.copy_note_fill(&stream_fill("SOAK2", true, "0.2", 500, None));
        assert_eq!(core.copy_view("SOAK2").0, d("1.5"));
        // a state stamped just after the fills that shows another position: a node that has not
        // caught up stamps its answer so too. The fill is believed, and the position not settled
        core.live_positions = vec![held("SOAK2", "0.4")];
        core.copy_note_state(&main_dex(), &stamped(1_500), 3_000);
        assert_eq!(core.copy_view("SOAK2"), (d("1.5"), false));
        // a state stamped COPY_STATE_GRACE_MS after the fill: the snapshot is the position again
        core.copy_note_state(&main_dex(), &stamped(1_000 + COPY_STATE_GRACE_MS), 4_000);
        assert_eq!(core.copy_view("SOAK2"), (d("0.4"), true));
        assert!(!core.copy_book.stream.contains_key("SOAK2"));
        // a state that agrees with the fill replaces it at once
        core.incoming_start_position = Some(d("0.4"));
        core.copy_note_fill(&stream_fill("SOAK2", false, "0.4", 10_000, None));
        assert_eq!(core.copy_view("SOAK2"), (Decimal::ZERO, true));
        core.live_positions.clear();
        core.copy_note_state(&main_dex(), &stamped(10_001), 11_000);
        assert_eq!(core.copy_view("SOAK2"), (Decimal::ZERO, true));
        assert!(!core.copy_book.stream.contains_key("SOAK2"));
    }

    /// A fill that does not say where it started is not guessed at: the position is the
    /// snapshot's and not settled until a state taken after the fill is in, so a close is owed
    /// meanwhile, not dropped.
    #[test]
    fn a_fill_without_its_start_leaves_the_position_unsettled_until_the_next_state() {
        let mut core = desk_holding(&[]);
        core.incoming_start_position = None;
        core.copy_note_fill(&stream_fill("SOAK2", true, "1", 1_000, None));
        assert_eq!(core.copy_view("SOAK2"), (Decimal::ZERO, false));
        let plan = core.plan_copy(&order("SOAK2", false, 1.0, 0.0)).unwrap();
        assert_eq!((plan.reduce, plan.owed), (Decimal::ZERO, Decimal::ONE));
        assert!(
            plan.skipped[0].contains("waits until this desk has seen its own position"),
            "{:?}",
            plan.skipped
        );
        core.live_positions = vec![held("SOAK2", "1")];
        core.copy_note_state(&main_dex(), &stamped(1_200), 2_000);
        assert_eq!(core.copy_view("SOAK2"), (Decimal::ONE, true));
    }

    /// While a copied close is on its way the position is not settled, and what that close is
    /// about to take off is not closed a second time: the next close sends what is left and owes
    /// the rest. The answer and the fill on the stream settle it.
    #[test]
    fn a_close_on_its_way_is_not_sent_twice_and_the_rest_is_owed() {
        let mut core = desk_holding(&[("SOAK2", "1")]);
        let cloid = close_on_its_way(&mut core, 7, "SOAK2", "0.6");
        assert_eq!(core.copy_view("SOAK2"), (Decimal::ONE, false));
        assert_eq!(core.copy_closable("SOAK2", false, Decimal::ONE), d("0.4"));
        // the other side, and another market, are not touched by it
        assert_eq!(
            core.copy_closable("SOAK2", true, -Decimal::ONE),
            Decimal::ONE
        );
        assert_eq!(core.copy_view("SOAK0"), (Decimal::ZERO, true));
        let plan = core.plan_copy(&order("SOAK2", false, 1.0, 0.0)).unwrap();
        assert_eq!((plan.reduce, plan.owed), (d("0.4"), d("0.6")));
        // the answer: 0.5 of the 0.6 filled; the stream has not shown it yet
        let answer = ExecResult::Filled {
            oid: 1,
            total_sz: d("0.5"),
            avg_px: d("24.6"),
        };
        core.copy_order_answered(7, &answer, 1_100);
        assert_eq!(core.copy_closable("SOAK2", false, Decimal::ONE), d("0.5"));
        assert!(!core.copy_view("SOAK2").1);
        // the fill arrives: the position is the one after it, and settled
        core.incoming_start_position = Some(Decimal::ONE);
        core.copy_note_fill(&stream_fill("SOAK2", false, "0.5", 1_050, Some(cloid)));
        assert!(core.copy_book.unsettled.is_empty());
        assert_eq!(core.copy_view("SOAK2"), (d("0.5"), true));
        // an order the exchange refused is over with its answer
        close_on_its_way(&mut core, 8, "SOAK2", "0.5");
        let refused = ExecResult::Rejected {
            kind: RejectKind::NoLiquidity,
            message: "Order could not immediately match".into(),
        };
        core.copy_order_answered(8, &refused, 1_200);
        assert!(core.copy_view("SOAK2").1);
        // one whose answer never came stops counting after COPY_ANSWER_MS, one that filled and
        // never showed on the stream after COPY_SETTLE_MS
        close_on_its_way(&mut core, 9, "SOAK2", "0.5");
        core.copy_tick(1_000 + COPY_ANSWER_MS - 1);
        assert_eq!(core.copy_book.unsettled.len(), 1);
        core.copy_tick(1_000 + COPY_ANSWER_MS + COPY_OWED_RETRY_MS);
        assert!(core.copy_book.unsettled.is_empty());
        close_on_its_way(&mut core, 10, "SOAK2", "0.5");
        core.copy_order_answered(10, &answer, 100_000);
        core.copy_tick(100_000 + COPY_SETTLE_MS - 1);
        assert_eq!(core.copy_book.unsettled.len(), 1);
        core.copy_tick(100_000 + COPY_SETTLE_MS + COPY_OWED_RETRY_MS);
        assert!(core.copy_book.unsettled.is_empty());
    }

    /// The v1.2.1 failure of the last small close: the snapshot still shows the position from
    /// before the previous close (0.5), the leader closes the rest, and the follower's 0.2 - under
    /// $10, but all it holds - was refused as "not the whole position". The stream knows better.
    #[test]
    fn the_last_small_close_is_the_whole_position_once_the_stream_has_shown_the_one_before() {
        let mut core = desk_holding(&[("SOAK2", "0.5")]);
        let stale = core.plan_copy(&order("SOAK2", false, 0.2, 0.0)).unwrap();
        assert_eq!(stale.reduce, Decimal::ZERO, "0.2 of 0.5 at 24.60 is $4.92");
        core.incoming_start_position = Some(d("0.5"));
        core.copy_note_fill(&stream_fill("SOAK2", false, "0.3", 1_000, None));
        let plan = core.plan_copy(&order("SOAK2", false, 0.2, 0.0)).unwrap();
        assert_eq!(
            (plan.reduce, plan.owed, plan.skipped.len()),
            (d("0.2"), Decimal::ZERO, 0),
            "{:?}",
            plan.skipped
        );
    }

    /// What is owed: added up on one side, taken off by what is owed the other way, dropped
    /// without a word once the position is settled and holds nothing to close, and said loudly
    /// when the desk never saw its position settle.
    #[test]
    fn an_owed_close_is_netted_dropped_when_settled_and_said_when_it_never_is() {
        let mut core = desk_holding(&[]);
        core.copy_owe("SOAK2", false, Decimal::ONE, 30.0, "test", 1_000);
        core.copy_owe("SOAK2", false, d("0.5"), 30.0, "test", 1_000);
        core.copy_owe("SOAK2", true, d("0.4"), 30.0, "test", 1_000);
        let owed = core.copy_book.owed["SOAK2"].clone();
        assert_eq!((owed.is_buy, owed.sz), (false, d("1.1")));
        core.copy_owe("SOAK2", true, d("1.5"), 30.0, "test", 1_000);
        let owed = core.copy_book.owed["SOAK2"].clone();
        assert_eq!(
            (owed.is_buy, owed.sz),
            (true, d("0.4")),
            "the other way now"
        );
        // settled, and no short to buy back: dropped on the tick, no alarm
        core.copy_tick(2_000);
        assert!(core.copy_book.owed.is_empty());
        assert!(core.alerts.is_empty(), "{:?}", core.alerts);
        // a FLATTEN ALL of the desk closes the position itself: nothing stays owed (covered by
        // the mock tests); a paper desk's positions are exact: nothing is ever owed
        core.exec_mode = ExecMode::Paper;
        core.copy_owe("SOAK2", false, Decimal::ONE, 30.0, "test", 1_000);
        assert!(core.copy_book.owed.is_empty());
        core.exec_mode = ExecMode::Live;
        // the account was never read: the position cannot settle, the close stays owed...
        core.copy_book.states.clear();
        assert_eq!(core.copy_view("SOAK2"), (Decimal::ZERO, false));
        core.copy_owe("SOAK2", false, Decimal::ONE, 30.0, "test", 10_000);
        core.copy_tick(10_000 + COPY_OWED_MS - 1);
        assert_eq!(core.copy_book.owed.len(), 1);
        assert!(core.alerts.is_empty());
        // ...and after COPY_OWED_MS the desk says so
        core.copy_tick(10_000 + COPY_OWED_MS + COPY_OWED_RETRY_MS);
        assert!(core.copy_book.owed.is_empty());
        let said: Vec<&str> = core.alerts.iter().map(|a| a.message.as_str()).collect();
        assert!(
            said.iter().any(|m| m.starts_with("COPY: a close of 1 ")
                && m.contains("may hold a position its leader has closed")),
            "{said:?}"
        );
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

    // ----- (v1.2.3) a copied close refused for the rate limit, and the reads a debt asks for ---

    /// [`desk_holding`] with a live book on SOAK2, so that a close can be priced and sent.
    fn desk_with_book(positions: &[(&str, &str)]) -> Core {
        let mut core = desk_holding(positions);
        core.on_ws(WsEvent::Book(super::super::synthetic_book(
            "SOAK2", 24.6, 3,
        )));
        core
    }

    fn limited(message: &str) -> ExecResult {
        ExecResult::Rejected {
            kind: RejectKind::RateLimited,
            message: message.into(),
        }
    }

    /// A close the exchange refused with HTTP 429 never reached the matching engine: it goes back
    /// into the debt with the time it was first wanted, waits a moment, and is sent again - never
    /// more than the account holds. The line of the execution log says so.
    #[test]
    fn a_close_refused_for_the_rate_limit_goes_back_into_the_debt() {
        let mut core = desk_with_book(&[("SOAK2", "1")]);
        close_on_its_way(&mut core, 7, "SOAK2", "0.6");
        core.copy_order_answered(7, &limited("HTTP 429: rate limited"), 2_000);
        assert!(
            core.copy_book.unsettled.is_empty(),
            "the answer ends the order"
        );
        let owed = core.copy_book.owed["SOAK2"].clone();
        assert_eq!(
            (owed.is_buy, owed.sz, owed.since_ms, owed.not_before_ms),
            (false, d("0.6"), 1_000, 2_000 + COPY_REFUSED_RETRY_MS),
            "owed as it was wanted at 1 s, not before the pause"
        );
        assert_eq!(owed.slippage_bps, 30.0);
        assert_eq!(owed.refused.as_ref().map(|(_, tries)| *tries), Some(1));
        let said: Vec<String> = core.exec_log.iter().map(|e| e.result.clone()).collect();
        assert!(
            said.iter().any(|r| r.contains(
                "refused for the rate limit (HTTP 429: rate limited) - back in the debt"
            )),
            "{said:?}"
        );
        // not before the pause
        core.copy_tick(2_000 + COPY_OWED_RETRY_MS);
        assert_eq!(core.copy_book.owed["SOAK2"].sz, d("0.6"));
        assert!(core.copy_book.unsettled.is_empty());
        // then it goes: the debt is sent (an order on its way again), at most what the account holds
        core.copy_tick(2_000 + COPY_REFUSED_RETRY_MS);
        assert!(core.copy_book.owed.is_empty(), "{:?}", core.copy_book.owed);
        let again: Vec<_> = core.copy_book.unsettled.values().collect();
        assert_eq!(again.len(), 1);
        assert_eq!(
            (again[0].sz, again[0].reduce_only, again[0].why.since_ms),
            (d("0.6"), true, 1_000)
        );
        // refused again: back in the debt, the older time kept, the tries counted
        let id = *core.copy_book.unsettled.keys().next().unwrap();
        core.copy_order_answered(id, &limited("HTTP 429: rate limited"), 4_000);
        let owed = core.copy_book.owed["SOAK2"].clone();
        assert_eq!((owed.sz, owed.since_ms), (d("0.6"), 1_000));
        assert_eq!(owed.refused.as_ref().map(|(_, tries)| *tries), Some(2));
        // the rate guard's own refusal and a whole batch's one error count the same
        let id = core.copy_book.owed.len() as u64 + 20;
        core.copy_book.owed.clear();
        close_on_its_way(&mut core, id, "SOAK2", "0.3");
        core.copy_order_answered(
            id,
            &limited("KERF rate guard: backoff - retry in 900 ms"),
            5_000,
        );
        assert_eq!(core.copy_book.owed["SOAK2"].sz, d("0.3"));
        core.copy_book.owed.clear();
        close_on_its_way(&mut core, id + 1, "SOAK2", "0.2");
        let batch = ExecResult::Batch(vec![
            limited("HTTP 429: rate limited"),
            limited("HTTP 429: rate limited"),
        ]);
        core.copy_order_answered(id + 1, &batch, 6_000);
        assert_eq!(core.copy_book.owed["SOAK2"].sz, d("0.2"));
        // an answer that is not about the limit puts nothing back
        core.copy_book.owed.clear();
        close_on_its_way(&mut core, id + 2, "SOAK2", "0.2");
        let refused = ExecResult::Rejected {
            kind: RejectKind::NoLiquidity,
            message: "Order could not immediately match".into(),
        };
        core.copy_order_answered(id + 2, &refused, 7_000);
        assert!(core.copy_book.owed.is_empty());
    }

    /// An order that opens is not tried again after a 429: a late open is worse than none. The
    /// line says so.
    #[test]
    fn an_open_refused_for_the_rate_limit_is_not_tried_again() {
        let mut core = desk_holding(&[]);
        close_on_its_way(&mut core, 7, "SOAK2", "1");
        core.copy_book.unsettled.get_mut(&7).unwrap().reduce_only = false;
        core.copy_order_answered(7, &limited("HTTP 429: rate limited"), 2_000);
        assert!(core.copy_book.owed.is_empty());
        assert!(core.copy_book.unsettled.is_empty());
        let said: Vec<String> = core.exec_log.iter().map(|e| e.result.clone()).collect();
        assert!(
            said.iter()
                .any(|r| r.contains("an open is not tried again: a late open is worse than none")),
            "{said:?}"
        );
    }

    /// Past its deadline a close that the rate limit kept refusing is not sent once more into it:
    /// it is dropped and said, as a close that could not be sent. A position that is gone ends the
    /// debt quietly, deadline or not.
    #[test]
    fn a_close_refused_until_its_deadline_is_dropped_and_said() {
        let mut core = desk_with_book(&[("SOAK2", "1")]);
        close_on_its_way(&mut core, 7, "SOAK2", "1");
        core.copy_order_answered(7, &limited("HTTP 429: rate limited"), 2_000);
        // up to the deadline it is still tried
        core.copy_tick(1_000 + COPY_OWED_MS - 1);
        assert_eq!(
            core.copy_book.unsettled.len(),
            1,
            "sent again before the deadline"
        );
        let id = *core.copy_book.unsettled.keys().next().unwrap();
        core.copy_order_answered(
            id,
            &limited("HTTP 429: rate limited"),
            1_000 + COPY_OWED_MS - 1,
        );
        assert!(core.alerts.is_empty());
        // at the deadline: nothing is sent, the debt is dropped, the desk says so
        core.copy_tick(1_000 + COPY_OWED_MS + 2 * COPY_REFUSED_RETRY_MS);
        assert!(core.copy_book.owed.is_empty());
        assert!(
            core.copy_book.unsettled.is_empty(),
            "nothing was sent past the deadline"
        );
        let said: Vec<&str> = core.alerts.iter().map(|a| a.message.as_str()).collect();
        assert!(
            said.iter().any(|m| m.starts_with("COPY: a close of 1 ")
                && m.contains("could not be sent in 60 s")
                && m.contains("refused it for its rate limit 2 time(s)")
                && m.contains("may hold a position its leader has closed")),
            "{said:?}"
        );
        // the position gone before the deadline: no alarm
        let mut core = desk_holding(&[]);
        close_on_its_way(&mut core, 7, "SOAK2", "1");
        core.copy_order_answered(7, &limited("HTTP 429: rate limited"), 2_000);
        core.copy_tick(1_000 + COPY_OWED_MS + 2 * COPY_REFUSED_RETRY_MS);
        assert!(core.copy_book.owed.is_empty());
        assert!(core.alerts.is_empty(), "{:?}", core.alerts);
    }

    /// A close the rate guard holds is still on its way: it is not forgotten after
    /// `COPY_ANSWER_MS` while it waits, so that its answer - a 429 again - finds it.
    #[test]
    fn a_close_the_rate_guard_holds_keeps_counting_while_it_waits() {
        let mut core = desk_holding(&[("SOAK2", "1")]);
        close_on_its_way(&mut core, 9, "SOAK2", "1");
        let held = ExecCmd::Place {
            req_id: 9,
            coin: "SOAK2".into(),
            asset: 0,
            is_buy: false,
            px: d("24"),
            sz: Decimal::ONE,
            tif: Tif::Ioc,
            reduce_only: true,
            cloid: make_cloid(0, 9, 9),
        };
        core.deferred.push_back(Deferred {
            due_ms: u64::MAX,
            owner: Owner::Manual,
            cmd: held,
        });
        core.copy_tick(1_000 + COPY_ANSWER_MS + COPY_OWED_RETRY_MS);
        assert_eq!(
            core.copy_book.unsettled.len(),
            1,
            "held, so still on its way"
        );
        core.deferred.clear();
        core.copy_tick(1_000 + COPY_ANSWER_MS + 2 * COPY_OWED_RETRY_MS);
        assert!(
            core.copy_book.unsettled.is_empty(),
            "once it is gone it stops counting"
        );
    }

    /// The read is asked for when a tick leaves `last_account_ms` at 0 (`on_tick` makes it): the
    /// times at which `copy_tick` asked for one between `from` and `to`, `on_read` told of each.
    fn reads(
        core: &mut Core,
        from: u64,
        to: u64,
        mut on_read: impl FnMut(&mut Core, u64),
    ) -> Vec<u64> {
        let mut at = Vec::new();
        let mut now = from;
        while now <= to {
            core.last_account_ms = 123;
            core.copy_tick(now);
            if core.last_account_ms == 0 {
                at.push(now);
                on_read(core, now);
            }
            now += COPY_OWED_RETRY_MS;
        }
        at
    }

    /// A debt that stays: the account was never read, so the position cannot settle. The core has
    /// a client of its own (a host nobody else counts weight on, nothing listens there).
    fn owing() -> Core {
        static PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(20_000);
        let port = PORT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let mut core = desk_holding(&[]);
        core.client = Arc::new(
            hl_core::client::HlClient::with_test_endpoint(
                Network::Mainnet,
                &format!("http://127.0.0.1:{port}"),
            )
            .unwrap(),
        );
        core.copy_book.states.clear();
        core.copy_book.owed.insert(
            "SOAK2".into(),
            OwedClose {
                is_buy: false,
                sz: Decimal::ONE,
                since_ms: 10_000,
                slippage_bps: 30.0,
                source: "test".into(),
                refused: None,
                not_before_ms: 0,
            },
        );
        core.copy_book.owed_ms_for_tests = Some(1_000_000);
        core
    }

    /// The extra read of the account that a debt asks for every second: one a second while the
    /// exchange is quiet; while the rate guard pushes back it waits as long as the guard says
    /// (1 s, then 2, 4, 8 - the guard doubles with each 429), and the debt is looked at all the
    /// same; and not at all while the address's minute has no room for it. Before v1.2.3 it was
    /// one a second whatever the exchange said.
    #[test]
    fn the_extra_account_read_of_a_debt_pauses_while_the_guard_pushes_back() {
        let quiet = reads(&mut owing(), 10_000, 30_000, |_, _| {});
        assert_eq!(quiet.len(), 21, "one a second: {quiet:?}");
        // every read is answered with a 429 the guard is told of
        let mut pushed = owing();
        let at = reads(&mut pushed, 10_000, 30_000, |core, now| {
            core.limiter.on_rate_limited(now);
        });
        // t=10 s, the 429 stops it for 1 s, the next 429 for 2 s, then 4 s, then 8 s
        let gaps: Vec<u64> = at.windows(2).map(|w| w[1] - w[0]).collect();
        assert_eq!(at.len(), 5, "{at:?}");
        assert!(
            gaps.windows(2)
                .all(|g| g[1] >= g[0] * 2 - COPY_OWED_RETRY_MS),
            "{gaps:?}"
        );
        assert!(
            gaps.iter()
                .zip([1_000u64, 2_000, 4_000, 8_000])
                .all(|(g, least)| *g >= least),
            "{gaps:?}"
        );
        // the debt itself is still there and still looked at on every tick
        assert_eq!(pushed.copy_book.owed.len(), 1);
        // the address's minute with no room: no extra read at all, however long it waits
        let mut crowded = owing();
        hl_core::client::ip_weight::note(&crowded.client.host(), 800, now_ms());
        assert!(!crowded.ip_room_for(4));
        let none = reads(&mut crowded, 10_000, 30_000, |_, _| {});
        assert!(none.is_empty(), "{none:?}");
        assert_eq!(
            crowded.copy_book.owed.len(),
            1,
            "it waits, the debt is not skipped"
        );
    }

    /// The exchange answers the account reads themselves with HTTP 429 (the limit is the IP
    /// address's, whichever request gets it): the read that a debt asks for waits, after its second
    /// of cadence, one second more, then two, then four after each 429, and starts at one second
    /// again after thirty quiet ones.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_extra_account_read_of_a_debt_pauses_after_an_http_429_of_a_read() {
        let user = hl_core::signing::Wallet::random().address();
        let agent = hl_core::signing::Wallet::random();
        let mock =
            crate::mock_exchange::MockExchange::start(&user.to_hex(), &agent.address().to_hex())
                .await;
        mock.fail_info("exchangeStatus", None, 429, 3);
        let mut core = owing();
        core.client = Arc::new(
            hl_core::client::HlClient::with_test_endpoint(Network::Mainnet, &mock.api_url).unwrap(),
        );
        let client = core.client.clone();
        // each read the desk asks for gets a 429 from the exchange, as a ping stands for here
        let mut at = Vec::new();
        let mut now = 10_000u64;
        while now <= 30_000 && at.len() < 4 {
            core.last_account_ms = 123;
            core.copy_tick(now);
            if core.last_account_ms == 0 {
                at.push(now);
                let _ = client.ping().await;
            }
            now += COPY_OWED_RETRY_MS;
        }
        let gaps: Vec<u64> = at.windows(2).map(|w| w[1] - w[0]).collect();
        // 3 refused reads, then the exchange answers: each 429 is seen when the next read is due
        // (a second after the last) and pauses it 1 s, 2 s, 4 s more
        assert_eq!(at.len(), 4, "{at:?}");
        assert!(
            gaps.iter()
                .zip([2_000u64, 3_000, 5_000])
                .all(|(g, least)| *g >= least && *g <= least + 2 * COPY_OWED_RETRY_MS),
            "{gaps:?}"
        );
        assert_eq!(client.ip_429_counts().0, 3);
        assert_eq!(core.copy_book.owed.len(), 1, "the debt is not skipped");
    }
}
