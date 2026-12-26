// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Tilt Guard: the desk's own discipline limits. It follows the account's fills, counts what the
//! day has made or lost after fees and how many trades in a row ended in a loss, and locks new
//! entries when a limit is reached: until the trading day ends after the daily loss limit, for a
//! cooldown after a losing streak. For a while after a losing trade it also holds back an entry
//! much larger than the one that lost (a revenge trade). It only ever stands in the way of new
//! exposure: closing, reduce-only orders, stops and FLATTEN ALL never ask it.
//!
//! Two more limits end the day early: the number of trades opened in it, and a closing time. At the
//! closing time a hard guard has the desk close everything (or only cancel the working orders) and
//! locks new entries until the day ends; a soft one says so.
//!
//! Three modes: off (the default), soft (it warns and shows the lock, nothing is refused) and
//! hard (entries are refused while a lock runs). A hard lock cannot be lifted from the desk:
//! while it runs the settings can be tightened, not loosened.
//!
//! A trade here is one market's position from flat back to flat (or to the other side). Its
//! result is what the exchange reported as realized on its fills minus their fees.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const SCHEMA: u32 = 1;

const DAY_MS: u64 = 86_400_000;
const HOUR_MS: u64 = 3_600_000;
const MINUTE_MS: u64 = 60_000;
/// A position smaller than this share of its peak is flat (float dust of partial fills).
const FLAT_EPS: f64 = 1e-9;

pub const MAX_LOSS_USD: f64 = 10_000_000.0;
pub const MAX_STREAK: u32 = 50;
pub const MAX_MINUTES: u32 = 1_440;
pub const MAX_MULTIPLIER: f64 = 20.0;
pub const MAX_TRADES: u32 = 1_000;
/// The desk acts on the closing time only this long after it: one that was not running then does
/// not close anything when it starts hours later, it only keeps new entries out.
const CLOSING_WINDOW_MS: u64 = 5 * MINUTE_MS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TiltMode {
    #[default]
    Off,
    /// warns, refuses nothing
    Soft,
    /// refuses new entries while a lock runs
    Hard,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct TiltConfig {
    pub mode: TiltMode,
    /// the day's loss after fees that locks new entries until the day ends, USD
    pub daily_max_loss_usd: Option<f64>,
    /// the same as a share of the account value at the day's start, percent
    pub daily_max_loss_pct: Option<f64>,
    /// this many losing trades in a row start the cooldown
    pub max_consecutive_losses: Option<u32>,
    /// after a losing trade an entry may be at most this many times its size
    pub revenge_multiplier: Option<f64>,
    /// how long after a losing trade the size limit holds, minutes
    pub revenge_window_min: u32,
    /// how long a losing streak locks new entries, minutes
    pub cooldown_min: u32,
    /// the hour (UTC) the trading day starts
    pub day_start_utc_hour: u8,
    /// this many trades opened in a day lock new entries until it ends
    pub max_trades_day: Option<u32>,
    /// the minute of the day (UTC) the desk closes for the day
    pub close_at_utc_min: Option<u32>,
    /// what the closing time does: close the positions too, or only cancel the working orders
    pub close_positions: bool,
}

impl Default for TiltConfig {
    fn default() -> Self {
        TiltConfig {
            mode: TiltMode::Off,
            daily_max_loss_usd: None,
            daily_max_loss_pct: None,
            max_consecutive_losses: None,
            revenge_multiplier: None,
            revenge_window_min: 30,
            cooldown_min: 30,
            day_start_utc_hour: 0,
            max_trades_day: None,
            close_at_utc_min: None,
            close_positions: true,
        }
    }
}

impl TiltConfig {
    /// The settings as given, or which one is out of range.
    pub fn checked(self) -> Result<TiltConfig, String> {
        if let Some(usd) = self.daily_max_loss_usd {
            if !(usd.is_finite() && (1.0..=MAX_LOSS_USD).contains(&usd)) {
                return Err(format!(
                    "the daily loss limit is between $1 and ${MAX_LOSS_USD:.0}"
                ));
            }
        }
        if let Some(pct) = self.daily_max_loss_pct {
            if !(pct.is_finite() && (0.1..=100.0).contains(&pct)) {
                return Err("the daily loss limit in percent is between 0.1 and 100".into());
            }
        }
        if let Some(streak) = self.max_consecutive_losses {
            if !(1..=MAX_STREAK).contains(&streak) {
                return Err(format!(
                    "the losing streak limit is between 1 and {MAX_STREAK} trades"
                ));
            }
        }
        if let Some(multiplier) = self.revenge_multiplier {
            if !(multiplier.is_finite() && (1.0..=MAX_MULTIPLIER).contains(&multiplier)) {
                return Err(format!(
                    "the size multiplier after a loss is between 1 and {MAX_MULTIPLIER:.0}"
                ));
            }
        }
        if !(1..=MAX_MINUTES).contains(&self.revenge_window_min) {
            return Err(format!(
                "the size limit after a loss holds for 1 to {MAX_MINUTES} minutes"
            ));
        }
        if !(1..=MAX_MINUTES).contains(&self.cooldown_min) {
            return Err(format!(
                "the cooldown is between 1 and {MAX_MINUTES} minutes"
            ));
        }
        if self.day_start_utc_hour > 23 {
            return Err("the day starts at an hour between 0 and 23 (UTC)".into());
        }
        if let Some(trades) = self.max_trades_day {
            if !(1..=MAX_TRADES).contains(&trades) {
                return Err(format!(
                    "the limit of trades a day is between 1 and {MAX_TRADES}"
                ));
            }
        }
        if let Some(minute) = self.close_at_utc_min {
            if minute >= 1_440 {
                return Err("the closing time is between 00:00 and 23:59 (UTC)".into());
            }
            if minute == u32::from(self.day_start_utc_hour) * 60 {
                return Err("the closing time is the moment the day starts: choose another".into());
            }
        }
        Ok(self)
    }

    /// What `next` would loosen compared with these settings, in words; `None` when it only
    /// tightens them (or changes nothing).
    pub fn loosened_by(&self, next: &TiltConfig) -> Option<&'static str> {
        fn raised(old: Option<f64>, new: Option<f64>) -> bool {
            match (old, new) {
                (Some(old), Some(new)) => new > old,
                (Some(_), None) => true,
                _ => false,
            }
        }
        if self.mode == TiltMode::Hard && next.mode != TiltMode::Hard {
            return Some("the mode");
        }
        if raised(self.daily_max_loss_usd, next.daily_max_loss_usd) {
            return Some("the daily loss limit");
        }
        if raised(self.daily_max_loss_pct, next.daily_max_loss_pct) {
            return Some("the daily loss limit in percent");
        }
        if raised(
            self.max_consecutive_losses.map(f64::from),
            next.max_consecutive_losses.map(f64::from),
        ) {
            return Some("the losing streak limit");
        }
        if raised(self.revenge_multiplier, next.revenge_multiplier) {
            return Some("the size multiplier after a loss");
        }
        if next.revenge_window_min < self.revenge_window_min {
            return Some("the window of the size limit");
        }
        if next.cooldown_min < self.cooldown_min {
            return Some("the cooldown");
        }
        if next.day_start_utc_hour != self.day_start_utc_hour {
            return Some("the hour the day starts");
        }
        if raised(
            self.max_trades_day.map(f64::from),
            next.max_trades_day.map(f64::from),
        ) {
            return Some("the limit of trades a day");
        }
        if self.close_at_utc_min.is_some()
            && (next.close_at_utc_min != self.close_at_utc_min
                || (self.close_positions && !next.close_positions))
        {
            return Some("the closing time");
        }
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LockKind {
    DailyLoss,
    LossStreak,
    TradeCount,
    ClosingTime,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Lock {
    pub kind: LockKind,
    pub reason: String,
    pub since_ms: u64,
    pub until_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LastLoss {
    pub t_ms: u64,
    pub coin: String,
    /// the largest the losing position was, USD
    pub notional_usd: f64,
    pub net_usd: f64,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
struct OpenTrade {
    /// signed: positive long
    size: f64,
    /// realized minus fees so far
    net_usd: f64,
    peak_usd: f64,
    peak_size: f64,
}

/// What the guard remembers between starts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct TiltState {
    /// the trading day the figures below belong to (days since the epoch, shifted by the start hour)
    day: u64,
    day_net_usd: f64,
    day_start_equity: Option<f64>,
    day_trades: u32,
    day_wins: u32,
    day_losses: u32,
    /// trades opened in the day, the ones still open among them
    day_opened: u32,
    /// the trading day whose closing time has been dealt with
    closed_day: Option<u64>,
    /// it was reached under these settings: new entries are out until the day ends
    closing_holds: bool,
    /// losing trades in a row
    streak: u32,
    last_loss: Option<LastLoss>,
    lock: Option<Lock>,
    open: HashMap<String, OpenTrade>,
    /// entries held back since the lock began (or since the last loss, for the size limit)
    blocked: u32,
    last_block: Option<String>,
    /// the desk has had a fill since the guard began to remember it (see [`Tilt::new_account`])
    traded: bool,
}

/// One fill of the account.
#[derive(Debug, Clone)]
pub struct TiltFill<'a> {
    pub coin: &'a str,
    pub is_buy: bool,
    pub sz: f64,
    pub px: f64,
    /// what the exchange (or the paper book) says the fill realized, before fees
    pub realized: Option<f64>,
    pub fees: f64,
    pub t_ms: u64,
}

/// What happened, for the desk to say aloud.
#[derive(Debug, Clone, PartialEq)]
pub enum TiltEvent {
    Locked(Lock),
    Unlocked(LockKind),
    DayRolled,
    /// The closing time has come: a hard guard has the desk act, a soft one says so.
    ClosingTime {
        positions: bool,
        /// the desk was not running then: nothing is closed, new entries stay out
        late: bool,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum Verdict {
    Allow,
    /// soft mode: the entry goes out, the desk warns
    Warn(String),
    /// hard mode: the entry is refused
    Refuse(String),
}

#[derive(Debug, Clone, Serialize)]
pub struct DayView {
    pub start_ms: u64,
    pub ends_ms: u64,
    pub net_usd: f64,
    /// the limit in force: the smaller of the dollar limit and the percent of the start equity
    pub limit_usd: Option<f64>,
    pub start_equity: Option<f64>,
    pub trades: u32,
    pub wins: u32,
    pub losses: u32,
    /// opened in the day, and the most of them
    pub opened: u32,
    pub max_trades: Option<u32>,
    /// when the desk closes for the day
    pub closes_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StreakView {
    pub losses: u32,
    pub max: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RevengeView {
    pub active: bool,
    pub until_ms: Option<u64>,
    /// the size of the trade that lost, USD
    pub base_usd: Option<f64>,
    pub max_entry_usd: Option<f64>,
    pub coin: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LockView {
    pub kind: LockKind,
    pub reason: String,
    pub since_ms: u64,
    pub until_ms: u64,
    pub left_ms: u64,
    /// hard: new entries are refused; soft: the desk only warns
    pub enforced: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct TiltView {
    pub schema_version: u32,
    pub mode: TiltMode,
    pub config: TiltConfig,
    pub day: DayView,
    pub streak: StreakView,
    pub revenge: RevengeView,
    pub lock: Option<LockView>,
    pub blocked: u32,
    pub last_block: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Tilt {
    config: TiltConfig,
    state: TiltState,
    dirty: bool,
}

/// `90_000` -> "1:30", `3_725_000` -> "1:02:05".
pub fn clock(ms: u64) -> String {
    let s = ms.div_ceil(1_000);
    let (h, m, s) = (s / 3_600, s / 60 % 60, s % 60);
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m}:{s:02}")
    }
}

impl Tilt {
    pub fn new(config: TiltConfig, state: TiltState) -> Self {
        Tilt {
            config: config.checked().unwrap_or_default(),
            state,
            dirty: false,
        }
    }

    pub fn config(&self) -> &TiltConfig {
        &self.config
    }

    pub fn state(&self) -> &TiltState {
        &self.state
    }

    /// True once since the last call when something worth saving changed.
    pub fn take_dirty(&mut self) -> bool {
        std::mem::take(&mut self.dirty)
    }

    /// The account the figures were counted on is gone and a new one takes its place: a PAPER
    /// desk begins every start on a fresh account, with no position and no order of the one
    /// before. What was the account's goes with it: the day's result, the day's trades, the ones
    /// still open, the equity the day began at. What is the person's stays: a running lock (a
    /// restart does not lift it), the losses in a row, the size limit after a loss. Says whether
    /// the desk had traded before.
    pub fn new_account(&mut self) -> bool {
        let state = &mut self.state;
        let had = state.traded
            || state.day_trades > 0
            || state.day_opened > 0
            || state.day_net_usd != 0.0
            || !state.open.is_empty();
        state.day_net_usd = 0.0;
        state.day_start_equity = None;
        state.day_trades = 0;
        state.day_wins = 0;
        state.day_losses = 0;
        state.day_opened = 0;
        state.open.clear();
        // from here on every start of this desk says that earlier trades are in Review
        state.traded = had;
        self.dirty = true;
        had
    }

    fn day_of(&self, now: u64) -> u64 {
        now.saturating_sub(self.config.day_start_utc_hour as u64 * HOUR_MS) / DAY_MS
    }

    fn day_start(&self, day: u64) -> u64 {
        day * DAY_MS + self.config.day_start_utc_hour as u64 * HOUR_MS
    }

    /// The closing time of a trading day.
    fn closes_at(&self, day: u64) -> Option<u64> {
        let minute = u64::from(self.config.close_at_utc_min?);
        let start = u64::from(self.config.day_start_utc_hour) * 60;
        let after = (minute + 1_440 - start) % 1_440;
        Some(self.day_start(day) + after * MINUTE_MS)
    }

    /// A new day's figures.
    fn begin_day(&mut self, day: u64) {
        self.state.day = day;
        self.state.day_net_usd = 0.0;
        self.state.day_start_equity = None;
        self.state.day_trades = 0;
        self.state.day_wins = 0;
        self.state.day_losses = 0;
        self.state.day_opened = 0;
        self.state.closing_holds = false;
    }

    /// Whether the closing time of this day has just been reached.
    fn closing(&mut self, now: u64) -> Option<TiltEvent> {
        let closes = self.closes_at(self.state.day)?;
        if now < closes || self.state.closed_day == Some(self.state.day) {
            return None;
        }
        self.state.closed_day = Some(self.state.day);
        self.state.closing_holds = true;
        self.dirty = true;
        Some(TiltEvent::ClosingTime {
            positions: self.config.close_positions,
            late: now >= closes + CLOSING_WINDOW_MS,
        })
    }

    /// The daily limit in force, USD (positive).
    fn daily_limit(&self) -> Option<f64> {
        let pct = match (self.config.daily_max_loss_pct, self.state.day_start_equity) {
            (Some(pct), Some(equity)) if equity > 0.0 => Some(equity * pct / 100.0),
            _ => None,
        };
        match (self.config.daily_max_loss_usd, pct) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        }
    }

    fn lock_active(&self, now: u64) -> Option<&Lock> {
        self.state.lock.as_ref().filter(|l| now < l.until_ms)
    }

    /// New settings. While a hard lock runs they may only tighten.
    pub fn set_config(&mut self, next: TiltConfig, now: u64) -> Result<Vec<TiltEvent>, String> {
        let next = next.checked()?;
        let mut held = false;
        if self.config.mode == TiltMode::Hard {
            if let Some(lock) = self.lock_active(now) {
                if let Some(what) = self.config.loosened_by(&next) {
                    return Err(format!(
                        "Tilt Guard is locked for {} more: {what} can be tightened, not loosened, until the lock ends",
                        clock(lock.until_ms - now)
                    ));
                }
                held = true;
            }
        }
        // A lock that no hard guard holds (a soft one, or one that has run out) belonged to the
        // settings it was made under: under the new ones it is judged again from the figures,
        // so a limit that is gone leaves no lock behind and a hard guard switched on never
        // enforces a soft guard's lock it would not have made itself.
        let before = if held { None } else { self.state.lock.take() };
        let hour_changed = next.day_start_utc_hour != self.config.day_start_utc_hour;
        let closing_changed = next.close_at_utc_min != self.config.close_at_utc_min;
        let was_off = self.config.mode == TiltMode::Off;
        self.config = next;
        if hour_changed {
            // the day's figures belong to the day as it was counted: start over
            self.begin_day(self.day_of(now));
        }
        if hour_changed || closing_changed || was_off {
            // a closing time that had passed when it was set counts from the next day
            let day = self.day_of(now);
            let passed = self.closes_at(day).is_some_and(|at| now >= at);
            self.state.closed_day = passed.then_some(day);
            self.state.closing_holds = false;
        }
        self.dirty = true;
        if self.config.mode == TiltMode::Off {
            // nothing is watched for a lock while off; the day's figures go on counting
            return Ok(before
                .filter(|lock| now < lock.until_ms)
                .map(|lock| vec![TiltEvent::Unlocked(lock.kind)])
                .unwrap_or_default());
        }
        let mut events = self.evaluate(now);
        if let Some(before) = before.filter(|lock| now < lock.until_ms) {
            match self.state.lock.as_mut() {
                // the same limit still holds: the lock goes on from when it began, it is not
                // announced a second time
                Some(lock) if lock.kind == before.kind => {
                    if lock.kind == LockKind::LossStreak {
                        lock.until_ms =
                            before.since_ms + self.config.cooldown_min as u64 * MINUTE_MS;
                    }
                    lock.since_ms = before.since_ms;
                    if lock.until_ms > now {
                        events.retain(|event| !matches!(event, TiltEvent::Locked(_)));
                    } else {
                        // the shorter cooldown has already passed
                        self.state.lock = None;
                        self.state.streak = 0;
                        events.clear();
                        events.push(TiltEvent::Unlocked(before.kind));
                    }
                }
                Some(_) => {}
                None => events.push(TiltEvent::Unlocked(before.kind)),
            }
        }
        Ok(events)
    }

    /// Once a tick: the day rolls, a lock ends, the day's first account value is kept.
    pub fn on_tick(&mut self, now: u64, equity: Option<f64>) -> Vec<TiltEvent> {
        let mut events = self.roll(now, equity);
        if self.config.mode != TiltMode::Off {
            if let Some(event) = self.closing(now) {
                events.push(event);
                events.extend(self.evaluate(now));
            }
        }
        events
    }

    /// The tick without the closing time: a fill never has the desk close its positions.
    fn roll(&mut self, now: u64, equity: Option<f64>) -> Vec<TiltEvent> {
        let mut events = Vec::new();
        let day = self.day_of(now);
        if day != self.state.day {
            let first = self.state.day == 0 && self.state.day_trades == 0;
            self.begin_day(day);
            self.dirty = true;
            if !first {
                events.push(TiltEvent::DayRolled);
            }
        }
        if self.state.day_start_equity.is_none() {
            if let Some(equity) = equity.filter(|e| e.is_finite() && *e > 0.0) {
                self.state.day_start_equity = Some(equity);
                self.dirty = true;
            }
        }
        if let Some(lock) = &self.state.lock {
            if now >= lock.until_ms {
                let kind = lock.kind;
                self.state.lock = None;
                self.state.blocked = 0;
                self.state.last_block = None;
                // the streak that tripped is spent: counting starts over
                if kind == LockKind::LossStreak {
                    self.state.streak = 0;
                }
                self.dirty = true;
                events.push(TiltEvent::Unlocked(kind));
            }
        }
        if self.config.mode != TiltMode::Off {
            events.extend(self.evaluate(now));
        }
        events
    }

    /// Checks the limits and starts a lock when one is reached.
    fn evaluate(&mut self, now: u64) -> Vec<TiltEvent> {
        if self.config.mode == TiltMode::Off {
            return Vec::new();
        }
        let mut wanted: Option<Lock> = None;
        if let Some(limit) = self.daily_limit() {
            if self.state.day_net_usd <= -limit {
                wanted = Some(Lock {
                    kind: LockKind::DailyLoss,
                    reason: format!(
                        "the day is down ${:.2}, at the daily loss limit of ${limit:.2}",
                        -self.state.day_net_usd
                    ),
                    since_ms: now,
                    until_ms: self.day_start(self.state.day + 1),
                });
            }
        }
        if wanted.is_none() {
            if let Some(max) = self.config.max_consecutive_losses {
                if self.state.streak >= max {
                    wanted = Some(Lock {
                        kind: LockKind::LossStreak,
                        reason: if self.state.streak == 1 {
                            "1 losing trade in a row".to_string()
                        } else {
                            format!("{} losing trades in a row", self.state.streak)
                        },
                        since_ms: now,
                        until_ms: now + self.config.cooldown_min as u64 * MINUTE_MS,
                    });
                }
            }
        }
        // these two hold until the day ends, a streak's cooldown within it does not stand for them
        let for_the_day = |kind, reason| Lock {
            kind,
            reason,
            since_ms: now,
            until_ms: self.day_start(self.state.day + 1),
        };
        if wanted
            .as_ref()
            .is_none_or(|w| w.kind != LockKind::DailyLoss)
        {
            if self.state.closing_holds {
                wanted = Some(for_the_day(
                    LockKind::ClosingTime,
                    "the closing time of the day has passed".into(),
                ));
            } else if let Some(max) = self.config.max_trades_day {
                if self.state.day_opened >= max {
                    let trades = if max == 1 { "trade" } else { "trades" };
                    wanted = Some(for_the_day(
                        LockKind::TradeCount,
                        format!(
                            "{} {trades} opened today, the limit is {max}",
                            self.state.day_opened
                        ),
                    ));
                }
            }
        }
        let Some(lock) = wanted else {
            return Vec::new();
        };
        match &self.state.lock {
            // a lock of the same kind runs: it is not started again
            Some(current) if now < current.until_ms && current.kind == lock.kind => Vec::new(),
            // a streak's cooldown does not shorten the day's lock
            Some(current) if now < current.until_ms && current.until_ms >= lock.until_ms => {
                Vec::new()
            }
            _ => {
                self.state.lock = Some(lock.clone());
                self.state.blocked = 0;
                self.state.last_block = None;
                self.dirty = true;
                vec![TiltEvent::Locked(lock)]
            }
        }
    }

    pub fn on_fill(&mut self, fill: &TiltFill, now: u64) -> Vec<TiltEvent> {
        if !(fill.sz.is_finite() && fill.sz > 0.0 && fill.px.is_finite() && fill.px > 0.0) {
            return Vec::new();
        }
        let mut events = self.roll(now, None);
        let fees = if fill.fees.is_finite() {
            fill.fees
        } else {
            0.0
        };
        let realized = fill.realized.filter(|r| r.is_finite()).unwrap_or(0.0);
        let net = realized - fees;
        self.state.day_net_usd += net;
        self.state.traded = true;
        self.dirty = true;

        let signed = if fill.is_buy { fill.sz } else { -fill.sz };
        let trade = self.state.open.entry(fill.coin.to_string()).or_default();
        let before = trade.size;
        let after = before + signed;
        trade.net_usd += net;
        let flat = |size: f64, peak: f64| size.abs() <= FLAT_EPS * peak.max(1.0);
        let closes =
            before != 0.0 && (flat(after, trade.peak_size) || before.signum() != after.signum());
        if closes {
            let done = std::mem::take(trade);
            let opens_other_side = !flat(after, done.peak_size);
            if opens_other_side {
                // the rest of the fill opened the other side: a new trade
                *trade = OpenTrade {
                    size: after,
                    net_usd: 0.0,
                    peak_usd: after.abs() * fill.px,
                    peak_size: after.abs(),
                };
            } else {
                self.state.open.remove(fill.coin);
            }
            self.state.day_opened += u32::from(opens_other_side);
            self.close_trade(fill.coin, &done, fill.t_ms.max(1));
        } else {
            self.state.day_opened += u32::from(before == 0.0);
            trade.size = after;
            trade.peak_size = trade.peak_size.max(after.abs());
            trade.peak_usd = trade.peak_usd.max(after.abs() * fill.px);
        }
        events.extend(self.evaluate(now));
        events
    }

    fn close_trade(&mut self, coin: &str, trade: &OpenTrade, t_ms: u64) {
        self.state.day_trades += 1;
        if trade.net_usd < 0.0 {
            self.state.day_losses += 1;
            self.state.streak += 1;
            self.state.last_loss = Some(LastLoss {
                t_ms,
                coin: coin.to_string(),
                notional_usd: trade.peak_usd,
                net_usd: trade.net_usd,
            });
        } else if trade.net_usd > 0.0 {
            self.state.day_wins += 1;
            self.state.streak = 0;
        }
    }

    /// The size limit after a loss, when it holds: (the largest entry allowed, until when).
    fn revenge_cap(&self, now: u64) -> Option<(f64, u64, &LastLoss)> {
        let multiplier = self.config.revenge_multiplier?;
        let loss = self.state.last_loss.as_ref()?;
        let until = loss.t_ms + self.config.revenge_window_min as u64 * MINUTE_MS;
        (now < until && loss.notional_usd > 0.0).then_some((
            loss.notional_usd * multiplier,
            until,
            loss,
        ))
    }

    /// A new entry of `notional_usd` (when the caller knows it) asks to go out.
    pub fn check_entry(&mut self, notional_usd: Option<f64>, now: u64) -> Verdict {
        self.check_entry_beside(notional_usd, false, &[], now)
    }

    /// The same, with the entries that wait already. `opens`: this entry is on a market where nothing is held, so it
    /// would open a trade of its own. `waiting`: the other markets where an order that opens rests and nothing is held;
    /// each of them is a trade of the day once it fills. The day's trades are counted when they open, so without this
    /// two entries placed while one trade was left both went out, and both filled.
    pub fn check_entry_beside(
        &mut self,
        notional_usd: Option<f64>,
        opens: bool,
        waiting: &[String],
        now: u64,
    ) -> Verdict {
        self.check_entries_beside(notional_usd, usize::from(opens), waiting, now)
    }

    /// The same for one press that opens on several markets at once (a basket, a pair). `opens`: how many of its
    /// markets hold nothing; each of them is a trade of the day when it fills. Asked as one entry, a basket of five
    /// markets went out whole with one trade left, and the day had five trades more.
    pub fn check_entries_beside(
        &mut self,
        notional_usd: Option<f64>,
        opens: usize,
        waiting: &[String],
        now: u64,
    ) -> Verdict {
        let held_back = self
            .held_back(notional_usd, now)
            .or_else(|| self.spoken_for(opens, waiting));
        let Some(message) = held_back else {
            return Verdict::Allow;
        };
        if self.config.mode == TiltMode::Soft {
            return Verdict::Warn(message);
        }
        self.state.blocked = self.state.blocked.saturating_add(1);
        self.state.last_block = Some(message.clone());
        self.dirty = true;
        Verdict::Refuse(message)
    }

    /// Whether a hard guard would refuse an entry of this worth now. Nothing is counted: it is asked for an order
    /// that takes exposure off, and answers whether that order has to go out reduce-only.
    pub fn would_refuse(&self, notional_usd: Option<f64>, now: u64) -> bool {
        self.config.mode == TiltMode::Hard && self.held_back(notional_usd, now).is_some()
    }

    /// The trades that are left today are spoken for by the entries that wait, or are fewer than this press opens.
    fn spoken_for(&self, opens: usize, waiting: &[String]) -> Option<String> {
        if opens == 0 || self.config.mode == TiltMode::Off {
            return None;
        }
        let max = self.config.max_trades_day?;
        let left = max.saturating_sub(self.state.day_opened);
        if left == 0 || waiting.len() + opens <= left as usize {
            return None;
        }
        let trades = if left == 1 {
            "1 more trade".to_string()
        } else {
            format!("{left} more trades")
        };
        if opens == 1 {
            return Some(format!(
                "Tilt Guard: {trades} may be opened today (the limit is {max}), and an order that opens waits on {} already: it is a trade of the day when it fills. Cancel it, or wait for it, before another entry",
                waiting.join(", ")
            ));
        }
        let beside = if waiting.is_empty() {
            String::new()
        } else {
            format!(
                ", and an order that opens waits on {} already",
                waiting.join(", ")
            )
        };
        Some(format!(
            "Tilt Guard: {trades} may be opened today (the limit is {max}), and this order opens {opens}: one on each market where nothing is held{beside}. Take markets out of it, or send them one at a time"
        ))
    }

    /// Why an entry is held back now, whatever the mode does about it.
    fn held_back(&self, notional_usd: Option<f64>, now: u64) -> Option<String> {
        if self.config.mode == TiltMode::Off {
            return None;
        }
        if let Some(lock) = self.lock_active(now) {
            return Some(format!(
                "Tilt Guard: new entries are locked for {} more ({}). Closing positions, reduce-only orders and FLATTEN ALL stay available",
                clock(lock.until_ms - now),
                lock.reason
            ));
        }
        if let Some((cap, until, loss)) = self.revenge_cap(now) {
            // an entry nobody can tell the worth of is not within a size limit
            let entry = match notional_usd.filter(|n| n.is_finite()) {
                Some(notional) if notional <= cap + 1e-9 => None,
                Some(notional) => Some(format!("this entry is ${notional:.2}, above")),
                None => Some("what this entry is worth cannot be told yet (no price of the market), and nothing goes out above".to_string()),
            };
            return entry.map(|entry| {
                format!(
                    "Tilt Guard: {entry} ${cap:.2} - {}x the ${:.2} trade on {} that just lost. Larger sizes are held back for {} more",
                    self.config.revenge_multiplier.unwrap_or(1.0),
                    loss.notional_usd,
                    loss.coin,
                    clock(until - now)
                )
            });
        }
        None
    }

    pub fn view(&self, now: u64) -> TiltView {
        let day = self.day_of(now);
        // a view asked before the first tick of a new day shows the new day, empty
        let current = day == self.state.day;
        let revenge = self.revenge_cap(now);
        TiltView {
            schema_version: SCHEMA,
            mode: self.config.mode,
            config: self.config.clone(),
            day: DayView {
                start_ms: self.day_start(day),
                ends_ms: self.day_start(day + 1),
                net_usd: if current { self.state.day_net_usd } else { 0.0 },
                limit_usd: self.daily_limit(),
                start_equity: self.state.day_start_equity.filter(|_| current),
                trades: if current { self.state.day_trades } else { 0 },
                wins: if current { self.state.day_wins } else { 0 },
                losses: if current { self.state.day_losses } else { 0 },
                opened: if current { self.state.day_opened } else { 0 },
                max_trades: self.config.max_trades_day,
                closes_ms: self.closes_at(day),
            },
            streak: StreakView {
                losses: self.state.streak,
                max: self.config.max_consecutive_losses,
            },
            revenge: RevengeView {
                active: revenge.is_some(),
                until_ms: revenge.map(|r| r.1),
                base_usd: revenge.map(|r| r.2.notional_usd),
                max_entry_usd: revenge.map(|r| r.0),
                coin: revenge.map(|r| r.2.coin.clone()),
            },
            lock: self
                .lock_active(now)
                .filter(|_| self.config.mode != TiltMode::Off)
                .map(|lock| LockView {
                    kind: lock.kind,
                    reason: lock.reason.clone(),
                    since_ms: lock.since_ms,
                    until_ms: lock.until_ms,
                    left_ms: lock.until_ms - now,
                    enforced: self.config.mode == TiltMode::Hard,
                }),
            blocked: self.state.blocked,
            last_block: self.state.last_block.clone(),
        }
    }
}

#[cfg(test)]
#[path = "tilt_tests.rs"]
mod tests;
