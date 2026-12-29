// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A desk among several (one per account, all in one process) and its part in copy trading.
//!
//! * [`Core::desk_summary`]: what the list of running desks shows for this one (account, mode,
//!   engines at work, equity, positions).
//! * Leading: while a copier follows this desk ([`ApiRequest::CopyLead`]), every fill of the
//!   account goes out as a [`CopyFill`] with the position it started from: Hyperliquid's own
//!   `startPosition` in live mode, the desk's ledger of its paper fills otherwise. The copier
//!   mirrors fills, never positions read later, so a follower is never sent the same move twice.
//! * Following: [`Core::copy_order`] places a copier's order on this desk's account. The part
//!   that closes the leader's position only reduces the follower's (reduce-only: the same part of
//!   what the copy opened there, see `core_copy_held.rs`, never more than the account holds); the part that opens is clipped to the follower's own limits (largest order,
//!   largest position) and refused under the exchange's $10 minimum. Both are IOC orders within a
//!   slippage cap of the touch, through the same guards as any order of the desk. The same plan
//!   can be asked for without sending anything ([`Core::copy_preview`]): the page's preview shows
//!   what each follower would do and why something is cut.
//! * The group of desks that copy (see `crate::desks_group`): what this account made or lost since
//!   the UTC day began ([`DayLedger`], read as `ApiRequest::DayPnl`), the reason a breached group
//!   limit or FLATTEN ALL ACCOUNTS writes into this desk's log ([`Core::group_note`]), and the rule
//!   that a desk that is flattening takes no copied order.

use super::*;
use std::collections::BTreeSet;

#[path = "core_copy_held.rs"]
mod held;
pub(super) use held::AwayFill;
pub use held::FollowOrder;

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
/// The days with fills whose results are kept after they ended: who counts over midnight (a
/// follower's loss limit) may have read nothing between the last fill of a day and its end.
const CLOSED_DAYS: usize = 31;

/// What this account has realized (after fees) since the UTC day began, from the fills the desk
/// has seen: its own session's, counted as they come, and the journal's rows from before the
/// session started, read once off the trading thread. The unrealized part is read from the
/// positions when the figure is asked for. A day that ended keeps its result.
#[derive(Debug, Default)]
pub struct DayLedger {
    /// days since the epoch the figures belong to
    day: u64,
    /// today's result and the ended days', each fill in the day it was made
    days: BTreeMap<u64, DayResult>,
    /// the position each recent fill started from, by trade id (the preview's example)
    starts: VecDeque<(u64, f64)>,
    backfill: Backfill,
}

#[derive(Debug, Default)]
struct DayResult {
    realized_usd: f64,
    fills: u32,
    /// the fills counted, by (trade id, exchange time): a fill that reaches the desk twice (the
    /// exchange replays the account's recent fills when the desk connects, and the journal has
    /// them too) is counted once
    counted: HashSet<(u64, u64)>,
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
    /// A fill (trade `tid`) at `t_ms` that realized `net_usd` (fees taken off). A fill of an
    /// earlier day is that day's, not today's, and a fill is counted once: `false` when it was.
    pub fn add(&mut self, tid: u64, t_ms: u64, net_usd: f64) -> bool {
        let day = t_ms / DAY_MS;
        self.day = self.day.max(day);
        if !net_usd.is_finite() {
            return false;
        }
        let of_day = self.days.entry(day).or_default();
        let new = of_day.counted.insert((tid, t_ms));
        if new {
            of_day.realized_usd += net_usd;
            of_day.fills += 1;
        }
        while self.days.len() > CLOSED_DAYS + 1 {
            self.days.pop_first();
        }
        new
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
        self.day = self.day.max(now / DAY_MS);
        self.days
            .get(&self.day)
            .map_or((0.0, 0), |of_day| (of_day.realized_usd, of_day.fills))
    }

    /// The start, in ms, of the day [`DayLedger::view`] counted.
    fn counted_from(&self) -> u64 {
        self.day * DAY_MS
    }

    /// The days that ended and had fills: when each began and what it realized.
    fn closed(&self) -> Vec<(u64, f64)> {
        self.days
            .range(..self.day)
            .map(|(day, of_day)| (day * DAY_MS, of_day.realized_usd))
            .collect()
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

/// The rows of a journal that count towards the days' figures: of the UTC day that `now` is in and
/// of the [`CLOSED_DAYS`] before it, and from before `session_ms` (what the session saw is counted as it comes; the
/// exchange's replay of recent fills when the desk connects is the same fills, counted once).
pub fn journal_rows(
    fills: impl IntoIterator<Item = (u64, u64, Option<f64>, Option<f64>)>,
    now: u64,
    session_ms: u64,
) -> Vec<(u64, u64, f64)> {
    let start = DayLedger::day_start(now).saturating_sub(CLOSED_DAYS as u64 * DAY_MS);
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
    /// the closing size that is under $10 and waits for the next close of the leader
    small: Decimal,
    /// the closing size before any cut
    wanted: Decimal,
}

/// A copied order with no answer after this long is in doubt, as one whose answer was lost (the
/// REST call gives up sooner).
const COPY_ANSWER_MS: u64 = 15_000;
/// After the answer, the fills of a copied order are waited for on the stream this long. It keeps
/// its room for as long as nothing shows it - a fill on the stream, or a state of the account
/// asked for after the answer - and past this wait nothing more opens on its market until then.
const COPY_SETTLE_MS: u64 = 3_000;
/// A close that could not be sent is tried again this often...
const COPY_OWED_RETRY_MS: u64 = 200;
/// ...and for this long, after which the desk says that it could not be sent. A copied close stays
/// owed all the same, until this account no longer holds what its leader closed: it is sent again
/// every `COPY_LATE_RETRY_MS`, and said again every `COPY_SAID_MS`.
pub(super) const COPY_OWED_MS: u64 = 60_000;
const COPY_LATE_RETRY_MS: u64 = 30_000;
const COPY_SAID_MS: u64 = 600_000;
/// A state stamped after a fill that shows another position than the fill left is not believed
/// for this long after the fill: the read may have been answered by a node that has not caught
/// up with the fill (the stamp is then the time of the answer, not of what it holds). A state
/// that agrees with the fill, or a later one, replaces the stream's position at once.
const COPY_STATE_GRACE_MS: u64 = 2_000;
/// ...unless it shows the position as it was before the fills: that is what a node that is behind shows, however long.
/// It is not believed for this long.
const COPY_BEHIND_MS: u64 = 60_000;
/// How many of those positions are remembered for a market.
const MAX_PASSED: usize = 64;
/// While a close is owed, or a copied order has not settled, the account is read this often (every
/// 5 s otherwise): the snapshot is what tells a desk that saw none of its own fills where it
/// stands. The extra read is held back while the exchange is pushing back (HTTP 429 to anything this desk sent, the rate guard's
/// backoff) and while the IP address's minute is heavy: it waits, the debt does not.
const COPY_OWED_READ_MS: u64 = 1_000;
/// A close the exchange refused with HTTP 429 (or the rate guard refused locally) is sent again
/// no sooner than this; the rate guard spaces the tries further while it pushes back.
const COPY_REFUSED_RETRY_MS: u64 = 1_000;
/// A close the market did not take in full is sent again after this, by the try.
const COPY_SHORT_RETRY_MS: [u64; 4] = [500, 2_000, 5_000, 10_000];
/// After a 429 the extra account read pauses this long, doubling with each further 429 up to
/// `COPY_READ_PAUSE_MAX_MS`; thirty quiet seconds start it over.
const COPY_READ_PAUSE_MS: u64 = 1_000;
const COPY_READ_PAUSE_MAX_MS: u64 = 10_000;
const COPY_READ_QUIET_MS: u64 = 30_000;
/// How [`Core::copy_switch_blocker`] begins.
pub const COPIED_CLOSE_OWED: &str = "a close copied from the leader, still to be made";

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
/// * the closing size it could not send while the position was not settled: owed, each leader's
///   apart, and sent as soon as it is (never more than the desk then holds of that leader's copy,
///   reduce-only as ever).
#[derive(Debug, Default)]
pub(super) struct CopyBook {
    /// market -> this account's newest fill on the stream
    stream: HashMap<String, StreamFill>,
    /// dex -> the state the desk's positions on it come from: the exchange's time of it (when
    /// stamped) and when the desk asked for it
    states: HashMap<String, (Option<u64>, u64)>,
    /// request id -> a copied order whose outcome the position does not show yet
    unsettled: HashMap<u64, UnsettledCopy>,
    /// the closes still to send
    owed: BTreeMap<Debt, OwedClose>,
    /// market -> what the day's figure knows of the position there
    day_open: HashMap<String, DayOpen>,
    /// what copying holds open on each market, beside the person's own
    held: held::HeldBook,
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
    /// Whether a close or a copied order waits for what the account shows.
    pub(super) fn awaits_a_look(&self) -> bool {
        !self.owed.is_empty() || !self.unsettled.is_empty()
    }

    fn owed_to(&self, coin: &str, leader: &str, is_buy: bool) -> Option<&OwedClose> {
        let debt = (coin.to_string(), Some(leader.to_string()), is_buy);
        self.owed.get(&debt)
    }

    /// The copied orders on `coin` that `position`, of the newest state, shows, in the order they
    /// were sent: the last one with all it filled in the position, and those before it. None while
    /// one of them has no answer: what it filled, if anything, may look like the fills of another.
    fn shown_by(&self, coin: &str, position: Decimal) -> Vec<u64> {
        // the state of a node that is behind may look as if more than the orders was traded
        let state = self.states.get(hip3::split_coin(coin).0).copied();
        let behind = self.stream.get(coin).is_some_and(|fill| {
            let standing = fill.standing(state, position, COPY_BEHIND_MS);
            fill.has_left(position) && standing == StreamStanding::Disputed
        });
        let sent = self.unsettled.iter().filter(|(_, u)| u.coin == coin);
        let sent: BTreeMap<u64, &UnsettledCopy> = sent.map(|(id, u)| (*id, u)).collect();
        if sent.values().any(|u| u.filled().is_none()) {
            return Vec::new();
        }
        let mut after = sent.values().next().map_or(Decimal::ZERO, |u| u.known);
        let mut last = None;
        for (id, u) in &sent {
            after += u.coming();
            let beyond = position - after;
            if beyond.is_zero() || (!behind && beyond.is_sign_positive() == u.is_buy) {
                last = Some(*id);
            }
        }
        sent.into_keys()
            .take_while(|id| Some(*id) <= last)
            .collect()
    }

    /// What the copies hold is counted as of `position`.
    fn counted_to(&mut self, coin: &str, position: Decimal) {
        let on_way = self.unsettled.values_mut().filter(|u| u.coin == coin);
        on_way.for_each(|u| u.known = position);
    }

    /// The newest state shows a copied order that took the position on `coin` from `before` to
    /// `after`, and the stream has not told of it.
    fn note_filled(&mut self, coin: &str, before: Decimal, after: Decimal) {
        let Some(state) = self.states.get(hip3::split_coin(coin).0).copied() else {
            return;
        };
        let fills = self.stream.entry(coin.to_string());
        let fills = fills.or_insert_with(|| StreamFill::from_state(before));
        if fills.standing(Some(state), after, COPY_BEHIND_MS) != StreamStanding::Newer {
            let (stamp, requested) = state;
            fills.note_shown(stamp.unwrap_or(requested), after);
        }
    }

    /// `sz` of a debt is on its way, or made.
    fn pay(&mut self, debt: &Debt, sz: Decimal) {
        if let Some(owed) = self.owed.get_mut(debt) {
            owed.sz -= sz;
            if owed.sz <= Decimal::ZERO {
                self.owed.remove(debt);
            }
        }
    }

    /// The first debt on a market.
    #[cfg(test)]
    fn debt(&self, coin: &str) -> Option<&OwedClose> {
        let mut owed = self.owed.iter();
        owed.find(|((on, ..), _)| on == coin).map(|(_, owed)| owed)
    }

    #[cfg(test)]
    fn debt_mut(&mut self, coin: &str) -> Option<&mut OwedClose> {
        let mut owed = self.owed.iter_mut();
        owed.find(|((on, ..), _)| on == coin).map(|(_, owed)| owed)
    }

    fn is_late(&self, since_ms: u64, now: u64) -> bool {
        now.saturating_sub(since_ms) >= self.owed_ms()
    }

    /// How long a close may stay owed before the person is told.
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
    /// when the newest part of it was wanted: the pace of the tries counts from it
    wanted_ms: u64,
    refusals: u32,
    /// the leader it copies (`None`: a strategy's order, which goes the same way)
    leader: Option<String>,
    /// how many times the market did not take all of this close
    shorts: u32,
    /// when the person was last told that this close is late (0: not yet)
    said_ms: u64,
}

impl CopyWhy {
    /// A close wanted now, copied from `leader`.
    fn new(leader: Option<String>, now: u64) -> Self {
        CopyWhy {
            slippage_bps: 0.0,
            source: String::new(),
            since_ms: now,
            wanted_ms: now,
            refusals: 0,
            leader,
            shorts: 0,
            said_ms: 0,
        }
    }
}

/// A fill on the stream: the exchange's time of it, the signed position before it (`None`: it did
/// not say), and its signed size.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Passed {
    ms: u64,
    start: Option<Decimal>,
    size: Decimal,
}

impl Passed {
    fn after(&self) -> Option<Decimal> {
        self.start.map(|start| start + self.size)
    }
}

/// The newest fills on a market: those of one millisecond, and the ones before them.
#[derive(Debug, Clone)]
struct StreamFill {
    /// the exchange's time of the newest fill
    fill_ms: u64,
    /// when it reached the desk
    seen_ms: u64,
    /// the signed position it left (`None`: a fill of that millisecond did not say, or their order
    /// cannot be told)
    after: Option<Decimal>,
    /// the average entry of `after`, where the fills and the state before them tell it
    entry: Option<f64>,
    /// the position the fills before that millisecond left, when known
    from: Option<Decimal>,
    /// the positions that states taken after it have shown, and when, the newest last: a fill the
    /// stream has not told of
    shown: Vec<(u64, Decimal)>,
    /// the newest fills, as they were made
    passed: Vec<Passed>,
    /// a state has held the fills up to this millisecond (the exchange's time)
    held_ms: u64,
}

/// How the newest fill of the stream stands to the state the desk's positions come from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamStanding {
    /// no state taken after the fill is in: the fill says where the position is
    Newer,
    /// a state taken after the fill shows another position, too soon after it to be believed
    /// ([`StreamFill::standing`])
    Disputed,
    /// the state holds the fill: the snapshot is the position
    Held,
}

impl StreamFill {
    /// No fill yet, those of the millisecond `fill_ms` to come.
    fn at(fill_ms: u64) -> Self {
        StreamFill {
            fill_ms,
            seen_ms: 0,
            after: None,
            entry: None,
            from: None,
            shown: Vec::new(),
            passed: Vec::new(),
            held_ms: 0,
        }
    }

    /// No fill told of, the position is known from the states alone.
    fn from_state(before: Decimal) -> Self {
        StreamFill {
            after: Some(before),
            ..StreamFill::at(0)
        }
    }

    /// One more fill of the newest millisecond. They come in any order, and stand in the one they
    /// were made in.
    fn add(&mut self, fill: Passed, now: u64) {
        self.seen_ms = now;
        // a state that held the others of its millisecond did not hold this one
        self.held_ms = self.held_ms.min(fill.ms.saturating_sub(1));
        // (it may be told long after a state has shown what came after it)
        let before = |(at, shown): &(u64, Decimal)| *at <= fill.ms || Some(*shown) == fill.start;
        let older = self.shown.iter().rposition(before);
        self.shown.drain(..older.map_or(0, |last| last + 1));
        self.passed.push(fill);
        let newest = |fill: &Passed| fill.ms == self.fill_ms;
        let first = self.passed.iter().position(newest).unwrap_or(0);
        let together = self.passed.split_off(first);
        let in_order = in_order(&together, self.from);
        self.after = in_order.as_ref().and_then(|fills| fills.last()?.after());
        self.passed.extend(in_order.unwrap_or(together));
    }

    /// The newest position the fills and the states have told of.
    fn newest(&self) -> Option<Decimal> {
        self.shown.last().map(|(_, shown)| *shown).or(self.after)
    }

    /// When that was: the exchange's time of the newest fill, or of the later state that has shown it.
    fn newest_ms(&self) -> u64 {
        let shown = self.shown.last().map_or(0, |(at, _)| *at);
        self.fill_ms.max(shown)
    }

    /// Whether the account held `position` before its newest one.
    fn has_left(&self, position: Decimal) -> bool {
        let known = self
            .passed
            .iter()
            .map(|fill| fill.start)
            .chain([self.after]);
        let shown = self.shown.iter().map(|(_, shown)| Some(*shown));
        self.newest() != Some(position) && known.chain(shown).any(|was| was == Some(position))
    }

    /// A state taken at `at` holds the fills and shows `position`.
    fn note_shown(&mut self, at: u64, position: Decimal) {
        if self.newest() == Some(position) {
            if let Some(newest) = self.shown.last_mut() {
                newest.0 = at;
            }
            return;
        }
        self.shown
            .retain(|(shown_at, _)| shown_at + COPY_BEHIND_MS > at);
        self.shown.push((at, position));
    }

    /// `state`: the exchange's stamp of the dex's state (when it has one) and when the desk asked
    /// for it; `snapshot`: the position that state shows on the fill's market; `behind_ms`: how long
    /// a state that shows the position as it was before the fills is not believed.
    fn standing(
        &self,
        state: Option<(Option<u64>, u64)>,
        snapshot: Decimal,
        behind_ms: u64,
    ) -> StreamStanding {
        // by the exchange's clock when the state is stamped, by the desk's otherwise
        let (state_at, fill_at) = match state {
            None => return StreamStanding::Newer,
            Some((Some(state_ms), _)) => (state_ms, self.fill_ms),
            Some((None, requested_ms)) => (requested_ms, self.seen_ms),
        };
        let known_at = self
            .shown
            .last()
            .map_or(fill_at, |(at, _)| fill_at.max(*at));
        let until = if self.has_left(snapshot) {
            known_at + behind_ms
        } else {
            fill_at + COPY_STATE_GRACE_MS
        };
        let differs = self.newest().is_some_and(|newest| newest != snapshot);
        if state_at <= fill_at {
            StreamStanding::Newer
        } else if differs && state_at < until {
            StreamStanding::Disputed
        } else {
            StreamStanding::Held
        }
    }

    /// The positions the fills that no state has held yet started from.
    fn unheld_starts(&self) -> impl Iterator<Item = Decimal> + '_ {
        let unheld = self.passed.iter().filter(|fill| fill.ms > self.held_ms);
        unheld.filter_map(|fill| fill.start)
    }

    /// Whether the stops and the buttons go by the fills and not by `state`. Once a state has held the fills, the
    /// states are believed again: one that shows an earlier size then tells of a fill that was lost on the way. A copied
    /// close waits longer ([`COPY_BEHIND_MS`]), for it could take from the person's own.
    fn unheld(&self, state: Option<(Option<u64>, u64)>, snapshot: Decimal) -> bool {
        let behind = self.unheld_starts().any(|start| start == snapshot);
        let wait = if behind {
            COPY_BEHIND_MS
        } else {
            COPY_STATE_GRACE_MS
        };
        self.fill_ms > self.held_ms && self.standing(state, snapshot, wait) != StreamStanding::Held
    }

    /// Whether the fills know more of the position than `state` does, for the day's figure. A state
    /// stamped no earlier than they are, with less of the position than they left and none that they
    /// passed through, is the one that knows more: it holds a close they have not told of yet.
    fn ahead_of(&self, state: Option<(Option<u64>, u64)>, snapshot: Decimal) -> bool {
        let later = matches!(state, Some((Some(at), _)) if at >= self.fill_ms);
        let less = |after: Decimal| held::within(snapshot, after).abs() < after.abs();
        let passed = self.passed.iter().any(|f| f.start == Some(snapshot));
        let knows_more = later && self.after.is_some_and(less) && !passed;
        !knows_more && self.standing(state, snapshot, COPY_SETTLE_MS) != StreamStanding::Held
    }

    /// The part, 0 to 1, of the position a state shows (`snapshot`) that the fills since have left
    /// open. The exchange stamped the state at `state_ms`.
    ///
    /// When the order of the fills cannot be told, every one since that state counts with the size
    /// it closes. That may take a fill the state holds already for a new one, and the loss of that
    /// much is not seen until the next state, a second or a few later; the other way round a loss
    /// already realized would count twice, and a limit counted twice closes a whole group.
    fn left_of(&self, state_ms: Option<u64>, snapshot: Decimal) -> f64 {
        let since = |fill: &Passed| state_ms.is_none_or(|at| fill.ms >= at);
        let Some(after) = self.after else {
            let fills = self.passed.iter().filter(|fill| since(fill));
            let closes = fills.filter(|fill| held::opposite(fill.size, snapshot));
            let closed: Decimal = closes.map(|fill| fill.size.abs()).sum();
            return (1.0 - to_f64(closed / snapshot.abs())).max(0.0);
        };
        // the first fill the state lacks starts from the position the state shows
        let shown = |fill: &Passed| fill.start == Some(snapshot);
        let first = self
            .passed
            .iter()
            .position(|fill| shown(fill) && since(fill))
            .or_else(|| self.passed.iter().rposition(shown))
            .unwrap_or(self.passed.len());
        let mut left = 1.0;
        let mut at = snapshot;
        let then = self.passed.iter().skip(first + 1);
        for next in then.filter_map(|fill| fill.start).chain([after]) {
            if next.is_zero() || next.is_sign_negative() != at.is_sign_negative() {
                return 0.0;
            }
            if next.abs() < at.abs() {
                left *= to_f64(next.abs() / at.abs());
            }
            at = next;
        }
        left
    }
}

/// The fills of one millisecond as they were made: each starts where the one before it ended.
/// `from`: the position before all of them, when known. `None`: one did not say where it started, a
/// part of them is still to come, or two different ones may be next. Their order is not guessed
/// then: until a state shows the position a copied close waits (it could take from the person's
/// own), and see [`StreamFill::left_of`] for the day's figure.
fn in_order(fills: &[Passed], from: Option<Decimal>) -> Option<Vec<Passed>> {
    if fills.iter().any(|fill| fill.start.is_none()) {
        return None;
    }
    // the first one starts where more of them start than end; when there is no such place, they
    // came back to where they began
    let starts = |at: Decimal| fills.iter().filter(|f| f.start == Some(at)).count();
    let ends = |at: Decimal| fills.iter().filter(|f| f.after() == Some(at)).count();
    let mut places = fills.iter().filter_map(|fill| fill.start);
    let mut at = places.find(|at| starts(*at) > ends(*at)).or(from);
    let (mut left, mut order) = (fills.to_vec(), Vec::with_capacity(fills.len()));
    while !left.is_empty() {
        let next = left.iter().position(|fill| fill.start == at)?;
        let fill = left.remove(next);
        if left.iter().any(|f| f.start == at && f.size != fill.size) {
            return None;
        }
        at = fill.after();
        order.push(fill);
    }
    Some(order)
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
    /// the fills that were
    tids: Vec<u64>,
    /// the position the desk knew when it was sent, and with what was counted for the copies since:
    /// the fills told, and the orders a state has shown
    known: Decimal,
    /// its fills are being read
    reading: bool,
    why: CopyWhy,
}

impl UnsettledCopy {
    /// What this order may still take off (or add to) the position without the desk having seen
    /// it.
    fn pending(&self) -> Decimal {
        (self.filled().unwrap_or(self.sz) - self.seen).max(Decimal::ZERO)
    }

    /// What the exchange said is filled of it.
    fn filled(&self) -> Option<Decimal> {
        self.answered.and_then(|(filled, _)| filled)
    }

    fn is_of(&self, leader: &str) -> bool {
        self.why.leader.as_deref() == Some(leader)
    }

    /// What it may do to the position still.
    fn coming(&self) -> Decimal {
        self.signed(self.pending())
    }

    fn signed(&self, sz: Decimal) -> Decimal {
        if self.is_buy {
            sz
        } else {
            -sz
        }
    }

    /// The same, as far as the exchange has said that it is filled.
    fn told(&self) -> Decimal {
        self.filled().map_or(Decimal::ZERO, |_| self.pending())
    }
}

/// Whose close is owed: the market, the leader it was copied from (`None`: a strategy's order), and
/// whether it buys. Each leader's debt closes its own copy alone, so they are never one. Nor are the
/// two sides of one leader: one may be against an open that is still on its way, and in the end does
/// not fill.
type Debt = (String, Option<String>, bool);

#[derive(Debug, Clone)]
struct OwedClose {
    is_buy: bool,
    sz: Decimal,
    why: CopyWhy,
    /// what the exchange said to the last try, and whether that was for the rate limit
    /// ([`CopyWhy::refusals`] counts them)
    refused: Option<(String, bool)>,
    /// not sent before this (a refused close waits a moment before it is tried again)
    not_before_ms: u64,
}

impl OwedClose {
    fn new(is_buy: bool, sz: Decimal, why: &CopyWhy) -> Self {
        OwedClose {
            is_buy,
            sz,
            why: why.clone(),
            refused: None,
            not_before_ms: 0,
        }
    }

    /// More is owed, for `why`. The person is told by the oldest part of it. The pace of the tries
    /// is the newest part's: a close the leader made just now goes at once, whatever an older one
    /// has met with.
    fn add_why(&mut self, why: &CopyWhy) {
        let mine = &mut self.why;
        let since_ms = mine.since_ms.min(why.since_ms);
        let said_ms = mine.said_ms.max(why.said_ms);
        if why.wanted_ms > mine.wanted_ms {
            *mine = why.clone();
            self.refused = None;
            self.not_before_ms = 0;
        } else if why.wanted_ms == mine.wanted_ms {
            mine.shorts = mine.shorts.max(why.shorts);
            mine.refusals = mine.refusals.max(why.refusals);
        }
        self.why.since_ms = since_ms;
        self.why.said_ms = said_ms;
    }

    /// Turned down now: sent again after `wait`, or at the pace of a late one.
    fn wait(&mut self, now: u64, wait: u64, owed_ms: u64) {
        let late = now.saturating_sub(self.why.wanted_ms) >= owed_ms;
        let at_least = if late {
            COPY_LATE_RETRY_MS.min(owed_ms)
        } else {
            0
        };
        self.not_before_ms = now + wait.max(at_least);
    }

    /// What the exchange or the market said to the last try.
    fn turned_down(&self) -> Option<String> {
        let why = &self.why;
        if let Some((message, by_limit)) = &self.refused {
            let what = if *by_limit { " for its rate limit" } else { "" };
            return Some(format!(
                "the exchange refused it{what} {} time(s), the last time with: {message}",
                why.refusals
            ));
        }
        (why.shorts > 0).then(|| {
            format!(
                "the market did not take it within {} bps of its price in {} tries",
                why.slippage_bps, why.shorts
            )
        })
    }
}

/// How long a close that was turned down `tries` times waits for the next one.
fn short_wait(tries: u32) -> u64 {
    COPY_SHORT_RETRY_MS[(tries.max(1) as usize - 1).min(3)]
}

/// What the day's figure knows of a position between the states that show it.
#[derive(Debug, Clone, Copy, Default)]
struct DayOpen {
    /// the position the newest state showed, less what the fills told since have closed
    szi: Decimal,
    /// what each coin of it had made or lost, and when the state was
    per_coin: f64,
    at_ms: u64,
    /// the part of it (signed) that a state showed gone and no fill has told of yet, its last known
    /// result, and when the state was
    gone: Decimal,
    gone_usd: f64,
    gone_ms: u64,
}

impl DayOpen {
    /// A state of `at_ms` shows `szi`. What it lacks is gone. What it has more is back: the state
    /// before came from a node ahead of this one.
    fn shown(&mut self, szi: Decimal, upnl: Option<f64>, at_ms: u64) {
        let shown = held::within(szi, self.szi).abs();
        if shown < self.szi.abs() {
            let missing = self.szi.abs() - shown;
            if held::opposite(self.gone, self.szi) {
                (self.gone, self.gone_usd) = (Decimal::ZERO, 0.0);
            }
            self.gone += held::toward(self.szi, missing);
            self.gone_usd += to_f64(missing) * self.per_coin;
            self.gone_ms = at_ms;
        } else if !held::opposite(self.gone, szi) {
            self.take(szi.abs() - self.szi.abs());
        }
        (self.szi, self.at_ms) = (szi, at_ms);
        if let Some(upnl) = upnl.filter(|v| v.is_finite() && !szi.is_zero()) {
            self.per_coin = upnl / to_f64(szi.abs());
        }
    }

    /// A fill of `size` (signed), made at `at_ms`, is in the realized part. What was gone is this
    /// fill first; an open the state had already changes nothing.
    fn told(&mut self, size: Decimal, at_ms: u64) {
        let mut left = size.abs();
        if held::opposite(self.gone, size) && at_ms <= self.gone_ms {
            left -= left.min(self.gone.abs());
            self.take(size.abs());
        }
        if at_ms > self.at_ms || held::opposite(self.szi, size) {
            self.szi += held::toward(size, left);
        }
    }

    fn take(&mut self, size: Decimal) {
        let gone = self.gone.abs();
        if gone.is_zero() || size <= Decimal::ZERO {
            return;
        }
        let left = (gone - size).max(Decimal::ZERO);
        self.gone_usd *= to_f64(left / gone);
        self.gone = held::toward(self.gone, left);
    }
}

/// The words of a refusal that is neither the market's (nothing within the price) nor the rate
/// limit's, nor an answer lost on the way.
fn turned_down(result: &ExecResult) -> Option<String> {
    match result {
        ExecResult::Rejected {
            kind: RejectKind::NoLiquidity | RejectKind::Transport | RejectKind::RateLimited,
            ..
        } => None,
        ExecResult::Rejected { message, .. } => Some(message.clone()),
        ExecResult::Batch(items) => items.iter().find_map(turned_down),
        _ => None,
    }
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
            .map(|p| {
                let (copied, from) = self.copied_from(&p.coin).unzip();
                json!({
                    "coin": p.coin, "szi": p.szi, "upnl": p.upnl,
                    "copied": px::wire(copied.unwrap_or_default()), "copied_from": from,
                })
            })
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
            // the trades made while KERF was closed are still being read: what is the copy's is not known yet
            "copies_unread": self.copied_waits(),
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
    /// `follow`: the leader copied and the part of its position it closed.
    fn plan_follow(
        &self,
        p: &CopyOrderParams,
        follow: Option<(&str, f64)>,
    ) -> Result<CopyPlan, String> {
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
        let closes = follow.map_or(p.reduce_sz, |(_, part)| part) > 0.0;
        if !finite(p.reduce_sz) || !finite(p.open_sz) || !(closes || p.open_sz > 0.0) {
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
        // paper positions are exact: only a copied order waits for the fills of the one before
        let settled = settled || (follow.is_none() && self.exec_mode == ExecMode::Paper);
        let mut skipped: Vec<String> = Vec::new();
        // the closing part: only what the follower holds against the order's side, less what its
        // closes already on their way are about to take off
        let held_against = self.copy_closable(&p.coin, p.is_buy, position);
        let wanted = match follow {
            Some((leader, part)) => {
                let closable = settled.then_some(held_against);
                self.copied_part(&p.coin, p.is_buy, leader, part, closable, sz_decimals)
            }
            None => px::round_sz(px::from_f64(p.reduce_sz), sz_decimals),
        };
        let mut reduce = wanted.min(held_against);
        if let Some((leader, _)) = follow {
            // an open that is not answered may fill in part: a close of all of it would take the
            // rest from what is held beside the copy
            reduce = reduce.min(self.copied_sure(&p.coin, leader, p.is_buy));
        }
        let mut small = Decimal::ZERO;
        if closes && held_against.is_zero() && settled {
            skipped.push("nothing to reduce: the follower holds no position on that side".into());
        } else if closes && wanted.is_zero() && settled {
            skipped.push(
                "nothing to reduce: what this account holds here was not opened by the copy".into(),
            );
        }
        // (one too small to go alone goes with what is owed already)
        let owes = follow.and_then(|(leader, _)| self.copy_book.owed_to(&p.coin, leader, p.is_buy));
        let goes_alone = settled && owes.is_none();
        // a reduce-only order under $10 is fine when it closes the whole position
        if !reduce.is_zero()
            && to_f64(reduce) * mid < hl_engines::MIN_ORDER_NOTIONAL
            && reduce < held_against
        {
            if goes_alone {
                skipped.push(format!(
                    "a close of {} (${:.2}) is under $10 and not the whole position",
                    px::wire(reduce),
                    to_f64(reduce) * mid
                ));
                small = reduce;
            }
            reduce = Decimal::ZERO;
        }
        // what the desk cannot close on a position it has not seen settle is owed, not dropped
        let owed = if goes_alone {
            Decimal::ZERO
        } else {
            wanted - reduce
        };
        if !owed.is_zero() && settled {
            skipped.push(format!(
                "a close of {} is under $10: it goes with the one that is owed already",
                px::wire(owed)
            ));
        } else if !owed.is_zero() {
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
        let against =
            |(leader, _): (&str, f64)| self.copied_against(&p.coin, leader, p.is_buy, position);
        if !open.is_zero() && follow.is_some_and(against) {
            skipped.push(
                "this account holds a position of its own the other way: the copy does not open against it"
                    .into(),
            );
            open = Decimal::ZERO;
        }
        if !open.is_zero() && self.copy_unread(&p.coin, now_ms()) {
            skipped.push(
                "an earlier copy here was answered and its fill has not reached this desk: nothing opens on this market until the account is read"
                    .into(),
            );
            open = Decimal::ZERO;
        }
        if !open.is_zero() {
            if let Some(cap) = p.max_order_usd.filter(|c| c.is_finite() && *c > 0.0) {
                // The order is an IOC with a limit beyond the touch: a buy can cost up to that limit, which is above
                // the mid by half the spread and the slippage allowed. The largest order is what it costs at most.
                let limit = self.ioc_limit_at(&p.coin, p.is_buy, p.slippage_bps);
                let at_most = match limit {
                    Ok(limit) if p.is_buy => to_f64(limit).max(mid),
                    _ => mid,
                };
                let room = (cap - to_f64(reduce) * at_most).max(0.0);
                let fits = hl_engines::size_for_usd(room, at_most, sz_decimals);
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
                // copies that open and are on their way: the position seen has none of them yet
                // (a paper order is in the position at once)
                let coming = match self.exec_mode {
                    ExecMode::Paper => Decimal::ZERO,
                    ExecMode::Live => self.copy_on_its_way(&p.coin, p.is_buy, false),
                };
                let room_usd = (cap - to_f64(on_side + coming) * mid).max(0.0);
                let room = px::round_sz(px::from_f64(room_usd / mid), sz_decimals);
                if open > room {
                    let on_way = if coming.is_zero() {
                        String::new()
                    } else {
                        format!(" ({} more is on its way)", px::wire(coming))
                    };
                    skipped.push(format!(
                        "clipped by the largest position of ${cap:.2}: {} instead of {}{on_way}",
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
            small,
            wanted,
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
        self.copy_order_of(p, 0, now, close_only)
    }

    /// A copier's order that closes the leader's part of what the copy holds here.
    pub(super) fn copy_follow(
        &mut self,
        f: &FollowOrder,
        now: u64,
        close_only: bool,
    ) -> Result<Value, String> {
        self.copied_restore();
        self.copy_order_with(&f.order, Some((&f.leader, f.part)), 0, now, close_only)
    }

    /// [`Core::copy_order`] with the part that opens under the id of a stop that follows its fills (0: none).
    pub(super) fn copy_order_of(
        &mut self,
        p: &CopyOrderParams,
        stop: u32,
        now: u64,
        close_only: bool,
    ) -> Result<Value, String> {
        self.copy_order_with(p, None, stop, now, close_only)
    }

    /// An order of the copier that this desk cannot even plan now: the market has no price yet, it
    /// is not in the list, or FLATTEN ALL is at work. The leader has closed all the same, so what its
    /// close takes here is owed. Returns `error` with a word of that.
    fn copy_owe_unplanned(
        &mut self,
        p: &CopyOrderParams,
        follow: Option<(&str, f64)>,
        error: String,
        now: u64,
    ) -> String {
        let Some((leader, part)) = follow else {
            return error;
        };
        let market = self.universe.get(&p.coin).map(|m| m.sz_decimals);
        let sz_decimals =
            market.unwrap_or_else(|| self.copied_open(&p.coin, leader, p.is_buy).scale());
        let sz = self.copied_part(&p.coin, p.is_buy, leader, part, None, sz_decimals);
        if sz.is_zero() {
            return error;
        }
        let slippage_bps = if (1.0..=MAX_COPY_SLIPPAGE_BPS).contains(&p.slippage_bps) {
            p.slippage_bps
        } else {
            MAX_COPY_SLIPPAGE_BPS
        };
        let why = CopyWhy {
            slippage_bps,
            source: p.source.clone(),
            ..CopyWhy::new(Some(leader.to_string()), now)
        };
        self.copied_small(&p.coin, leader, Decimal::ZERO);
        self.copy_owe(&p.coin, p.is_buy, sz, &why, now);
        format!(
            "{error}. Its close of {} is kept and sent later",
            px::wire(sz)
        )
    }

    /// The leader turns its position over while a close of it is still owed here: the order that
    /// opens would fill against what the copy still holds, and the copy would end short of the leader
    /// by that much. So the owed close goes first, in the order that closes. Returns the size of that
    /// order: `reduce` and what it takes over of the debt. (Not while the position is unsettled, or
    /// the size is one the exchange does not take: the copy is then short of the leader until its
    /// next trade, less risk and not more.)
    fn copy_take_owed(
        &mut self,
        p: &CopyOrderParams,
        leader: &str,
        reduce: Decimal,
        mid: f64,
        why: &mut CopyWhy,
    ) -> Decimal {
        let debt = (p.coin.clone(), Some(leader.to_string()), p.is_buy);
        let (position, settled) = self.copy_view(&p.coin);
        let Some(owed) = self.copy_book.owed.get(&debt).filter(|_| settled) else {
            return reduce;
        };
        if self.copied_waits() {
            return reduce;
        }
        let held = self.copy_closable(&p.coin, p.is_buy, position);
        let closable = held.min(self.copied_closable(&p.coin, leader, p.is_buy));
        let all = closable.min(reduce + owed.sz);
        let too_small = to_f64(all) * mid < hl_engines::MIN_ORDER_NOTIONAL && all < held;
        if all <= reduce || too_small {
            return reduce;
        }
        why.since_ms = why.since_ms.min(owed.why.since_ms);
        why.said_ms = why.said_ms.max(owed.why.said_ms);
        self.copy_book.pay(&debt, all - reduce);
        all
    }

    fn copy_order_with(
        &mut self,
        p: &CopyOrderParams,
        follow: Option<(&str, f64)>,
        stop: u32,
        now: u64,
        close_only: bool,
    ) -> Result<Value, String> {
        // FLATTEN ALL (of this desk, or of the whole group) sweeps the account for a few seconds:
        // an order that reaches the desk meanwhile would open what the sweep just closed
        let plan = if self.flatten.is_some() {
            Err(format!(
                "{}: this desk is flattening, so a copied order is not sent",
                self.display_name(&p.coin)
            ))
        } else {
            self.plan_follow(p, follow)
        };
        let CopyPlan {
            name,
            asset,
            mid,
            mut reduce,
            mut open,
            mut skipped,
            owed,
            small,
            ..
        } = match plan {
            Ok(plan) => plan,
            Err(error) => return Err(self.copy_owe_unplanned(p, follow, error, now)),
        };
        let mut why = CopyWhy {
            slippage_bps: p.slippage_bps,
            source: p.source.clone(),
            ..CopyWhy::new(follow.map(|(leader, _)| leader.to_string()), now)
        };
        if let Some((leader, _)) = follow.filter(|(_, part)| *part > 0.0) {
            self.copied_small(&p.coin, leader, small);
        }
        // the closing size this desk cannot send yet is kept and sent when its position is settled
        if !owed.is_zero() {
            self.copy_owe(&p.coin, p.is_buy, owed, &why, now);
        }
        if close_only && !open.is_zero() {
            skipped.push(format!(
                "{PANIC_BARRIER}: an open of {} was decided before the kill switch of this desk and is not sent",
                px::wire(open)
            ));
            open = Decimal::ZERO;
        }
        if !reduce.is_zero() && open.is_zero() && follow.is_some() && !self.copy_may_send() {
            self.copy_owe(&p.coin, p.is_buy, reduce, &why, now);
            skipped.push(format!(
                "a close of {} waits for KERF's rate guard: it is sent as soon as that allows",
                px::wire(reduce)
            ));
            reduce = Decimal::ZERO;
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
            Err(held_back) => {
                if !reduce.is_zero() {
                    self.copy_owe(&p.coin, p.is_buy, reduce, &why, now);
                }
                return Err(held_back);
            }
        };
        // the part that opens asks the Tilt Guard; the part that reduces never does
        if !open.is_zero() {
            let usd = self.market_usd(
                &p.coin,
                to_f64(open),
                Written::limit(p.is_buy, to_f64(limit)),
            );
            if let Err(held_back) = self.tilt_entry(&p.coin, usd, now) {
                if reduce.is_zero() {
                    return Err(held_back);
                }
                skipped.push(held_back);
                open = Decimal::ZERO;
            }
        }
        if let Some((leader, _)) = follow.filter(|_| !open.is_zero()) {
            reduce = self.copy_take_owed(p, leader, reduce, mid, &mut why);
        }
        let mut sent = Vec::new();
        for (sz, reduce_only) in [(reduce, true), (open, false)] {
            if sz.is_zero() {
                continue;
            }
            let stop = if reduce_only { 0 } else { stop };
            self.copy_place(
                &p.coin,
                asset,
                p.is_buy,
                limit,
                sz,
                reduce_only,
                stop,
                now,
                &why,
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

    /// The command of one IOC of a copied order, counted as on its way from now on, until the desk
    /// has seen what it did.
    #[allow(clippy::too_many_arguments)]
    fn copy_ready(
        &mut self,
        coin: &str,
        asset: u32,
        is_buy: bool,
        limit: Decimal,
        sz: Decimal,
        reduce_only: bool,
        stop: u32,
        now: u64,
        why: &CopyWhy,
    ) -> ExecCmd {
        let req_id = self.next_manual_req();
        let leg = if stop == 0 {
            9
        } else {
            strategy_stop_desk::STRATEGY_LEG
        };
        let cloid = make_cloid(stop, leg, req_id);
        // (a paper order's fills come right after it: they are followed for what copying holds)
        if self.exec_mode == ExecMode::Live || why.leader.is_some() {
            let known = self.copy_view(coin).0;
            self.copy_book.unsettled.insert(
                req_id,
                UnsettledCopy {
                    known,
                    reading: false,
                    coin: coin.to_string(),
                    cloid,
                    is_buy,
                    reduce_only,
                    sz,
                    sent_ms: now,
                    answered: None,
                    seen: Decimal::ZERO,
                    tids: Vec::new(),
                    why: why.clone(),
                },
            );
        }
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
        }
    }

    /// Sends one IOC of a copied order at once. The file is written after it: writing must not hold
    /// it back. (Killed in between, KERF does not know the order any more. It is not sent twice: a
    /// close that went out at once was never owed.)
    #[allow(clippy::too_many_arguments)]
    fn copy_place(
        &mut self,
        coin: &str,
        asset: u32,
        is_buy: bool,
        limit: Decimal,
        sz: Decimal,
        reduce_only: bool,
        stop: u32,
        now: u64,
        why: &CopyWhy,
    ) {
        let order = self.copy_ready(coin, asset, is_buy, limit, sz, reduce_only, stop, now, why);
        self.exec(Owner::Manual, order);
        self.copied_save();
    }

    /// The signed position on `coin` as far as the desk knows it for a copied order, and whether
    /// that is settled: nothing of the desk's own is on its way there and the account was read.
    /// Paper positions are exact. Live: the snapshot, or the position after the account's newest
    /// fill on the stream while no state taken after that fill is in ([`CopyBook`]).
    pub(super) fn copy_view(&self, coin: &str) -> (Decimal, bool) {
        let snapshot = self.position_of(coin);
        let book = &self.copy_book;
        let on_its_way = book.unsettled.values().any(|u| u.coin == coin);
        if self.exec_mode == ExecMode::Paper {
            return (snapshot, !on_its_way);
        }
        let state = book.states.get(hip3::split_coin(coin).0).copied();
        let Some(fill) = book.stream.get(coin) else {
            return (snapshot, state.is_some() && !on_its_way);
        };
        match (
            fill.standing(state, snapshot, COPY_BEHIND_MS),
            fill.newest(),
        ) {
            (StreamStanding::Held, _) => (snapshot, state.is_some() && !on_its_way),
            (StreamStanding::Newer, Some(newest)) => (newest, !on_its_way),
            // the state and the fill disagree, and it is too early to tell which is behind
            (StreamStanding::Disputed, Some(newest)) => (newest, false),
            (_, None) => (snapshot, false),
        }
    }

    /// Live: the position the newest fill of `coin` left and when it filled, until a state taken after it is in. A later
    /// state may have shown another one since, which an older state of a node that is behind does not take back.
    /// `None` as the position: fills of one millisecond came in an order that cannot be told.
    pub(super) fn position_by_fill(&self, coin: &str) -> Option<(Option<Decimal>, u64)> {
        let fill = self.copy_book.stream.get(coin)?;
        let state = self.copy_book.states.get(hip3::split_coin(coin).0).copied();
        let unheld = fill.unheld(state, self.position_of(coin));
        unheld.then(|| (fill.newest(), fill.newest_ms()))
    }

    /// Live: when the exchange stamped the state of the account that the positions on the dex of `coin` come from.
    pub(super) fn state_stamp(&self, coin: &str) -> Option<u64> {
        let state = self.copy_book.states.get(hip3::split_coin(coin).0);
        state.and_then(|(stamped, _)| *stamped)
    }

    /// Live: the markets whose position is known from a fill that no state holds yet.
    pub(super) fn coins_by_fill(&self) -> Vec<String> {
        let coins = self.copy_book.stream.keys();
        coins
            .filter(|coin| self.position_by_fill(coin).is_some())
            .cloned()
            .collect()
    }

    /// Live: the sizes of the long (or the short) on `coin` before the fills that no state holds yet.
    pub(super) fn sizes_before_fills(&self, coin: &str, is_long: bool) -> Vec<Decimal> {
        let by_fill = self.position_by_fill(coin).is_some();
        let fill = self.copy_book.stream.get(coin).filter(|_| by_fill);
        let starts = fill.into_iter().flat_map(StreamFill::unheld_starts);
        let of_side = |p: &Decimal| !p.is_zero() && (*p > Decimal::ZERO) == is_long;
        starts.filter(of_side).map(|p| p.abs()).collect()
    }

    /// What a copied close on `coin` may take off now: the position held against the order's side,
    /// less what the desk's closes already on their way are about to take off it.
    fn copy_closable(&self, coin: &str, is_buy: bool, position: Decimal) -> Decimal {
        let held_against = if is_buy {
            (-position).max(Decimal::ZERO)
        } else {
            position.max(Decimal::ZERO)
        };
        let closing = self.copy_on_its_way(coin, is_buy, true);
        (held_against - closing).max(Decimal::ZERO)
    }

    /// What the desk's copied orders already sent may still do to the position on `coin` without the desk having seen
    /// it: those that close (`reduce_only`), or those that open.
    fn copy_on_its_way(&self, coin: &str, is_buy: bool, reduce_only: bool) -> Decimal {
        self.copy_book
            .unsettled
            .values()
            .filter(|u| u.coin == coin && u.reduce_only == reduce_only && u.is_buy == is_buy)
            .map(UnsettledCopy::pending)
            .sum()
    }

    /// Whether a copied order on `coin` was answered longer than `COPY_SETTLE_MS` ago and nothing
    /// has shown yet what it did: the position the desk knows may lack it.
    fn copy_unread(&self, coin: &str, now: u64) -> bool {
        self.copy_book.unsettled.values().any(|u| {
            u.coin == coin
                && u.answered
                    .is_some_and(|(_, at)| now.saturating_sub(at) >= COPY_SETTLE_MS)
        })
    }

    /// A closing size that could not be sent is owed from now on. What a strategy is owed the other
    /// way on the market is taken off first: it closed a long and then a short, and the desk saw
    /// neither settle. (A copy's is cut to what the copy holds: `copied_trim_owed`.)
    fn copy_owe(&mut self, coin: &str, is_buy: bool, sz: Decimal, why: &CopyWhy, now: u64) {
        if !self.owe_into(coin, is_buy, sz, why, None) {
            return;
        }
        self.copied_save();
        self.copy_book.checked_ms = 0;
        if self.exec_mode == ExecMode::Paper {
            return;
        }
        // the account is read at once: the position is what the close waits for (unless the
        // exchange is pushing back: the next tick's read waits for that to pass)
        if self.copy_read_allowed(now) {
            self.last_account_ms = 0;
        }
        self.copy_book.read_ms = now;
    }

    /// Adds `sz` to what is owed to the leader of `why` on `coin` (netted as in [`Core::copy_owe`]).
    /// `refused`: the words of the refusal that sends a close back, whether it was for the rate
    /// limit, and when: the debt keeps the deadline of the first try, remembers the refusal and
    /// waits a moment before it is sent again. `false`: nothing is owed (no size, or paper and not a
    /// copy's).
    fn owe_into(
        &mut self,
        coin: &str,
        is_buy: bool,
        mut sz: Decimal,
        why: &CopyWhy,
        refused: Option<(&str, bool, u64)>,
    ) -> bool {
        let paper = self.exec_mode == ExecMode::Paper && why.leader.is_none();
        if paper || sz <= Decimal::ZERO {
            return false;
        }
        let owed_ms = self.copy_book.owed_ms();
        if why.leader.is_none() {
            let other = (coin.to_string(), None, !is_buy);
            let back = self.copy_book.owed.get(&other);
            let back = back.map_or(Decimal::ZERO, |owed| owed.sz.min(sz));
            self.copy_book.pay(&other, back);
            sz -= back;
            if sz.is_zero() {
                return true;
            }
        }
        let debt = (coin.to_string(), why.leader.clone(), is_buy);
        let entry = self.copy_book.owed.entry(debt);
        let entry = entry.or_insert_with(|| OwedClose::new(is_buy, Decimal::ZERO, why));
        entry.sz += sz;
        entry.add_why(why);
        if let Some((message, by_limit, now)) = refused {
            entry.why.refusals += 1;
            entry.refused = Some((message.to_string(), by_limit));
            let wait = if by_limit {
                COPY_REFUSED_RETRY_MS
            } else {
                short_wait(entry.why.refusals)
            };
            entry.wait(now, wait, owed_ms);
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
        if self.universe.get(&fill.coin).is_some_and(|m| m.is_spot()) {
            return;
        }
        let news = self.copied_note_fill(fill);
        if self.exec_mode == ExecMode::Live {
            self.copy_note_stream(fill);
            let told = self.copy_book.stream.get(&fill.coin);
            let after = told.and_then(|told| told.after);
            let size = if fill.is_buy { fill.sz } else { -fill.sz };
            let on_way = self.copy_book.unsettled.values_mut();
            for u in on_way.filter(|u| news && u.coin == fill.coin) {
                // (in what order the fills of one millisecond were made may not be known)
                u.known = after.unwrap_or(u.known + size);
            }
        }
        let Some(cloid) = fill.cloid else {
            self.copied_save();
            return;
        };
        let book = &mut self.copy_book;
        book.unsettled.retain(|_, u| {
            if u.cloid != cloid {
                return true;
            }
            u.seen += fill.sz;
            u.tids.push(fill.tid);
            match u.answered {
                Some((Some(filled), _)) => u.seen < filled,
                _ => u.seen < u.sz,
            }
        });
        book.checked_ms = 0;
        // the size and the fill it was counted from, as one state of the file
        self.copied_save();
    }

    /// What a fill does to what copying holds: a copied order's own, or any other. False: a state
    /// has shown it, and it is counted.
    fn copied_note_fill(&mut self, fill: &Fill) -> bool {
        let signed = if fill.is_buy { fill.sz } else { -fill.sz };
        let at_ms = if fill.time_ms > 0 {
            fill.time_ms
        } else {
            self.exchange_clock(now_ms())
        };
        if self.copied_late(fill, at_ms) {
            return false;
        }
        let live = self.exec_mode == ExecMode::Live;
        // paper positions are exact and hold every order already executed
        let (start, after) = if live {
            let start = self.incoming_start_position;
            (start, start.map(|start| start + signed))
        } else {
            (None, Some(self.position_of(&fill.coin)))
        };
        let leader = self
            .copy_book
            .unsettled
            .values()
            .find(|u| fill.cloid == Some(u.cloid))
            .and_then(|u| u.why.leader.clone());
        let Some(leader) = leader else {
            if self.copied_kept(fill, signed, start, at_ms) {
                return true;
            }
            let cloid = fill.cloid.map(|c| c.to_hex()).unwrap_or_default();
            if !self.copied_before(&fill.coin, &cloid, fill.tid, signed, start, at_ms) {
                self.copied_other_fill(&fill.coin, [start, after], at_ms);
            }
            return true;
        };
        self.copied_fill(&fill.coin, &leader, signed, start, at_ms);
        let on_way = self.copy_book.unsettled.values();
        if !live && on_way.filter(|u| u.coin == fill.coin).count() <= 1 {
            self.copied_other_fill(&fill.coin, [None, after], at_ms);
        }
        true
    }

    /// The average entry a fill leaves the account's position with, from `start` before it.
    fn entry_left_by(&self, fill: &Fill, start: Decimal) -> Option<f64> {
        let after = protect::position_left(start, fill);
        let (held, left) = (to_f64(start.abs()), to_f64(after.abs()));
        if after.is_zero() {
            return None;
        }
        // opened by this fill, or turned over
        if start.is_zero() || (start > Decimal::ZERO) != (after > Decimal::ZERO) {
            return Some(to_f64(fill.px));
        }
        let before = match self.copy_book.stream.get(&fill.coin) {
            Some(known) if known.after == Some(start) && known.entry.is_some() => known.entry,
            _ if self.position_of(&fill.coin) == start => self.entry_read(&fill.coin),
            _ => None,
        }?;
        if left < held {
            return Some(before);
        }
        Some((held * before + (left - held) * to_f64(fill.px)) / left)
    }

    /// Live: the average entry of a position that is known from a fill no state holds yet.
    pub(super) fn entry_by_fill(&self, coin: &str) -> Option<f64> {
        self.position_by_fill(coin)?;
        let fill = self.copy_book.stream.get(coin)?;
        fill.entry.filter(|_| fill.newest() == fill.after)
    }

    /// Where the account's own fill left the position (live).
    fn copy_note_stream(&mut self, fill: &Fill) {
        let now = now_ms();
        let told = Passed {
            ms: if fill.time_ms > 0 { fill.time_ms } else { now },
            start: self.incoming_start_position,
            size: if fill.is_buy { fill.sz } else { -fill.sz },
        };
        let entry = told.start.and_then(|start| self.entry_left_by(fill, start));
        match self.copy_book.stream.get_mut(&fill.coin) {
            // an older fill than the newest one known: that one's position already holds it
            Some(known) if known.fill_ms > told.ms => {}
            // the same millisecond: the fills of one IOC
            Some(known) if known.fill_ms == told.ms => {
                // the entry goes on only from the position it was told for
                let follows = told.start.is_some() && told.start == known.after;
                known.add(told, now);
                known.entry = entry.filter(|_| follows && known.after == told.after());
            }
            known => {
                let mut fresh = StreamFill::at(told.ms);
                if let Some(known) = known {
                    let skip = known.passed.len().saturating_sub(MAX_PASSED);
                    fresh.passed = known.passed.split_off(skip);
                    fresh.from = known.after;
                    fresh.shown = std::mem::take(&mut known.shown);
                    fresh.held_ms = known.held_ms;
                }
                fresh.add(told, now);
                fresh.entry = entry;
                self.copy_book.stream.insert(fill.coin.clone(), fresh);
            }
        }
    }

    /// The exchange's answer to a copied order: what filled is waited for on the stream, anything
    /// else is over. An answer lost on the way leaves the order in doubt for a few seconds.
    /// `true`: a copied close that is sent again by itself, and nothing is to be said of this answer
    /// (the market did not take all of it, or the person was told already that it is refused).
    pub(super) fn copy_order_answered(
        &mut self,
        req_id: u64,
        result: &ExecResult,
        now: u64,
    ) -> bool {
        let Some(order) = self.copy_book.unsettled.get_mut(&req_id) else {
            return false;
        };
        let asked = order.clone();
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
        let mut again = false;
        if over {
            if let Some(order) = self.copy_book.unsettled.remove(&req_id) {
                // refused - for the rate limit, by the exchange (HTTP 429) or by the rate guard
                // here, or for any other reason - it took nothing off the position: a close goes
                // back into the debt
                if let Some(message) = rate_limited(result) {
                    again = self.copy_refused(order, message, true, now);
                } else if let Some(message) = turned_down(result) {
                    again = self.copy_refused(order, message, false, now);
                }
            }
        }
        self.copy_book.checked_ms = 0;
        let filled = match result {
            ExecResult::Filled { total_sz, .. } => Some(*total_sz),
            ExecResult::Rejected {
                kind: RejectKind::NoLiquidity,
                ..
            } => Some(Decimal::ZERO),
            _ => None,
        };
        if let Some(filled) = filled {
            again = self.copy_fell_short(&asked, filled, now);
        }
        // the order that is over and the rest that is owed, as one state of the file
        self.copied_save();
        again
    }

    /// A copied close that the market took only `filled` of: the rest goes back into the debt with
    /// the deadline of the first try, and is sent again at the price of then - the leader has
    /// closed, so the follower does not stay with a rest of its own.
    fn copy_fell_short(&mut self, order: &UnsettledCopy, filled: Decimal, now: u64) -> bool {
        let left = order.sz - filled;
        if !order.reduce_only || order.why.leader.is_none() || left <= Decimal::ZERO {
            return false;
        }
        let why = CopyWhy {
            shorts: order.why.shorts + 1,
            ..order.why.clone()
        };
        if !self.owe_into(&order.coin, order.is_buy, left, &why, None) {
            return false;
        }
        let owed_ms = self.copy_book.owed_ms();
        let debt = (order.coin.clone(), why.leader.clone(), order.is_buy);
        if let Some(entry) = self.copy_book.owed.get_mut(&debt) {
            entry.wait(now, short_wait(entry.why.shorts), owed_ms);
        }
        let side = if order.is_buy { "BUY" } else { "SELL" };
        self.log_exec(
            "copy",
            "copy",
            &order.coin,
            format!("{}: {side} {} reduce-only", why.source, px::wire(left)),
            format!(
                "not filled within {} bps - sent again at the price of then, until this account no longer holds it",
                why.slippage_bps
            ),
            false,
            Timing::default(),
        );
        self.state_dirty = true;
        true
    }

    /// A copied order that was refused, for the rate limit (`by_limit`) or another reason. An order
    /// that opens is not tried again (a late open is worse than none); one that closes goes back
    /// into the debt with the deadline of its first try, is sent again through the rate guard (which
    /// holds it while it pushes back) and is capped to what the account holds when it goes, as ever.
    /// `true`: the refusal needs no word of its own, the late close is said as one.
    fn copy_refused(
        &mut self,
        order: UnsettledCopy,
        message: String,
        by_limit: bool,
        now: u64,
    ) -> bool {
        let copied = order.why.leader.is_some();
        // (a strategy's order refused for a reason of its own is the strategy's to send again)
        if !by_limit && !(order.reduce_only && copied) {
            return false;
        }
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
            return false;
        }
        let left = (order.sz - order.seen).max(Decimal::ZERO);
        if !self.owe_into(
            &order.coin,
            order.is_buy,
            left,
            &order.why,
            Some((&message, by_limit, now)),
        ) {
            return false;
        }
        let limit = if by_limit { " for the rate limit" } else { "" };
        self.log_exec(
            "copy",
            "copy",
            &order.coin,
            format!("{}: {side} {} reduce-only", order.why.source, px::wire(left)),
            format!(
                "refused{limit} ({message}) - back in the debt: sent again through the rate guard, never more than the account holds"
            ),
            false,
            Timing::default(),
        );
        self.state_dirty = true;
        copied && self.copy_book.is_late(order.why.since_ms, now)
    }

    /// The copied orders whose answer was lost: the exchange is asked what became of them.
    pub(super) fn copy_doubts(&self) -> Vec<(Cloid, String)> {
        self.copy_book
            .unsettled
            .values()
            .filter(|u| matches!(u.answered, Some((None, _))))
            .map(|u| (u.cloid, u.coin.clone()))
            .collect()
    }

    /// The exchange's word on a copied order whose answer was lost: what it filled.
    pub(super) fn copy_word(&mut self, cloid: &Cloid, filled: Decimal) {
        let book = &mut self.copy_book;
        let doubted: Vec<UnsettledCopy> = book
            .unsettled
            .values()
            .filter(|u| u.cloid == *cloid && matches!(u.answered, Some((None, _))))
            .cloned()
            .collect();
        book.unsettled.retain(|_, u| {
            if u.cloid != *cloid {
                return true;
            }
            u.answered = u.answered.map(|(_, at)| (Some(filled), at));
            u.reading = true; // (`fills_expected` was told already)
            u.seen < filled
        });
        book.checked_ms = 0;
        let mut lapsed = Vec::new();
        for order in doubted {
            // (a node that is behind may not know of a fill the stream has told of)
            let filled = filled.max(order.seen);
            if filled < order.sz {
                self.copied_remember(&order);
                lapsed.extend(self.copied_close_of(&order));
            }
            self.copy_fell_short(&order, filled, now_ms());
        }
        self.copied_save();
        self.copied_lapsed(lapsed);
    }

    /// The account's positions on `dexs` were replaced by a state asked for at `requested_ms`.
    pub(super) fn copy_note_state(
        &mut self,
        dexs: &HashSet<String>,
        state_ms: &HashMap<String, u64>,
        requested_ms: u64,
    ) {
        self.day_note_state(dexs, state_ms, requested_ms);
        for dex in dexs {
            self.copy_book
                .states
                .insert(dex.clone(), (state_ms.get(dex).copied(), requested_ms));
        }
        // a state that shows what a copied order did gives its room free; when it was asked for says
        // nothing (the node that answers may be behind)
        let coins = self.copy_book.unsettled.values().map(|u| u.coin.as_str());
        let coins: BTreeSet<&str> = coins
            .filter(|coin| dexs.contains(hip3::split_coin(coin).0))
            .collect();
        let shown: Vec<u64> = coins
            .into_iter()
            .flat_map(|coin| self.copy_book.shown_by(coin, self.position_of(coin)))
            .collect();
        let any_shown = !shown.is_empty();
        for id in shown {
            let Some(u) = self.copy_book.unsettled.remove(&id) else {
                continue;
            };
            // its fills, when they come, are not known as the copy's any more: counted here
            if let (Some(leader), Some(filled)) = (&u.why.leader, u.filled()) {
                let rest = u.signed(filled - u.seen);
                let after = u.known + rest;
                self.copy_book.counted_to(&u.coin, after);
                // the exchange's own time: this machine's clock may be ahead of it or behind
                // (a fill of the state's own millisecond is in the state too)
                let at_ms = state_ms
                    .get(hip3::split_coin(&u.coin).0)
                    .map_or_else(|| self.exchange_clock(now_ms()), |at| at + 1);
                self.copied_shown(&u.coin, leader, u.cloid, rest, u.known, at_ms);
                self.copy_book.note_filled(&u.coin, u.known, after);
            }
        }
        if any_shown {
            self.copied_save();
        }
        // the fills are not forgotten: the next state may come from a node that is behind this one
        let mut stream = std::mem::take(&mut self.copy_book.stream);
        for (coin, fill) in &mut stream {
            let state = self.copy_book.states.get(hip3::split_coin(coin).0).copied();
            let position = self.position_of(coin);
            if !fill.unheld(state, position) {
                fill.held_ms = fill.fill_ms;
            }
            let held = fill.standing(state, position, COPY_BEHIND_MS) == StreamStanding::Held;
            if let Some((stamp, requested)) = state.filter(|_| held) {
                fill.note_shown(stamp.unwrap_or(requested), position);
            }
        }
        self.copy_book.stream = stream;
        self.copy_book.checked_ms = 0;
    }

    /// On the tick: the account is read for the copied orders that have not settled (they count
    /// until it is, however long that takes), and the closes owed are sent as far as the position
    /// the desk now knows allows. Once the position is settled, what is still owed beyond it is
    /// dropped: the follower holds less than its leader closed. A close
    /// that could not be sent in `COPY_OWED_MS` is said loudly - the account may hold a position
    /// its leader no longer has - and a copied one stays owed: it was wanted while copying ran, so
    /// neither the end of copying nor a restart of KERF ends it, only a position without the copy's
    /// part of it (closed by this, by hand or by FLATTEN ALL). (A strategy's is given up then: what
    /// the position is made of is not counted for it.)
    pub(super) fn copy_tick(&mut self, now: u64) {
        if self.copy_book.unsettled.is_empty() && self.copy_book.owed.is_empty() {
            return;
        }
        if now.saturating_sub(self.copy_book.checked_ms) < COPY_OWED_RETRY_MS {
            return;
        }
        self.copy_book.checked_ms = now;
        let live = self.exec_mode == ExecMode::Live;
        // a close the rate guard still holds is on its way: it keeps counting until it is sent
        // and answered, so that it is neither forgotten nor sent a second time
        let held: HashSet<u64> = self.deferred.iter().map(|held| held.cmd.req_id()).collect();
        for (id, u) in &mut self.copy_book.unsettled {
            if live
                && u.answered.is_none()
                && !held.contains(id)
                && now.saturating_sub(u.sent_ms) >= COPY_ANSWER_MS
            {
                u.answered = Some((None, now));
            }
        }
        let unread = self.copy_book.unsettled.values().any(|u| {
            u.answered.is_some_and(|(_, at)| {
                (COPY_STATE_GRACE_MS..COPY_BEHIND_MS).contains(&now.saturating_sub(at))
            })
        });
        // what the exchange said a copy filled, and neither its fills nor a state show: the fills are
        // read until they are here, and the person is told
        let mut hidden = Vec::new();
        for u in self.copy_book.unsettled.values_mut() {
            if let Some((Some(filled), at)) = u.answered {
                if live && !u.reading && now.saturating_sub(at) >= COPY_STATE_GRACE_MS {
                    u.reading = true;
                    hidden.push((u.cloid, u.coin.clone(), filled));
                }
            }
        }
        for (cloid, coin, filled) in hidden {
            self.fills_expected(cloid, &coin, filled, false, now, now);
        }
        // (a late close is tried less often than the account is read anyway)
        let book = &self.copy_book;
        let awaited = |owed: &OwedClose| !book.is_late(owed.why.wanted_ms, now);
        if live
            && (unread || book.owed.values().any(awaited))
            && now.saturating_sub(self.copy_book.read_ms) >= COPY_OWED_READ_MS
            && self.copy_read_allowed(now)
        {
            self.copy_book.read_ms = now;
            self.last_account_ms = 0;
        }
        // the one that has waited longest first: over the quota of the address one goes at a time
        let owed = self.copy_book.owed.iter();
        let mut debts: Vec<(u64, Debt)> = owed
            .map(|(debt, owed)| (owed.not_before_ms, debt.clone()))
            .collect();
        debts.sort();
        for (_, debt) in debts {
            self.copy_try_owed(&debt, now);
        }
        // a close whose answer was lost, and nobody can say what became of it
        let book = &mut self.copy_book;
        let deadline = book.owed_ms();
        let mut lost = Vec::new();
        for u in book.unsettled.values_mut() {
            let late = now.saturating_sub(u.why.since_ms) >= deadline;
            let doubted = matches!(u.answered, Some((None, _)));
            let due = u.why.said_ms == 0 || now.saturating_sub(u.why.said_ms) >= COPY_SAID_MS;
            if live && u.reduce_only && u.why.leader.is_some() && doubted && late && due {
                lost.push((u.coin.clone(), u.pending(), u.why.clone()));
                u.why.said_ms = now;
            }
        }
        for (coin, sz, why) in lost {
            let reason = "its answer was lost, and the exchange has not said what became of it";
            self.copy_say_late(&coin, sz, &why, reason, now);
        }
        self.copied_save();
    }

    /// Sends one owed close as far as the position the desk now knows allows. What is not sent stays
    /// owed when something held it back, and is dropped when the account holds no more of it.
    fn copy_try_owed(&mut self, debt: &Debt, now: u64) {
        let Some(owed) = self.copy_book.owed.get(debt).cloned() else {
            return;
        };
        let (coin, leader) = (debt.0.as_str(), debt.1.as_deref());
        // a FLATTEN ALL of this desk closes the position itself: nothing is left to close then,
        // and what it could not close is still owed
        if self.flatten.is_some() {
            if leader.is_none() {
                self.copy_book.owed.remove(debt);
            }
            return;
        }
        let expired = self.copy_book.is_late(owed.why.since_ms, now);
        // how much of the position is the copy's is known once the trades made while KERF was
        // closed are counted
        let uncounted = leader.is_some() && self.copied_waits();
        let (position, settled) = self.copy_view(coin);
        let settled = settled && !uncounted;
        let closable = self.copy_closable(coin, owed.is_buy, position);
        let mut send = owed.sz.min(closable);
        // a copied close is never more than the copy holds, whatever else the account does
        if let Some(leader) = leader {
            send = send.min(self.copied_closable(coin, leader, owed.is_buy));
        }
        // a close that was turned down waits a moment; a strategy's is not sent once more past its
        // deadline
        let turned_down = owed.turned_down();
        let given_up = expired && leader.is_none() && turned_down.is_some();
        let mut why_not = if uncounted {
            Some("the trades made while KERF was closed are not read yet".to_string())
        } else if send.is_zero() {
            None
        } else if now < owed.not_before_ms || given_up {
            Some(turned_down.unwrap_or_else(|| "it waits for the next try".into()))
        } else if leader.is_some() && !self.copy_may_send() {
            Some(turned_down.unwrap_or_else(|| "KERF's rate guard holds it back".into()))
        } else {
            None
        };
        let mut small = Decimal::ZERO;
        if why_not.is_some() {
            send = Decimal::ZERO;
        } else if !send.is_zero() {
            match self.copy_close_now(debt, &owed, send, closable, now) {
                Ok(true) => {}
                // under $10 and not the whole position: as for any copied close
                Ok(false) => small = std::mem::take(&mut send),
                Err(why) => {
                    // the market data is not live: tried again on the next round
                    why_not = Some(why);
                    send = Decimal::ZERO;
                }
            }
        }
        let left = owed.sz - send;
        if left.is_zero() || (settled && why_not.is_none()) {
            self.copy_book.owed.remove(debt);
            if let Some(leader) = leader.filter(|_| !small.is_zero()) {
                self.copied_small_too(coin, leader, small);
            }
            if !left.is_zero() {
                let why = if small.is_zero() {
                    "this account holds no more on that side"
                } else {
                    "it is under $10 and not the whole position"
                };
                self.log_exec(
                    "copy",
                    "copy",
                    coin,
                    format!(
                        "{}: {} of the close is not sent - {why}",
                        owed.why.source,
                        px::wire(left)
                    ),
                    "skipped".into(),
                    false,
                    Timing::default(),
                );
            }
            return;
        }
        let reason =
            why_not.unwrap_or_else(|| "the desk could not see its own position settle".into());
        if expired && leader.is_none() {
            self.copy_book.owed.remove(debt);
            self.copy_say_late(coin, left, &owed.why, &reason, now);
        } else if expired && self.copy_late_due(owed.why.said_ms, now) {
            if let Some(entry) = self.copy_book.owed.get_mut(debt) {
                entry.why.said_ms = now;
            }
            self.copy_say_late(coin, left, &owed.why, &reason, now);
        }
    }

    /// Whether the person is told of a late close now, `said_ms` being the last time.
    fn copy_late_due(&self, said_ms: u64, now: u64) -> bool {
        said_ms == 0 || now.saturating_sub(said_ms) >= COPY_SAID_MS
    }

    /// Tells the person of a close that is still not made.
    fn copy_say_late(&mut self, coin: &str, sz: Decimal, why: &CopyWhy, reason: &str, now: u64) {
        let name = self.display_name(coin);
        let waited = if why.said_ms == 0 {
            format!("{} s", self.copy_book.owed_ms() / 1000)
        } else {
            format!("{} min", now.saturating_sub(why.since_ms) / 60_000)
        };
        let goes_on = if why.leader.is_some() {
            ". KERF goes on trying"
        } else {
            ""
        };
        self.alert(
            AlertLevel::Critical,
            coin,
            format!(
                "COPY: a close of {} {name} copied from the leader could not be sent in {waited} ({reason}) - this account may hold a position its leader has closed{goes_on}: check it, FLATTEN ALL closes it",
                px::wire(sz)
            ),
        );
    }

    /// Sends `send` of an owed close as a reduce-only IOC. `Ok(false)`: nothing was sent because
    /// it is under $10 and not the whole of what can be closed.
    fn copy_close_now(
        &mut self,
        debt: &Debt,
        owed: &OwedClose,
        send: Decimal,
        closable: Decimal,
        now: u64,
    ) -> Result<bool, String> {
        let coin = debt.0.as_str();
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
        let why = &owed.why;
        let limit = self.ioc_limit_at(coin, owed.is_buy, why.slippage_bps)?;
        self.copy_book.pay(debt, send);
        let order = self.copy_ready(coin, asset, owed.is_buy, limit, send, true, 0, now, why);
        // The file has this order, and the debt less by it, before it goes. A KERF killed right
        // after it finds the order's fills among those the exchange lists on connecting; with the
        // file of before it, the whole debt would be sent once more. (The first close, right after
        // the leader's fill, does not wait for the disk: see `copy_place`.)
        if self.exec_mode == ExecMode::Live {
            self.copied_save();
            self.copied_flush();
        }
        self.exec(Owner::Manual, order);
        let side = if owed.is_buy { "BUY" } else { "SELL" };
        self.log_exec(
            "copy",
            "copy",
            coin,
            format!(
                "{}: {side} {} reduce-only within {} bps - a close kept from the leader's fill and sent now",
                why.source,
                px::wire(send),
                why.slippage_bps
            ),
            "sent".into(),
            true,
            Timing::default(),
        );
        self.state_dirty = true;
        Ok(true)
    }

    /// Whether the rate guard would let a close go this moment. A copied close that it would not is
    /// owed, and not put into the guard's queue: the person's own close, a stop and FLATTEN ALL do
    /// not wait there behind the copy's.
    fn copy_may_send(&self) -> bool {
        self.deferred.is_empty()
            && self.limiter.clone().check(ActionClass::Essential, now_ms()) == Verdict::Send
    }

    /// What keeps this desk from being stopped or moved to another account or mode (live): the
    /// closes copied from a leader that are still to be made, or on their way.
    pub(super) fn copy_switch_blocker(&self) -> Option<String> {
        if self.exec_mode != ExecMode::Live {
            return None;
        }
        let owed = self.copy_book.owed.keys();
        let owed = owed.filter(|(_, leader, _)| leader.is_some());
        let on_way = self.copy_book.unsettled.values();
        let on_way = on_way.filter(|u| u.reduce_only && u.why.leader.is_some());
        let coins: BTreeSet<&String> = owed
            .map(|(coin, ..)| coin)
            .chain(on_way.map(|u| &u.coin))
            .collect();
        let names: Vec<String> = coins.iter().map(|coin| self.display_name(coin)).collect();
        (!names.is_empty()).then(|| {
            format!(
                "{COPIED_CLOSE_OWED} on {} (KERF goes on trying; a close by hand ends it too)",
                names.join(", ")
            )
        })
    }

    /// What this desk would do with a copier's order, worked out like `copy_order` and never
    /// sent: the orders (size, whether reduce-only, notional), what was cut or dropped and why,
    /// what would hold the order back at this moment, and the builder fee the order would carry
    /// (the rate of this account's own VIP tier).
    pub(super) fn copy_preview(&self, p: &CopyOrderParams, now: u64) -> Result<Value, String> {
        self.copy_preview_of(p, None, now)
    }

    /// [`Core::copy_preview`] of an order that follows a leader.
    pub(super) fn copy_follow_preview(&self, f: &FollowOrder, now: u64) -> Result<Value, String> {
        self.copy_preview_of(&f.order, Some((&f.leader, f.part)), now)
    }

    fn copy_preview_of(
        &self,
        p: &CopyOrderParams,
        follow: Option<(&str, f64)>,
        now: u64,
    ) -> Result<Value, String> {
        let plan = self.plan_follow(p, follow)?;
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
        // a copied order takes (an IOC): it carries no builder code, whatever the tier
        Ok(json!({
            "name": plan.name,
            "mid": plan.mid,
            "reduce_wanted": to_f64(plan.wanted),
            "orders": orders,
            "skipped": plan.skipped,
            "held_back": held_back,
            "fee_bps": 0.0,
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
        if self.day_ledger.add(fill.tid, at, net) {
            if let Some(open) = self.copy_book.day_open.get_mut(&fill.coin) {
                open.told(if fill.is_buy { fill.sz } else { -fill.sz }, at);
            }
        }
        if let Some(start) = self.incoming_start_position {
            self.day_ledger.note_start(fill.tid, to_f64(start));
        }
    }

    /// What this account made or lost since the UTC day began: the realized part (after fees)
    /// from the ledger, the unrealized part from the open positions, and whether the journal's
    /// earlier rows of the day are in.
    ///
    /// Live, the fills and the snapshot of the positions come apart. A closing fill is in the ledger
    /// the moment it is on the stream, and for up to a few seconds the snapshot still has the whole
    /// position: only what the fills have left open of it counts as open. A snapshot that comes
    /// before the fill has the position no more: what is gone counts as open until the fill tells
    /// what it realized ([`Core::day_note_state`]). So a loss is counted once, and at no moment not
    /// at all.
    pub(super) fn day_pnl_view(&mut self, now: u64) -> Value {
        let (realized, fills) = self.day_ledger.view(now);
        let day_start = self.day_ledger.counted_from();
        let positions = self.positions_view();
        let open: f64 = positions
            .iter()
            .filter_map(|p| Some((p, Decimal::from_str(&p.szi).ok()?)))
            .filter(|(_, szi)| !szi.is_zero())
            .filter_map(|(p, szi)| Some(p.upnl? * self.still_open(&p.coin, szi)))
            .filter(|v| v.is_finite())
            .sum();
        let gone = self.copy_book.day_open.values();
        let gone = gone.filter(|open| open.gone_ms >= day_start);
        let unrealized = open + gone.map(|open| open.gone_usd).sum::<f64>();
        json!({
            "day_start_ms": day_start,
            "closed_days": self.day_ledger.closed(),
            "realized_usd": realized,
            "unrealized_usd": unrealized,
            "total_usd": realized + unrealized,
            "fills": fills,
            "complete": self.day_ledger.complete(),
            "account_value": self.account_value,
        })
    }

    /// The part, 0 to 1, of the position of the account snapshot on `coin` that this account's
    /// newer fills on the stream have left open.
    fn still_open(&self, coin: &str, snapshot: Decimal) -> f64 {
        let Some(fill) = self.copy_book.stream.get(coin) else {
            return 1.0;
        };
        let state = self.copy_book.states.get(hip3::split_coin(coin).0).copied();
        if self.exec_mode == ExecMode::Paper || !fill.ahead_of(state, snapshot) {
            return 1.0;
        }
        fill.left_of(state.and_then(|(stamp, _)| stamp), snapshot)
    }

    /// The loss of a closed position leaves the open positions with the state that no longer shows
    /// it, and enters the realized part with its fill. When the state is first, or the fill is lost
    /// on the way, the part that is gone keeps counting with its last known result ([`DayOpen`]).
    ///
    /// Called with a new state in, before anything of the one before it is forgotten.
    fn day_note_state(
        &mut self,
        dexs: &HashSet<String>,
        state_ms: &HashMap<String, u64>,
        requested_ms: u64,
    ) {
        if self.exec_mode != ExecMode::Live {
            return;
        }
        let shown: HashMap<&String, (Decimal, Option<f64>)> = self
            .live_positions
            .iter()
            .filter_map(|p| Some((&p.coin, (Decimal::from_str(&p.szi).ok()?, p.upnl))))
            .collect();
        let of_state = |coin: &&String| dexs.contains(hip3::split_coin(coin).0);
        let known = self.copy_book.day_open.keys();
        let coins: BTreeSet<&String> = shown
            .keys()
            .copied()
            .chain(known)
            .filter(of_state)
            .collect();
        let clock = self.exchange_clock(now_ms());
        let mut changed = Vec::new();
        for coin in coins {
            let dex = hip3::split_coin(coin).0;
            let stamp = state_ms.get(dex).copied();
            let before = self.copy_book.states.get(dex).copied();
            let older = matches!((stamp, before), (Some(new), Some((Some(old), _))) if new < old);
            let (szi, upnl) = shown.get(coin).copied().unwrap_or_default();
            let state = Some((stamp, requested_ms));
            let fill = self.copy_book.stream.get(coin);
            if older || fill.is_some_and(|fill| fill.ahead_of(state, szi)) {
                continue; // the fills say what is open (`still_open`)
            }
            let known = self.copy_book.day_open.get(coin).copied();
            let mut open = known.unwrap_or_default();
            open.shown(szi, upnl, stamp.unwrap_or(clock));
            changed.push((coin.clone(), open));
        }
        for (coin, open) in changed {
            if open.szi.is_zero() && open.gone.is_zero() {
                self.copy_book.day_open.remove(&coin);
            } else {
                self.copy_book.day_open.insert(coin, open);
            }
        }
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

    /// The journal's rows are in: they are the days' figures from before the session.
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

    impl Core {
        fn plan_copy(&self, p: &CopyOrderParams) -> Result<CopyPlan, String> {
            self.plan_follow(p, None)
        }
    }

    pub(super) fn held(coin: &str, szi: &str) -> PositionView {
        PositionView {
            coin: coin.to_string(),
            szi: szi.to_string(),
            entry_px: 10.0,
            mark_px: None,
            notional: None,
            upnl: Some(0.0),
            realized: None,
            realized_open: None,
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
    pub(super) fn desk_holding(positions: &[(&str, &str)]) -> Core {
        let (mut core, _rx, _ui) = super::super::offline_core(8);
        core.exec_mode = ExecMode::Live;
        for (coin, szi) in positions {
            core.live_positions.push(held(coin, szi));
        }
        core.copy_book.states.insert(String::new(), (Some(1), 1));
        core
    }

    pub(super) fn d(text: &str) -> Decimal {
        Decimal::from_str(text).unwrap()
    }

    /// A fill of the account on the stream at the exchange's time `time_ms`.
    pub(super) fn stream_fill(
        coin: &str,
        is_buy: bool,
        sz: &str,
        time_ms: u64,
        cloid: Option<Cloid>,
    ) -> Fill {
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

    pub(super) fn main_dex() -> HashSet<String> {
        HashSet::from([String::new()])
    }

    pub(super) fn stamped(ms: u64) -> HashMap<String, u64> {
        HashMap::from([(String::new(), ms)])
    }

    /// A copied open is answered, and a state of the account shows it before the stream does. Its
    /// fills come late, from a position of 0: they are no close by hand, however this machine's
    /// clock stands against the exchange's. A close by hand right after them is one.
    #[test]
    fn a_fill_that_comes_after_the_state_that_showed_it_is_not_counted_again() {
        // (this clock less the exchange's, the state carries its time)
        for (skew_ms, is_stamped) in [
            (-5_000i64, true),
            (-300_000, true),
            (300_000, true),
            (-300_000, false),
            (300_000, false),
        ] {
            let what = format!("clock {skew_ms}, stamped {is_stamped}");
            let mut core = desk_holding(&[]);
            core.clock_skew_ms = Some(skew_ms);
            let cloid = make_cloid(0, 9, 7);
            core.copy_book.unsettled.insert(
                7,
                UnsettledCopy {
                    known: Decimal::ZERO,
                    reading: false,
                    coin: "SOAK2".into(),
                    cloid,
                    is_buy: true,
                    reduce_only: false,
                    sz: d("2"),
                    sent_ms: now_ms(),
                    answered: Some((Some(d("2")), now_ms())),
                    seen: Decimal::ZERO,
                    tids: Vec::new(),
                    why: CopyWhy {
                        leader: Some("0xaa".into()),
                        ..wanted(now_ms())
                    },
                },
            );
            core.live_positions = vec![held("SOAK2", "2")];
            let state = core.exchange_clock(now_ms());
            let stamps = if is_stamped {
                stamped(state)
            } else {
                HashMap::new()
            };
            core.copy_note_state(&main_dex(), &stamps, now_ms());
            assert!(core.copy_book.unsettled.is_empty(), "{what}");
            assert_eq!(core.copied_szi("SOAK2"), d("2"), "{what}");
            let mut fill = |start: &str, is_buy: bool, sz: &str, at: u64, of: Option<Cloid>| {
                core.incoming_start_position = Some(d(start));
                core.copy_note_fill(&stream_fill("SOAK2", is_buy, sz, at, of));
                (
                    core.copied_szi("SOAK2"),
                    core.copied_closable("SOAK2", "0xaa", false),
                )
            };
            let whole = (d("2"), d("2"));
            assert_eq!(fill("0", true, "0.5", state - 200, Some(cloid)), whole);
            assert_eq!(fill("0.5", true, "1.5", state - 200, Some(cloid)), whole);
            // one by hand, after the copy and before the state was read
            let one = (Decimal::ONE, Decimal::ONE);
            assert_eq!(fill("2", false, "1", state - 100, None), one, "{what}");
            assert!(core.copy_book.held.is_settled(), "{what}");
        }
    }

    /// A copied close on its way: sent, not answered, nothing of it on the stream.
    fn wanted(since_ms: u64) -> CopyWhy {
        CopyWhy {
            slippage_bps: 30.0,
            source: "test".into(),
            since_ms,
            wanted_ms: since_ms,
            refusals: 0,
            leader: None,
            shorts: 0,
            said_ms: 0,
        }
    }

    pub(super) fn close_on_its_way(core: &mut Core, req_id: u64, coin: &str, sz: &str) -> Cloid {
        let cloid = make_cloid(0, 9, req_id);
        let known = core.copy_view(coin).0;
        core.copy_book.unsettled.insert(
            req_id,
            UnsettledCopy {
                known,
                reading: false,
                coin: coin.into(),
                cloid,
                is_buy: false,
                reduce_only: true,
                sz: d(sz),
                sent_ms: 1_000,
                answered: None,
                seen: Decimal::ZERO,
                tids: Vec::new(),
                why: CopyWhy {
                    slippage_bps: 30.0,
                    source: "test".into(),
                    since_ms: 1_000,
                    wanted_ms: 1_000,
                    refusals: 0,
                    leader: None,
                    shorts: 0,
                    said_ms: 0,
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
        // ...and one that shows the fill's position after it is of a node that is behind
        core.live_positions = vec![held("SOAK2", "1.5")];
        core.copy_note_state(&main_dex(), &stamped(6_000), 7_000);
        assert_eq!(core.copy_view("SOAK2"), (d("0.4"), false));
        // a state that agrees with the fill replaces it at once
        core.incoming_start_position = Some(d("0.4"));
        core.copy_note_fill(&stream_fill("SOAK2", false, "0.4", 10_000, None));
        assert_eq!(core.copy_view("SOAK2"), (Decimal::ZERO, true));
        core.live_positions.clear();
        core.copy_note_state(&main_dex(), &stamped(10_001), 11_000);
        assert_eq!(core.copy_view("SOAK2"), (Decimal::ZERO, true));
        // ...and the next one, of a node that is behind it, does not bring the position back
        core.live_positions = vec![held("SOAK2", "0.4")];
        core.copy_note_state(&main_dex(), &stamped(14_000), 15_000);
        assert_eq!(core.copy_view("SOAK2"), (Decimal::ZERO, false));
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
        // no timer ends the wait for one that filled and never showed on the stream, nor for one
        // whose answer never came: the first waits for its fill or a state that shows it, the
        // second for the exchange's word on it - not for a state, however late it was asked for
        core.live_positions = vec![held("SOAK2", "0.5")];
        let lost = close_on_its_way(&mut core, 9, "SOAK2", "0.5");
        core.copy_tick(1_000 + COPY_ANSWER_MS - 1);
        assert!(core.copy_book.unsettled[&9].answered.is_none());
        let given_up = 1_000 + COPY_ANSWER_MS + COPY_OWED_RETRY_MS;
        core.copy_tick(given_up);
        assert_eq!(
            core.copy_book.unsettled[&9].answered,
            Some((None, given_up)),
            "in doubt, as one whose answer was lost"
        );
        let read = |core: &mut Core, asked: u64| {
            core.copy_note_state(&main_dex(), &stamped(asked), asked);
        };
        read(&mut core, given_up + 60_000);
        assert_eq!(core.copy_doubts(), [(lost, "SOAK2".to_string())]);
        core.copy_word(&lost, d("0.5"));
        assert!(core.copy_doubts().is_empty());
        assert_eq!(
            core.copy_book.unsettled.len(),
            1,
            "it filled 0.5: that is to be seen"
        );
        core.copy_word(&lost, Decimal::ZERO);
        assert!(core.copy_book.unsettled.is_empty());
        close_on_its_way(&mut core, 10, "SOAK2", "0.5");
        core.copy_order_answered(10, &answer, 100_000);
        core.copy_tick(100_000 + 20 * COPY_SETTLE_MS);
        assert_eq!(
            core.copy_closable("SOAK2", false, Decimal::ONE),
            d("0.5"),
            "a minute later it still takes its part"
        );
        // a state that shows the position as it was: the node that answered is behind
        read(&mut core, 100_000 + 20 * COPY_SETTLE_MS);
        assert_eq!(core.copy_book.unsettled.len(), 1);
        core.live_positions.clear();
        read(&mut core, 100_001 + 20 * COPY_SETTLE_MS);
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
        core.copy_owe("SOAK2", false, Decimal::ONE, &wanted(1_000), 1_000);
        core.copy_owe("SOAK2", false, d("0.5"), &wanted(1_000), 1_000);
        core.copy_owe("SOAK2", true, d("0.4"), &wanted(1_000), 1_000);
        let owed = core.copy_book.debt("SOAK2").unwrap().clone();
        assert_eq!((owed.is_buy, owed.sz), (false, d("1.1")));
        core.copy_owe("SOAK2", true, d("1.5"), &wanted(1_000), 1_000);
        let owed = core.copy_book.debt("SOAK2").unwrap().clone();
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
        core.copy_owe("SOAK2", false, Decimal::ONE, &wanted(1_000), 1_000);
        assert!(core.copy_book.owed.is_empty());
        core.exec_mode = ExecMode::Live;
        // the account was never read: the position cannot settle, the close stays owed...
        core.copy_book.states.clear();
        assert_eq!(core.copy_view("SOAK2"), (Decimal::ZERO, false));
        core.copy_owe("SOAK2", false, Decimal::ONE, &wanted(10_000), 10_000);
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

    /// "Largest order $100" with the widest slippage a copy may have, 5 %: sized at the mid of 10.00 the buy was 10,
    /// and its limit let it fill for about $105.
    #[test]
    fn the_largest_order_is_what_a_buy_can_cost_at_its_limit() {
        let mut core = desk_holding(&[]);
        core.on_ws(WsEvent::Book(super::super::synthetic_book(
            "SOAK0", 10.0, 3,
        )));
        let wide = |is_buy| CopyOrderParams {
            max_order_usd: Some(100.0),
            slippage_bps: MAX_COPY_SLIPPAGE_BPS,
            ..order("SOAK0", is_buy, 0.0, 50.0)
        };
        let limit = core
            .ioc_limit_at("SOAK0", true, MAX_COPY_SLIPPAGE_BPS)
            .unwrap();
        assert!(limit > px::from_f64(10.4), "{limit}");
        let buy = core.plan_copy(&wide(true)).unwrap();
        assert!(
            buy.open * limit <= Decimal::from(100),
            "a buy of {} at up to {limit} costs {}",
            buy.open,
            buy.open * limit
        );
        assert!(
            (buy.open + px::from_f64(0.01)) * limit > Decimal::from(100),
            "and no smaller than that: {}",
            buy.open
        );
        // a sell fills at the bid or above its limit, never above the mid: sized at the mid as before
        let sell = core.plan_copy(&wide(false)).unwrap();
        assert_eq!(px::wire(sell.open), "10");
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

    /// Copies that open and are on their way take their part of the room under "Largest position": the position the
    /// desk has seen has none of them yet.
    #[test]
    fn copies_on_their_way_take_their_part_of_the_largest_position() {
        let mut core = desk_holding(&[("SOAK2", "0.5")]);
        let ask = CopyOrderParams {
            max_position_usd: Some(30.0),
            ..order("SOAK2", true, 0.0, 2.0)
        };
        let open = |core: &Core| px::wire(core.plan_copy(&ask).unwrap().open);
        assert_eq!(open(&core), "0.71");
        // a sell that opens a short, or a close, on its way takes nothing of the room of a buy
        close_on_its_way(&mut core, 1, "SOAK2", "0.4");
        assert_eq!(open(&core), "0.71");
        close_on_its_way(&mut core, 2, "SOAK2", "0.71");
        let first = core.copy_book.unsettled.get_mut(&2).unwrap();
        (first.is_buy, first.reduce_only) = (true, false);
        let plan = core.plan_copy(&ask).unwrap();
        assert!(plan.open.is_zero(), "{}", plan.open);
        assert!(
            plan.skipped[0].contains("(0.71 more is on its way)"),
            "{:?}",
            plan.skipped
        );
        // answered: 0.3 of it filled, and the stream has shown 0.1 of that
        let first = core.copy_book.unsettled.get_mut(&2).unwrap();
        first.answered = Some((Some(d("0.3")), now_ms()));
        first.seen = d("0.1");
        assert_eq!(open(&core), "0.51");
        // the stream never shows the rest: past the wait nothing opens until the account is read
        let first = core.copy_book.unsettled.get_mut(&2).unwrap();
        first.answered = Some((Some(d("0.3")), now_ms() - COPY_SETTLE_MS));
        let plan = core.plan_copy(&ask).unwrap();
        assert!(plan.open.is_zero(), "{}", plan.open);
        assert!(
            plan.skipped[0].contains("until the account is read"),
            "{:?}",
            plan.skipped
        );
        core.last_account_ms = 77;
        core.copy_tick(now_ms());
        assert_eq!(core.last_account_ms, 0, "and it is read at once");
        core.copy_note_state(&main_dex(), &stamped(now_ms()), now_ms());
        assert!(
            core.copy_book.unsettled.contains_key(&2),
            "that state does not show the 0.3"
        );
        core.live_positions.retain(|p| p.coin != "SOAK2");
        core.live_positions.push(held("SOAK2", "0.8"));
        core.copy_note_state(&main_dex(), &stamped(now_ms()), now_ms());
        assert!(
            core.copy_book.unsettled.contains_key(&2),
            "it may be the close beside it that did not fill"
        );
        core.copy_order_answered(1, &limited("HTTP 429: rate limited"), now_ms());
        core.copy_note_state(&main_dex(), &stamped(now_ms()), now_ms());
        assert!(!core.copy_book.unsettled.contains_key(&2));
    }

    /// A copied open filled in part; a state of the account shows it before the stream does, so
    /// that the rest is counted without the ids of its fills. KERF is killed there, before or after,
    /// and the exchange lists every fill: each is counted once.
    #[tokio::test]
    async fn killed_beside_a_state_that_showed_the_fills_they_are_counted_once() {
        let mut core = desk_holding(&[]);
        let began = core.started_ms;
        core.standing.keep_states();
        let why = CopyWhy {
            leader: Some("0xaa".into()),
            ..wanted(1_000)
        };
        core.copy_place("SOAK2", 2, true, d("25"), d("5"), false, 0, began, &why);
        let cloid = core.copy_book.unsettled.values().next().unwrap().cloid;
        core.incoming_start_position = Some(Decimal::ZERO);
        core.copy_note_fill(&stream_fill("SOAK2", true, "1", began + 1, Some(cloid)));
        let order = core.copy_book.unsettled.values_mut().next().unwrap();
        order.answered = Some((Some(d("3")), began));
        core.live_positions = vec![held("SOAK2", "3")];
        core.copy_note_state(&main_dex(), &stamped(began + 2), began + 2);
        assert_eq!(core.copied_szi("SOAK2"), d("3"));
        assert!(core.copy_book.unsettled.is_empty());

        let states = core.standing.states().to_vec();
        assert_eq!(states.len(), 3, "the order, its first fill, the state");
        for (i, state) in states.iter().enumerate() {
            let mut next = desk_holding(&[]);
            next.standing = crate::standing::StandingStore::of_state(state);
            for _ in 0..2 {
                let listed =
                    [(began + 1, "0", "1"), (began + 2, "1", "2")].map(|(at, start, sz)| {
                        let fill: UserFill = serde_json::from_value(serde_json::json!({
                        "coin": "SOAK2", "px": "24.6", "sz": sz, "side": "B", "time": at,
                        "oid": 1, "tid": at, "crossed": true, "fee": "0", "startPosition": start,
                        "cloid": cloid.to_hex(),
                    }))
                    .unwrap();
                        AwayFill::from(&fill)
                    });
                next.copied_while_away(listed.to_vec());
            }
            assert_eq!(next.copied_szi("SOAK2"), d("3"), "state {i}: {state:?}");
        }
    }

    /// A state that shows the position as it was before the fills the desk has seen comes from a node that is behind,
    /// however long after the fills it was asked for: the fills are believed for a minute.
    #[test]
    fn a_state_from_before_the_fills_is_not_believed() {
        let mut core = desk_holding(&[]);
        for (start, at) in [("0", 1_000), ("1", 2_000)] {
            core.incoming_start_position = Some(d(start));
            core.copy_note_fill(&stream_fill("SOAK2", true, "1", at, None));
        }
        assert_eq!(core.copy_view("SOAK2"), (d("2"), true));
        for was in ["0", "1"] {
            core.live_positions = vec![held("SOAK2", was)];
            core.copy_note_state(&main_dex(), &stamped(12_000), 12_000);
            assert_eq!(core.copy_view("SOAK2"), (d("2"), false), "a state of {was}");
        }
        core.copy_note_state(&main_dex(), &stamped(2_000 + COPY_BEHIND_MS), 62_000);
        assert_eq!(core.copy_view("SOAK2"), (Decimal::ONE, true));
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
        // a copied order takes: no builder code on it, so no KERF fee at any tier
        assert_eq!(preview["fee_bps"], 0.0);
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
    fn the_journal_gives_the_rows_from_before_the_session_and_each_goes_to_its_day() {
        let today = 20_000 * DAY;
        let now = today + 10 * 3_600_000;
        let session = today + 8 * 3_600_000;
        let rows = journal_rows(
            [
                (1, today - 5, Some(-9.0), Some(0.1)),
                (6, today - 40 * DAY, Some(-7.0), None),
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
            vec![
                (1, today - 5, -9.1),
                (2, today + 60_000, -2.2),
                (3, today + 7 * 3_600_000, -0.05)
            ],
            "the session's own (counted live) and days long gone are left out"
        );
        let mut ledger = DayLedger::default();
        for (tid, t_ms, net) in rows {
            ledger.add(tid, t_ms, net);
        }
        assert_eq!(ledger.view(now), (-2.25, 2), "yesterday's is not today's");
        assert_eq!(ledger.closed(), vec![(today - DAY, -9.1)]);
    }

    /// A follower's loss limit over midnight: the loss is closed at 23:58 and nothing reads the
    /// desk until 08:00 (the computer slept). It counts, once, whether its fill was seen before
    /// midnight or came with the stream in the morning.
    #[test]
    fn a_loss_closed_before_midnight_and_read_in_the_morning_trips_the_loss_limit() {
        let day = 20_000 * DAY;
        let minute = 60_000;
        for seen_in_the_morning in [false, true] {
            let mut core = desk_holding(&[]);
            core.day_ledger.backfill = Backfill::Done;
            let mut follower = crate::desks::FollowerStatus::default();
            let mut read = |core: &mut Core, now: u64| {
                let figure = crate::desks_group::parse_day(&core.day_pnl_view(now)).unwrap();
                follower.result.read(&figure);
                (follower.result.lost(), follower.over_loss_limit(Some(50.0)))
            };
            // the day's loss from before the copy is not the copy's
            core.day_ledger.add(1, day + 10 * minute, -30.0);
            let evening = day + DAY - 10 * minute;
            assert_eq!(read(&mut core, evening), (Some(0.0), None));
            let (closed, morning) = (day + DAY - 2 * minute, day + DAY + 480 * minute);
            if seen_in_the_morning {
                assert_eq!(core.day_ledger.view(morning), (0.0, 0));
            }
            core.day_ledger.add(2, closed, -60.0);
            let (lost, why) = read(&mut core, morning);
            assert_eq!(lost, Some(60.0), "in the morning: {seen_in_the_morning}");
            assert!(why.unwrap().contains("its trades lost $60.00"));
            // the exchange sends the same fill again, and the next day adds its own
            core.day_ledger.add(2, closed, -60.0);
            core.day_ledger.add(3, morning + minute, -5.0);
            assert_eq!(read(&mut core, morning + 2 * minute).0, Some(65.0));
            assert_eq!(read(&mut core, morning + 3 * DAY).0, Some(65.0));
        }
    }

    // ----- (v1.2.3) a copied close refused for the rate limit, and the reads a debt asks for ---

    /// [`desk_holding`] with a live book on SOAK2, so that a close can be priced and sent.
    pub(super) fn desk_with_book(positions: &[(&str, &str)]) -> Core {
        let mut core = desk_holding(positions);
        core.on_ws(WsEvent::Book(super::super::synthetic_book(
            "SOAK2", 24.6, 3,
        )));
        core
    }

    pub(super) fn limited(message: &str) -> ExecResult {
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
        let owed = core.copy_book.debt("SOAK2").unwrap().clone();
        assert_eq!(
            (owed.is_buy, owed.sz, owed.why.since_ms, owed.not_before_ms),
            (false, d("0.6"), 1_000, 2_000 + COPY_REFUSED_RETRY_MS),
            "owed as it was wanted at 1 s, not before the pause"
        );
        assert_eq!(owed.why.slippage_bps, 30.0);
        assert_eq!(owed.why.refusals, 1);
        let said: Vec<String> = core.exec_log.iter().map(|e| e.result.clone()).collect();
        assert!(
            said.iter().any(|r| r.contains(
                "refused for the rate limit (HTTP 429: rate limited) - back in the debt"
            )),
            "{said:?}"
        );
        // not before the pause
        core.copy_tick(2_000 + COPY_OWED_RETRY_MS);
        assert_eq!(core.copy_book.debt("SOAK2").unwrap().sz, d("0.6"));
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
        let owed = core.copy_book.debt("SOAK2").unwrap().clone();
        assert_eq!((owed.sz, owed.why.since_ms), (d("0.6"), 1_000));
        assert_eq!(owed.why.refusals, 2);
        // the rate guard's own refusal and a whole batch's one error count the same
        let id = core.copy_book.owed.len() as u64 + 20;
        core.copy_book.owed.clear();
        close_on_its_way(&mut core, id, "SOAK2", "0.3");
        core.copy_order_answered(
            id,
            &limited("KERF rate guard: backoff - retry in 900 ms"),
            5_000,
        );
        assert_eq!(core.copy_book.debt("SOAK2").unwrap().sz, d("0.3"));
        core.copy_book.owed.clear();
        close_on_its_way(&mut core, id + 1, "SOAK2", "0.2");
        let batch = ExecResult::Batch(vec![
            limited("HTTP 429: rate limited"),
            limited("HTTP 429: rate limited"),
        ]);
        core.copy_order_answered(id + 1, &batch, 6_000);
        assert_eq!(core.copy_book.debt("SOAK2").unwrap().sz, d("0.2"));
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

    /// A close the rate guard holds is still on its way: it is not in doubt after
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
        assert!(
            core.copy_book.unsettled[&9].answered.is_none(),
            "held, so still on its way"
        );
        core.deferred.clear();
        core.copy_tick(1_000 + COPY_ANSWER_MS + 2 * COPY_OWED_RETRY_MS);
        assert!(
            core.copy_book.unsettled[&9].answered.is_some(),
            "once it is sent and nothing answers, the account is asked"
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
            ("SOAK2".into(), None, false),
            OwedClose::new(false, Decimal::ONE, &wanted(10_000)),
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

#[cfg(test)]
#[path = "core_copy_debt_tests.rs"]
mod debt_tests;

#[cfg(test)]
#[path = "core_copy_review_tests.rs"]
mod copy_review_tests;

#[cfg(test)]
#[path = "core_copy_fuzz_tests.rs"]
mod fuzz_tests;

#[cfg(test)]
#[path = "core_copy_review2_tests.rs"]
mod copy_review2_tests;

#[cfg(test)]
#[path = "core_stops_merge_tests.rs"]
mod stops_merge_tests;
