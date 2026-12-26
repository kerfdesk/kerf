// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Top traders: the accounts at the top of Hyperliquid's leaderboard by profit, their open
//! positions, and what they do with them.
//!
//! X-Ray (see [`crate::xray`]) sees who prints large orders. This is its counterpart by result: a
//! trader who made the most over a day, a week, a month or all time is followed whether or not they
//! printed a large order just now. The ranking comes from the public leaderboard file (see
//! [`hl_core::leaderboard`], opt-in), the positions from `clearinghouseState` of the validator dex,
//! read one account at a time, and the changes between two reads of one account become events
//! (opened, increased, reduced, closed, flipped) that the desk can announce.
//!
//! The request budget is the point of the design. Hyperliquid charges 2 for a `clearinghouseState`
//! and 1,200 a minute per IP address, shared with trading, so the reader has a budget of its own,
//! [`BUDGET_PER_MIN`] weight (twenty reads a minute, one every [`READ_SPACING_MS`]) whatever the
//! number of traders: twenty traders are each read once a minute, fifty once in two and a half
//! minutes ([`period_ms`]). Reads are one at a time, evenly spaced, paused after an HTTP 429
//! (doubling) and whenever the host says its own requests need the room. Only the validator dex is
//! read: every further dex would cost the same again for each trader.
//!
//! No I/O and no clock: the host feeds the ranking and the answers, asks [`TopTraders::next_request`]
//! what to read, and takes the alerts from [`TopTraders::take_alerts`].

use crate::xray::{parse_clearinghouse, Profile, ReadError, WeightBudget, WhalePosition};
use hl_core::leaderboard::{Board, Row, Window, KEEP};
use hl_core::signing::Address;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};

/// What Hyperliquid charges for one `clearinghouseState` of one dex.
pub const READ_WEIGHT: u32 = 2;
/// The most weight a minute this reader may use: twenty reads, a fifth of what X-Ray's own ceiling
/// leaves and about a thirtieth of the address's 1,200.
pub const BUDGET_PER_MIN: u32 = 40;
/// Reads are this far apart at least.
pub const READ_SPACING_MS: u64 = 60_000 * READ_WEIGHT as u64 / BUDGET_PER_MIN as u64;
/// A trader is read once in this time at the least, with twenty or fewer followed.
pub const MIN_PERIOD_MS: u64 = 60_000;
pub const MIN_COUNT: usize = 1;
pub const DEFAULT_COUNT: usize = 20;
/// Most traders followed (the board keeps this many per window).
pub const MAX_COUNT: usize = KEEP;
/// A read that failed for another reason than the budget is tried again after this, doubling to
/// the longest.
pub const RETRY_AFTER_ERROR_MS: u64 = 30_000;
pub const RETRY_MAX_MS: u64 = 600_000;
/// Positions read longer ago than this many periods are marked stale.
pub const STALE_AFTER_PERIODS: u64 = 3;
/// A change of position smaller than this (USD) is not an event...
pub const EVENT_MIN_USD: f64 = 1_000.0;
/// ...nor one that moved the position by less than this share of it (an increase or a reduction).
pub const EVENT_MIN_SHARE: f64 = 0.02;
pub const EVENTS_CAP: usize = 200;
pub const EVENTS_SENT: usize = 60;
/// Positions listed per trader (the largest); the rest are counted.
pub const POSITIONS_SENT: usize = 8;

/// A change announced only if the account was read this recently before it: after a long gap
/// (the desk was asleep, the reads paused) it is not news.
pub const ALERT_MAX_GAP_MS: u64 = 10 * 60_000;
/// Alerts at most this many a minute and this many in ten minutes, three a minute per trader and
/// one a minute per trader and market (a trader who moves ten markets at once must not use up the
/// others' share); what is left out is counted and announced once in a while as one line.
pub const ALERTS_PER_MIN: usize = 6;
pub const ALERTS_PER_TRADER_PER_MIN: usize = 3;
pub const ALERTS_PER_10_MIN: usize = 20;
pub const ALERT_PAIR_GAP_MS: u64 = 60_000;
pub const SUMMARY_EVERY_MS: u64 = 5 * 60_000;

/// How often every followed trader is read with `count` of them: the budget spreads reads evenly,
/// so the time grows with the number once twenty are followed.
pub fn period_ms(count: usize) -> u64 {
    MIN_PERIOD_MS.max(count as u64 * READ_SPACING_MS)
}

/// The settings of the reader (kept by the desk).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct TopSettings {
    /// how many of the best to follow, [`MIN_COUNT`]..=[`MAX_COUNT`]
    pub count: usize,
    /// the window the profit is ranked over
    pub window: Window,
    /// announce changes of position as alerts (the changes are listed either way)
    pub alerts: bool,
    /// follow a few of them live, over a WebSocket (see [`live`]); off: the positions are polled
    /// exactly as before
    pub live_fills: bool,
    /// how many traders at the most are followed live, 0..=[`live::LIVE_MAX`] (default
    /// [`live::LIVE_DEFAULT`]): the exchange allows one IP address 10 streamed accounts, and the
    /// ones this takes are not left to the other programs behind the address. Above the default
    /// the desk says what that leaves them.
    pub live_max: usize,
}

impl Default for TopSettings {
    fn default() -> Self {
        TopSettings {
            count: DEFAULT_COUNT,
            window: Window::Week,
            alerts: true,
            live_fills: true,
            live_max: live::LIVE_DEFAULT,
        }
    }
}

impl TopSettings {
    /// The settings within their limits, or why not.
    pub fn checked(self) -> Result<TopSettings, String> {
        if !(MIN_COUNT..=MAX_COUNT).contains(&self.count) {
            return Err(format!(
                "Top traders follows {MIN_COUNT} to {MAX_COUNT} traders"
            ));
        }
        if self.live_max > live::LIVE_MAX {
            return Err(live_max_refusal());
        }
        Ok(self)
    }
}

/// The sentence for a `live_max` outside its limits (the desk uses it for any value that is not a
/// whole number from 0 to [`live::LIVE_MAX`]).
pub fn live_max_refusal() -> String {
    format!(
        "Top traders can follow 0 to {} traders live: live_max is a whole number from 0 to {}",
        live::LIVE_MAX,
        live::LIVE_MAX
    )
}

/// What a trader did with a position between two reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Change {
    Opened,
    Increased,
    Reduced,
    Closed,
    Flipped,
}

impl Change {
    pub fn word(self) -> &'static str {
        match self {
            Change::Opened => "opened",
            Change::Increased => "increased",
            Change::Reduced => "reduced",
            Change::Closed => "closed",
            Change::Flipped => "flipped",
        }
    }
}

/// The change from the signed size `before` to `after` (`None`: not a change, within `eps`).
/// Unlike X-Ray's intent, a smaller position on the same side is `Reduced`, and only a position
/// gone is `Closed`.
pub fn classify(before: f64, after: f64, eps: f64) -> Option<Change> {
    if !before.is_finite() || !after.is_finite() {
        return None;
    }
    let flat = |v: f64| v.abs() <= eps;
    if (after - before).abs() <= eps {
        return None;
    }
    Some(if flat(before) {
        Change::Opened
    } else if flat(after) {
        Change::Closed
    } else if (before > 0.0) != (after > 0.0) {
        Change::Flipped
    } else if after.abs() > before.abs() {
        Change::Increased
    } else {
        Change::Reduced
    })
}

/// A change of a top trader's position, found between two reads.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TopEvent {
    pub id: u64,
    /// when the second read was made (the desk's clock)
    pub t_ms: u64,
    /// the trader's place on the board when it happened
    pub rank: usize,
    pub address: Address,
    pub name: Option<String>,
    pub coin: String,
    pub change: Change,
    /// the side after the change (before it, for a close)
    pub side: &'static str,
    pub before_szi: f64,
    pub after_szi: f64,
    /// how much the size changed (absolute, in coins)
    pub delta: f64,
    /// the entry price of an opened position, otherwise the mark of the second read
    pub px: f64,
    pub usd: f64,
    /// time between the two reads; for a change told by a fill ([`TopEvent::source`] `fill`), how
    /// long after the fill the desk heard of it
    pub since_ms: u64,
    /// the line for an alert
    pub text: String,
    /// the desk announces it (inside the rate limits)
    pub alert: bool,
    /// where the desk learned of it: `poll` (two reads of the positions) or `fill` (the live
    /// `userFills` stream)
    pub source: &'static str,
    /// `fill`: the exchange's time of the last fill that made the change, ms
    pub fill_time_ms: Option<u64>,
    /// `fill`: the exchange's `dir` of that fill ("Open Long", "Close Short", "Long > Short", ...)
    pub dir: Option<String>,
    /// `fill`: the profit realised by the fills (USD)
    pub closed_pnl: Option<f64>,
    /// `fill`: how many fills the change is made of
    pub fills: Option<u32>,
}

/// What is announced and how often: a sliding minute and ten minutes, a minute per trader and
/// market, and one summary line for the rest.
#[derive(Debug, Clone, Default)]
struct AlertGate {
    recent: VecDeque<(u64, Address)>,
    pairs: HashMap<(Address, String), u64>,
    left_out: u32,
    /// when the last summary was made (none yet: the first one goes at once)
    last_summary: Option<u64>,
}

impl AlertGate {
    fn admit(&mut self, now: u64, address: Address, coin: &str, since_ms: u64) -> bool {
        while self
            .recent
            .front()
            .is_some_and(|(at, _)| now.saturating_sub(*at) >= 10 * 60_000)
        {
            self.recent.pop_front();
        }
        self.pairs
            .retain(|_, at| now.saturating_sub(*at) < 10 * 60_000);
        // the account was not read for a while before: a catching-up, not news
        if since_ms > ALERT_MAX_GAP_MS {
            return false;
        }
        let key = (address, coin.to_string());
        let in_minute = self
            .recent
            .iter()
            .filter(|(at, _)| now.saturating_sub(*at) < 60_000)
            .count();
        let by_trader = self
            .recent
            .iter()
            .filter(|(at, who)| *who == address && now.saturating_sub(*at) < 60_000)
            .count();
        let pair_busy = self
            .pairs
            .get(&key)
            .is_some_and(|at| now.saturating_sub(*at) < ALERT_PAIR_GAP_MS);
        if pair_busy
            || in_minute >= ALERTS_PER_MIN
            || by_trader >= ALERTS_PER_TRADER_PER_MIN
            || self.recent.len() >= ALERTS_PER_10_MIN
        {
            self.left_out += 1;
            return false;
        }
        self.recent.push_back((now, address));
        self.pairs.insert(key, now);
        true
    }

    fn summary(&mut self, now: u64) -> Option<u32> {
        let due = self
            .last_summary
            .is_none_or(|at| now.saturating_sub(at) >= SUMMARY_EVERY_MS);
        if self.left_out > 0 && due {
            self.last_summary = Some(now);
            return Some(std::mem::take(&mut self.left_out));
        }
        None
    }
}

#[derive(Debug, Clone)]
struct Trader {
    row: Row,
    profile: Option<Profile>,
    failed_until: u64,
    failures: u32,
    last_error: Option<String>,
}

impl Trader {
    fn new(row: Row) -> Self {
        Trader {
            row,
            profile: None,
            failed_until: 0,
            failures: 0,
            last_error: None,
        }
    }

    fn label(&self) -> String {
        self.row
            .name
            .clone()
            .unwrap_or_else(|| short(&self.row.address))
    }
}

fn short(address: &Address) -> String {
    let hex = address.to_hex();
    format!("{}..{}", &hex[..6], &hex[hex.len() - 4..])
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct TopStats {
    pub reads: u64,
    pub errors: u64,
    pub rate_limited: u64,
    pub events: u64,
    pub last_error: Option<String>,
}

/// One position of a followed trader, as shown.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PositionView {
    pub coin: String,
    /// `long` or `short`
    pub side: &'static str,
    /// signed size: positive long, negative short
    pub szi: f64,
    pub size: f64,
    pub entry_px: f64,
    /// the price of the last read (value / size), when it can be told
    pub mark_px: Option<f64>,
    pub liquidation_px: Option<f64>,
    pub unrealized_pnl: f64,
    pub leverage: f64,
    pub cross: bool,
    pub position_value: f64,
}

fn position_view(p: &WhalePosition) -> PositionView {
    PositionView {
        coin: p.coin.clone(),
        side: if p.szi > 0.0 { "long" } else { "short" },
        szi: p.szi,
        size: p.szi.abs(),
        entry_px: p.entry_px,
        mark_px: (p.szi != 0.0 && p.position_value > 0.0).then(|| p.position_value / p.szi.abs()),
        liquidation_px: p.liquidation_px,
        unrealized_pnl: p.unrealized_pnl,
        leverage: p.leverage,
        cross: p.cross,
        position_value: p.position_value,
    }
}

/// A followed trader as shown.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TraderView {
    pub rank: usize,
    pub address: Address,
    /// the name the trader gave, if any
    pub name: Option<String>,
    /// what to call them: the name, else the short address
    pub label: String,
    /// profit and loss over the ranking window (USD)
    pub pnl: f64,
    /// return over the window as a ratio (0.5 is +50 %)
    pub roi: f64,
    pub volume: f64,
    /// the account's value on the board (USD)
    pub account_value: f64,
    /// the perp account value of the last read (USD)
    pub perp_value: Option<f64>,
    /// when the positions were read (the desk's clock); none: not yet
    pub read_ms: Option<u64>,
    /// the read is older than [`STALE_AFTER_PERIODS`] periods
    pub stale: bool,
    pub error: Option<String>,
    /// the largest positions, at most [`POSITIONS_SENT`]
    pub positions: Vec<PositionView>,
    pub positions_total: usize,
    /// sum of the sizes of all positions (USD)
    pub exposure_usd: f64,
    /// this trader is followed live (a `userFills` stream is open), not only polled
    pub live: bool,
    /// the last message of that stream, ms (the desk's clock)
    pub live_ms: Option<u64>,
}

/// A mark for the chart: one trader's position on one market.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MarkView {
    pub rank: usize,
    pub address: Address,
    pub label: String,
    pub name: Option<String>,
    pub side: &'static str,
    pub size: f64,
    pub entry_px: f64,
    pub liquidation_px: Option<f64>,
    pub unrealized_pnl: f64,
    pub leverage: f64,
    pub position_value: f64,
    pub read_ms: u64,
    pub stale: bool,
}

/// The reader as the desk shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TopStatus {
    pub window: Window,
    pub count: usize,
    /// traders on the list now (fewer than `count` when the board has fewer worth following)
    pub traders: usize,
    /// traders whose positions have been read at least once
    pub read: usize,
    pub period_ms: u64,
    pub spacing_ms: u64,
    pub budget_per_min: u32,
    pub weight_per_read: u32,
    pub used_last_min: u32,
    pub in_flight: bool,
    pub paused_until: Option<u64>,
    pub stats: TopStats,
}

/// The reader of one desk.
#[derive(Debug, Clone)]
pub struct TopTraders {
    settings: TopSettings,
    budget: WeightBudget,
    board: Option<Board>,
    traders: Vec<Trader>,
    in_flight: Option<Address>,
    events: VecDeque<TopEvent>,
    next_id: u64,
    /// ids of events that are alerts and not announced yet
    to_announce: Vec<u64>,
    gate: AlertGate,
    stats: TopStats,
    dirty: bool,
    /// the traders followed live and what the stream has told of them
    live: HashMap<Address, live::LiveTrack>,
    live_stats: live::LiveStats,
}

impl TopTraders {
    pub fn new(settings: TopSettings) -> Self {
        TopTraders {
            settings,
            budget: WeightBudget::new(BUDGET_PER_MIN),
            board: None,
            traders: Vec::new(),
            in_flight: None,
            events: VecDeque::new(),
            next_id: 1,
            to_announce: Vec::new(),
            gate: AlertGate::default(),
            stats: TopStats::default(),
            dirty: true,
            live: HashMap::new(),
            live_stats: live::LiveStats::default(),
        }
    }

    pub fn settings(&self) -> TopSettings {
        self.settings
    }

    /// New settings: the list is made again from the board in hand, no new download. Traders who
    /// stay keep their positions.
    pub fn configure(&mut self, settings: TopSettings) {
        self.settings = settings;
        self.rerank();
    }

    /// A board read from the leaderboard file.
    pub fn set_board(&mut self, board: Board) {
        self.board = Some(board);
        self.rerank();
    }

    /// Everything forgotten (the switch went off, or the board is too old to follow).
    pub fn clear(&mut self) {
        self.board = None;
        self.traders.clear();
        self.in_flight = None;
        self.events.clear();
        self.to_announce.clear();
        self.gate = AlertGate::default();
        self.live.clear();
        self.dirty = true;
    }

    /// Traders followed now.
    pub fn trader_count(&self) -> usize {
        self.traders.len()
    }

    pub fn stats(&self) -> &TopStats {
        &self.stats
    }

    pub fn has_board(&self) -> bool {
        self.board.is_some()
    }

    fn rerank(&mut self) {
        let Some(board) = &self.board else {
            return;
        };
        let wanted: Vec<Row> = board
            .ranking(self.settings.window)
            .iter()
            .take(self.settings.count)
            .cloned()
            .collect();
        let mut before: HashMap<Address, Trader> =
            self.traders.drain(..).map(|t| (t.row.address, t)).collect();
        self.traders = wanted
            .into_iter()
            .map(|row| match before.remove(&row.address) {
                Some(mut known) => {
                    known.row = row;
                    known
                }
                None => Trader::new(row),
            })
            .collect();
        let traders = &self.traders;
        self.live
            .retain(|address, _| traders.iter().any(|t| t.row.address == *address));
        self.dirty = true;
    }

    /// How often each followed trader is read now.
    pub fn period_ms(&self) -> u64 {
        period_ms(self.traders.len())
    }

    /// The next account to read now, if the budget allows one (the weight is booked when returned).
    pub fn next_request(&mut self, now: u64) -> Option<Address> {
        if self.in_flight.is_some() || self.traders.is_empty() {
            return None;
        }
        let period = self.period_ms();
        let next = self
            .traders
            .iter()
            .enumerate()
            .filter(|(_, t)| t.failed_until <= now)
            .filter(|(_, t)| {
                t.profile
                    .as_ref()
                    .is_none_or(|p| now.saturating_sub(p.fetched_ms) >= period)
            })
            // never read first, in rank order; then the longest unread
            .min_by_key(|(rank, t)| {
                (
                    t.profile.is_some(),
                    t.profile.as_ref().map_or(0, |p| p.fetched_ms),
                    *rank,
                )
            })
            .map(|(_, t)| t.row.address)?;
        self.budget.try_take(now, READ_WEIGHT).ok()?;
        self.in_flight = Some(next);
        Some(next)
    }

    /// The host's own requests need the room until `until` (a 429, or its trading budget is short).
    pub fn yield_until(&mut self, until: u64) {
        self.budget.yield_until(until);
    }

    /// The answer to the read [`TopTraders::next_request`] returned.
    pub fn on_answer(&mut self, address: Address, answer: Result<Value, ReadError>, now: u64) {
        if self.in_flight == Some(address) {
            self.in_flight = None;
        }
        self.dirty = true;
        let Some(at) = self.traders.iter().position(|t| t.row.address == address) else {
            // the trader left the list while the read was out
            return;
        };
        let raw = match answer {
            Ok(raw) => {
                self.budget.on_answered(now);
                raw
            }
            Err(ReadError::RateLimited) => {
                self.stats.rate_limited += 1;
                let pause = self.budget.on_rate_limited(now);
                self.stats.last_error = Some(format!(
                    "Hyperliquid answered 429: Top traders pauses for {} s",
                    pause / 1_000
                ));
                return;
            }
            Err(ReadError::Other(error)) => {
                self.fail(at, error, now);
                return;
            }
        };
        let Some(profile) = parse_clearinghouse(address, "", &raw, now) else {
            self.fail(at, "unreadable account".into(), now);
            return;
        };
        self.stats.reads += 1;
        let (rank, previous) = {
            let t = &mut self.traders[at];
            t.failed_until = 0;
            t.failures = 0;
            t.last_error = None;
            (at + 1, t.profile.replace(profile.clone()))
        };
        if let Some(previous) = previous {
            // a trader followed live is told by two sources: what the stream said is not said again
            let found = if self.live.contains_key(&address) {
                self.diff_live(rank, at, &previous, &profile, now)
            } else {
                self.diff(rank, at, &previous, &profile, now)
            };
            for event in found {
                self.push_event(event);
            }
        }
    }

    fn fail(&mut self, at: usize, error: String, now: u64) {
        self.stats.errors += 1;
        self.stats.last_error = Some(error.clone());
        let t = &mut self.traders[at];
        t.failures += 1;
        t.last_error = Some(error);
        let wait = (RETRY_AFTER_ERROR_MS << t.failures.saturating_sub(1).min(5)).min(RETRY_MAX_MS);
        t.failed_until = now + wait;
    }

    fn push_event(&mut self, event: TopEvent) {
        self.stats.events += 1;
        if event.alert {
            self.to_announce.push(event.id);
        }
        if self.events.len() >= EVENTS_CAP {
            self.events.pop_front();
        }
        self.events.push_back(event);
    }

    /// The events between two reads of one trader.
    fn diff(
        &mut self,
        rank: usize,
        at: usize,
        previous: &Profile,
        next: &Profile,
        now: u64,
    ) -> Vec<TopEvent> {
        let mut coins: Vec<&str> = previous
            .positions
            .iter()
            .chain(next.positions.iter())
            .map(|p| p.coin.as_str())
            .collect();
        coins.sort_unstable();
        coins.dedup();
        let since_ms = next.fetched_ms.saturating_sub(previous.fetched_ms);
        let mut found = Vec::new();
        for coin in coins {
            let old = previous.position(coin);
            let new = next.position(coin);
            let (before, after) = (old.map_or(0.0, |p| p.szi), new.map_or(0.0, |p| p.szi));
            let Some(judged) = judge(before, after, poll_mark(old, new), new.map(|p| p.entry_px))
            else {
                continue;
            };
            found.push(self.make_event(
                at,
                rank,
                coin,
                (before, after),
                &judged,
                since_ms,
                now,
                Origin::Poll,
            ));
        }
        found
    }

    /// An event of the trader at `at` (rank `rank`): its id, its line, and whether the alert gate
    /// lets it be announced.
    #[allow(clippy::too_many_arguments)]
    fn make_event(
        &mut self,
        at: usize,
        rank: usize,
        coin: &str,
        (before, after): (f64, f64),
        judged: &Judged,
        since_ms: u64,
        now: u64,
        origin: Origin,
    ) -> TopEvent {
        let (address, name, label) = {
            let t = &self.traders[at];
            (t.row.address, t.row.name.clone(), t.label())
        };
        let id = self.next_id;
        self.next_id += 1;
        let text = describe(
            rank,
            &label,
            coin,
            judged.change,
            judged.side,
            before,
            after,
            judged.px,
        );
        let admit = self.settings.alerts && self.gate.admit(now, address, coin, since_ms);
        let (source, fill_time_ms, dir, closed_pnl, fills) = match origin {
            Origin::Poll => ("poll", None, None, None, None),
            Origin::Fill {
                time_ms,
                dir,
                closed_pnl,
                fills,
            } => (
                "fill",
                Some(time_ms),
                Some(dir),
                Some(closed_pnl),
                Some(fills),
            ),
        };
        TopEvent {
            id,
            t_ms: now,
            rank,
            address,
            name,
            coin: coin.to_string(),
            change: judged.change,
            side: judged.side,
            before_szi: before,
            after_szi: after,
            delta: judged.delta,
            px: judged.px,
            usd: judged.usd,
            since_ms,
            text,
            alert: admit,
            source,
            fill_time_ms,
            dir,
            closed_pnl,
            fills,
        }
    }

    /// The events to announce now (once each).
    pub fn take_alerts(&mut self) -> Vec<TopEvent> {
        let ids = std::mem::take(&mut self.to_announce);
        ids.iter()
            .filter_map(|id| self.events.iter().find(|e| e.id == *id).cloned())
            .collect()
    }

    /// How many changes the rate limits left out since the last summary, when it is time for one.
    pub fn take_summary(&mut self, now: u64) -> Option<u32> {
        self.gate.summary(now)
    }

    /// The newest events, newest first.
    pub fn events(&self, limit: usize) -> Vec<&TopEvent> {
        self.events.iter().rev().take(limit).collect()
    }

    /// The followed traders in rank order.
    pub fn traders(&self, now: u64) -> Vec<TraderView> {
        let stale_after = STALE_AFTER_PERIODS * self.period_ms();
        self.traders
            .iter()
            .enumerate()
            .map(|(i, t)| {
                let mut positions: Vec<PositionView> = t
                    .profile
                    .as_ref()
                    .map(|p| p.positions.iter().map(position_view).collect())
                    .unwrap_or_default();
                positions.sort_by(|a, b| {
                    b.position_value
                        .total_cmp(&a.position_value)
                        .then_with(|| a.coin.cmp(&b.coin))
                });
                let positions_total = positions.len();
                let exposure_usd = positions.iter().map(|p| p.position_value).sum();
                positions.truncate(POSITIONS_SENT);
                TraderView {
                    rank: i + 1,
                    address: t.row.address,
                    name: t.row.name.clone(),
                    label: t.label(),
                    pnl: t.row.pnl,
                    roi: t.row.roi,
                    volume: t.row.volume,
                    account_value: t.row.account_value,
                    perp_value: t.profile.as_ref().map(|p| p.account_value),
                    read_ms: t.profile.as_ref().map(|p| p.fetched_ms),
                    stale: t
                        .profile
                        .as_ref()
                        .is_some_and(|p| now.saturating_sub(p.fetched_ms) > stale_after),
                    error: t.last_error.clone(),
                    positions,
                    positions_total,
                    exposure_usd,
                    live: self.live.contains_key(&t.row.address),
                    live_ms: self.live.get(&t.row.address).and_then(|l| l.last_ms),
                }
            })
            .collect()
    }

    /// The entries and liquidation prices of the followed traders on `coin`, in rank order.
    pub fn marks(&self, coin: &str, now: u64) -> Vec<MarkView> {
        let stale_after = STALE_AFTER_PERIODS * self.period_ms();
        self.traders
            .iter()
            .enumerate()
            .filter_map(|(i, t)| {
                let profile = t.profile.as_ref()?;
                let p = profile.position(coin)?;
                Some(MarkView {
                    rank: i + 1,
                    address: t.row.address,
                    label: t.label(),
                    name: t.row.name.clone(),
                    side: if p.szi > 0.0 { "long" } else { "short" },
                    size: p.szi.abs(),
                    entry_px: p.entry_px,
                    liquidation_px: p.liquidation_px,
                    unrealized_pnl: p.unrealized_pnl,
                    leverage: p.leverage,
                    position_value: p.position_value,
                    read_ms: profile.fetched_ms,
                    stale: now.saturating_sub(profile.fetched_ms) > stale_after,
                })
            })
            .collect()
    }

    pub fn status(&mut self, now: u64) -> TopStatus {
        TopStatus {
            window: self.settings.window,
            count: self.settings.count,
            traders: self.traders.len(),
            read: self.traders.iter().filter(|t| t.profile.is_some()).count(),
            period_ms: self.period_ms(),
            spacing_ms: READ_SPACING_MS,
            budget_per_min: BUDGET_PER_MIN,
            weight_per_read: READ_WEIGHT,
            used_last_min: self.budget.used(now),
            in_flight: self.in_flight.is_some(),
            paused_until: self.budget.paused_until(now),
            stats: self.stats.clone(),
        }
    }

    /// Whether anything shown changed since the last call.
    pub fn take_dirty(&mut self) -> bool {
        std::mem::take(&mut self.dirty)
    }

    pub fn mark_dirty(&mut self) {
        self.dirty = true;
    }
}

/// What a change of position is worth telling: its kind, the price it is told at, how much moved.
struct Judged {
    change: Change,
    px: f64,
    delta: f64,
    usd: f64,
    side: &'static str,
}

/// Where the desk learned of a change.
enum Origin {
    /// two reads of the positions
    Poll,
    /// the fills of the live stream
    Fill {
        time_ms: u64,
        dir: String,
        closed_pnl: f64,
        fills: u32,
    },
}

/// The price a change between two reads is told at when it is not an entry: the mark of the newest
/// read that holds the position.
fn poll_mark(old: Option<&WhalePosition>, new: Option<&WhalePosition>) -> f64 {
    new.or(old)
        .filter(|p| p.szi != 0.0 && p.position_value > 0.0)
        .map(|p| p.position_value / p.szi.abs())
        .or_else(|| new.or(old).map(|p| p.entry_px))
        .unwrap_or(0.0)
}

/// The change from `before` to `after` if it is news: `mark` prices it, `entry` is the entry price of
/// the position after it (what an opened or flipped position is told at). Dust and rounding are not
/// news.
fn judge(before: f64, after: f64, mark: f64, entry: Option<f64>) -> Option<Judged> {
    let change = classify(before, after, 1e-9)?;
    let px = match (change, entry) {
        (Change::Opened | Change::Flipped, Some(entry)) if entry > 0.0 => entry,
        _ => mark,
    };
    // how much the size changed: for a flip, what was sold plus what was bought
    let delta = (after - before).abs();
    let usd = delta * mark.max(px);
    let small_share = matches!(change, Change::Increased | Change::Reduced)
        && delta < EVENT_MIN_SHARE * before.abs();
    if usd < EVENT_MIN_USD || small_share {
        return None;
    }
    let side = match change {
        Change::Closed if before > 0.0 => "long",
        Change::Closed => "short",
        _ if after > 0.0 => "long",
        _ => "short",
    };
    Some(Judged {
        change,
        px,
        delta,
        usd,
        side,
    })
}

/// The line of an alert: `#3 BobbyBigSize opened LONG BTC 12.4 at 47,100`.
#[allow(clippy::too_many_arguments)]
fn describe(
    rank: usize,
    label: &str,
    coin: &str,
    change: Change,
    side: &str,
    before: f64,
    after: f64,
    px: f64,
) -> String {
    let side_up = side.to_uppercase();
    let head = format!("#{rank} {label}");
    match change {
        Change::Opened => format!(
            "{head} opened {side_up} {coin} {} at {}",
            fmt_size(after.abs()),
            fmt_px(px)
        ),
        Change::Increased => format!(
            "{head} increased {side_up} {coin} by {} to {} near {}",
            fmt_size((after - before).abs()),
            fmt_size(after.abs()),
            fmt_px(px)
        ),
        Change::Reduced => format!(
            "{head} reduced {side_up} {coin} by {} to {} near {}",
            fmt_size((after - before).abs()),
            fmt_size(after.abs()),
            fmt_px(px)
        ),
        Change::Closed => format!(
            "{head} closed {side_up} {coin} {} near {}",
            fmt_size(before.abs()),
            fmt_px(px)
        ),
        Change::Flipped => format!(
            "{head} flipped {coin} from {} to {side_up} {} at {}",
            if before > 0.0 { "LONG" } else { "SHORT" },
            fmt_size(after.abs()),
            fmt_px(px)
        ),
    }
}

/// `47100` -> `47,100`, `0.25` -> `0.25`: digits grouped by thousands, trailing zeros dropped.
fn group_digits(text: &str) -> String {
    let (whole, fraction) = text
        .split_once('.')
        .map_or((text, None), |(w, f)| (w, Some(f)));
    let digits: Vec<char> = whole.chars().collect();
    let mut out = String::new();
    for (i, c) in digits.iter().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(*c);
    }
    match fraction
        .map(|f| f.trim_end_matches('0'))
        .filter(|f| !f.is_empty())
    {
        Some(f) => format!("{out}.{f}"),
        None => out,
    }
}

pub fn fmt_px(px: f64) -> String {
    let decimals = if px >= 1_000.0 {
        1
    } else if px >= 10.0 {
        2
    } else if px >= 1.0 {
        3
    } else {
        5
    };
    group_digits(&format!("{px:.decimals$}"))
}

pub fn fmt_size(size: f64) -> String {
    let decimals = if size >= 1_000.0 { 1 } else { 4 };
    group_digits(&format!("{size:.decimals$}"))
}

#[path = "toptraders_live.rs"]
pub mod live;

#[cfg(test)]
#[path = "toptraders_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "toptraders_live_tests.rs"]
mod live_tests;
