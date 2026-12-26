// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! WEEKEND STRICT by the calendar.
//!
//! HIP-3 underlyings close for the weekend while their perps keep trading, so the thresholds that
//! fit a weekday are too loose from Friday night to Sunday night. The weekend mode puts the
//! WEEKEND STRICT thresholds over the user's own settings: never (`off`), always (`on`), or inside
//! a weekly window (`auto`).
//!
//! The window runs from a weekday and HH:MM to a weekday and HH:MM, in UTC. There is no time zone
//! and no daylight-saving logic, and exchange holidays are not known: a session that moves by an
//! hour against UTC, or a market closed on a Monday, needs the window edited by hand.
//!
//! The user's own settings are never overwritten by the override. [`Hip3Guard::settings`] returns
//! them and they are what gets saved; [`Hip3Guard::config`] returns what is in force.
//!
//! The guard reads no clock: the host calls [`Hip3Guard::on_clock`] with the wall clock, and the
//! switch happens on the first call at or after a boundary (also after a sleep, however long). A
//! switch is a change of settings like any other: a new depth window starts a new depth baseline,
//! the warm-up is honoured, and the switch alone neither ends a trip nor starts one.
//!
//! A wall clock can step back (a time sync, a correction by hand). A step of less than
//! [`CLOCK_BACK_TOLERANCE_MS`] is ignored until the clock has caught up, so a boundary crossed just
//! before it is not crossed twice. A larger step is a corrected clock and is believed.

use super::{GuardConfig, GuardProfile, Hip3Guard};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

const MINUTE_MS: u64 = 60_000;
const DAY_MINUTES: u16 = 1_440;
const WEEK_MINUTES: u16 = 7 * DAY_MINUTES;
const WEEK_MS: u64 = WEEK_MINUTES as u64 * MINUTE_MS;
/// 1970-01-01 was a Thursday: the epoch lies three days into a week that starts on Monday.
const EPOCH_INTO_WEEK_MS: u64 = 3 * DAY_MINUTES as u64 * MINUTE_MS;

const DAYS: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const DAY_NAMES: [&str; 7] = [
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
];

/// A backward step of the clock smaller than this is not followed (see the module text).
pub const CLOCK_BACK_TOLERANCE_MS: u64 = 5 * MINUTE_MS;

/// When WEEKEND STRICT replaces the user's own thresholds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WeekendMode {
    /// Never: the calendar is ignored.
    #[default]
    Off,
    /// Always, until switched off.
    On,
    /// Inside the weekly window.
    Auto,
}

impl WeekendMode {
    pub fn label(self) -> &'static str {
        match self {
            WeekendMode::Off => "OFF",
            WeekendMode::On => "ON",
            WeekendMode::Auto => "AUTO",
        }
    }
}

/// A minute of the week in UTC, written `Fri 20:45`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WeekTime(u16);

impl WeekTime {
    /// `day` counts from Monday = 0. `None` for a day, hour or minute that does not exist.
    pub const fn new(day: u8, hour: u8, minute: u8) -> Option<WeekTime> {
        if day < 7 && hour < 24 && minute < 60 {
            Some(WeekTime(
                day as u16 * DAY_MINUTES + hour as u16 * 60 + minute as u16,
            ))
        } else {
            None
        }
    }

    /// The minute of the week an instant (ms since the epoch) falls into.
    pub fn at(now_ms: u64) -> WeekTime {
        WeekTime((into_week_ms(now_ms) / MINUTE_MS) as u16)
    }

    /// Monday = 0 ... Sunday = 6.
    pub fn day(self) -> u8 {
        (self.0 / DAY_MINUTES) as u8
    }

    pub fn hour(self) -> u8 {
        (self.0 % DAY_MINUTES / 60) as u8
    }

    pub fn minute(self) -> u8 {
        (self.0 % 60) as u8
    }

    fn into_week_ms(self) -> u64 {
        self.0 as u64 * MINUTE_MS
    }
}

impl std::fmt::Display for WeekTime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} {:02}:{:02}",
            DAYS[self.day() as usize],
            self.hour(),
            self.minute()
        )
    }
}

impl std::str::FromStr for WeekTime {
    type Err = String;

    /// `Fri 20:45`: a weekday (three letters or more of its English name, any case) and a 24-hour
    /// time.
    fn from_str(text: &str) -> Result<Self, String> {
        let parsed = || {
            let mut parts = text.split_whitespace();
            let (day, clock) = (parts.next()?, parts.next()?);
            if parts.next().is_some() {
                return None;
            }
            let day_lower = day.to_ascii_lowercase();
            let day = DAY_NAMES
                .iter()
                .position(|name| day_lower.len() >= 3 && name.starts_with(&day_lower))?;
            let (hour, minute) = clock.split_once(':')?;
            let digits = |part: &str, most: usize| {
                (1..=most).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit())
            };
            if !digits(hour, 2) || !digits(minute, 2) || minute.len() != 2 {
                return None;
            }
            WeekTime::new(day as u8, hour.parse().ok()?, minute.parse().ok()?)
        };
        parsed().ok_or_else(|| {
            let shown: String = text.chars().take(40).collect();
            format!("\"{shown}\" is not a weekday and a UTC time: write it like \"Fri 20:45\" (Mon to Sun, 00:00 to 23:59)")
        })
    }
}

impl Serialize for WeekTime {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for WeekTime {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Text;
        impl serde::de::Visitor<'_> for Text {
            type Value = WeekTime;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a weekday and a UTC time such as \"Fri 20:45\"")
            }

            fn visit_str<E: serde::de::Error>(self, text: &str) -> Result<WeekTime, E> {
                text.parse().map_err(E::custom)
            }
        }
        deserializer.deserialize_str(Text)
    }
}

fn into_week_ms(now_ms: u64) -> u64 {
    (now_ms % WEEK_MS + EPOCH_INTO_WEEK_MS) % WEEK_MS
}

/// The weekly window of the `auto` mode: from `start` (included) to `end` (excluded), in UTC. It
/// may wrap the end of the week (Sunday into Monday). Equal times are no window at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WeekendWindow {
    pub start: WeekTime,
    pub end: WeekTime,
}

impl Default for WeekendWindow {
    /// Friday 20:45 to Sunday 22:15 UTC.
    fn default() -> Self {
        WeekendWindow {
            start: WeekTime(4 * DAY_MINUTES + 20 * 60 + 45),
            end: WeekTime(6 * DAY_MINUTES + 22 * 60 + 15),
        }
    }
}

impl WeekendWindow {
    /// Why this window cannot be used, if it cannot.
    pub fn validate(&self) -> Result<(), String> {
        if self.start == self.end {
            return Err(format!(
                "the weekend window is empty: it starts and ends at {} UTC - set two different times",
                self.start
            ));
        }
        Ok(())
    }

    pub fn length_ms(&self) -> u64 {
        let minutes = (self.end.0 + WEEK_MINUTES - self.start.0) % WEEK_MINUTES;
        minutes as u64 * MINUTE_MS
    }

    /// How far `now_ms` is past the latest start of the window.
    fn since_start_ms(&self, now_ms: u64) -> u64 {
        (into_week_ms(now_ms) + WEEK_MS - self.start.into_week_ms()) % WEEK_MS
    }

    pub fn contains(&self, now_ms: u64) -> bool {
        self.since_start_ms(now_ms) < self.length_ms()
    }

    /// The first instant after `now_ms` at which [`WeekendWindow::contains`] changes: the end of
    /// the window from inside it, its next start from outside.
    pub fn next_change(&self, now_ms: u64) -> u64 {
        let since = self.since_start_ms(now_ms);
        let length = self.length_ms();
        let wait = if since < length {
            length - since
        } else {
            WEEK_MS - since
        };
        now_ms.saturating_add(wait)
    }
}

impl std::fmt::Display for WeekendWindow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} - {} UTC", self.start, self.end)
    }
}

impl GuardConfig {
    pub fn weekend_window(&self) -> WeekendWindow {
        WeekendWindow {
            start: self.weekend_start,
            end: self.weekend_end,
        }
    }

    /// Whether the weekend mode puts WEEKEND STRICT in force at `clock_ms`. Before the first
    /// clock reading (`None`) the `auto` mode has nothing to go by and leaves these settings in
    /// force.
    pub fn weekend_strict(&self, clock_ms: Option<u64>) -> bool {
        match self.weekend_mode {
            WeekendMode::Off => false,
            WeekendMode::On => true,
            WeekendMode::Auto => clock_ms.is_some_and(|now| self.weekend_window().contains(now)),
        }
    }

    /// The settings in force: these, or WEEKEND STRICT's thresholds with these switches.
    pub fn in_force(&self, strict: bool) -> GuardConfig {
        if strict {
            GuardProfile::WeekendStrict.apply(self)
        } else {
            self.clone()
        }
    }

    /// One way to write "WEEKEND STRICT is chosen": the weekend mode `on`. Settings that carry
    /// WEEKEND STRICT's thresholds as the user's own (saved by a version without the weekend
    /// mode, or edited by hand) become `on` over the STANDARD thresholds: the same thresholds stay
    /// in force, and there is something to go back to when the mode is switched off.
    pub fn weekend_normalized(&self) -> GuardConfig {
        if GuardProfile::matching(self) != Some(GuardProfile::WeekendStrict) {
            return self.clone();
        }
        GuardConfig {
            weekend_mode: WeekendMode::On,
            ..GuardProfile::Standard.apply(self)
        }
    }

    /// What the settings are called in a log line.
    fn thresholds_label(&self) -> &'static str {
        GuardProfile::matching(self).map_or("custom thresholds", GuardProfile::label)
    }
}

/// The user's settings as the rules below take them: usable (a value the guard corrected at
/// start is the corrected one here too) and with WEEKEND STRICT written as the mode.
fn own_settings(own: &GuardConfig) -> GuardConfig {
    own.sanitized(&GuardConfig::default())
        .0
        .weekend_normalized()
}

/// The settings after a click on a one-click profile. WEEKEND STRICT is the weekend mode `on`:
/// the user's own thresholds stay as they are underneath. STANDARD and SCALP replace the user's
/// own thresholds; they are in force at once unless the mode is `auto` and the window is open
/// (the override stays until the window ends or the mode changes), and they end the mode `on`.
pub fn choose_profile(own: &GuardConfig, profile: GuardProfile) -> GuardConfig {
    let own = own_settings(own);
    if profile == GuardProfile::WeekendStrict {
        return GuardConfig {
            weekend_mode: WeekendMode::On,
            ..own
        };
    }
    let mut next = profile.apply(&own);
    if next.weekend_mode == WeekendMode::On {
        next.weekend_mode = WeekendMode::Off;
    }
    next
}

/// The settings after new thresholds and switches were sent (`sent`'s weekend mode and window
/// are not looked at: those have their own request). `strict_now`: WEEKEND STRICT is in force by
/// the weekend mode.
///
/// Thresholds other than WEEKEND STRICT's become the user's own, and end the mode `on` (they are
/// in force at once, as before there was a weekend mode); under `auto` they are what applies
/// outside the window. WEEKEND STRICT's thresholds sent back while it is in force (a client that
/// read the settings in force and changed a switch) change the switches only, so the override
/// never ends up saved as the user's own thresholds. Sent while it is not in force, they ask for
/// it: the mode becomes `on`.
pub fn edit_settings(own: &GuardConfig, sent: &GuardConfig, strict_now: bool) -> GuardConfig {
    let own = own_settings(own);
    let asked = GuardConfig {
        weekend_mode: own.weekend_mode,
        weekend_start: own.weekend_start,
        weekend_end: own.weekend_end,
        ..sent.clone()
    };
    if GuardProfile::matching(&asked) == Some(GuardProfile::WeekendStrict) {
        return GuardConfig {
            auto_cancel: sent.auto_cancel,
            protective_mode: sent.protective_mode,
            weekend_mode: if strict_now {
                own.weekend_mode
            } else {
                WeekendMode::On
            },
            ..own
        };
    }
    GuardConfig {
        weekend_mode: match own.weekend_mode {
            WeekendMode::On => WeekendMode::Off,
            mode => mode,
        },
        ..asked
    }
}

/// A change of the weekend mode, of the window, or of both. What is left out stays.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct WeekendEdit {
    pub mode: Option<WeekendMode>,
    pub start: Option<WeekTime>,
    pub end: Option<WeekTime>,
}

impl WeekendEdit {
    /// The settings with this change, unchecked: the guard refuses an empty window when they are
    /// set.
    pub fn onto(&self, own: &GuardConfig) -> GuardConfig {
        let own = own_settings(own);
        GuardConfig {
            weekend_mode: self.mode.unwrap_or(own.weekend_mode),
            weekend_start: self.start.unwrap_or(own.weekend_start),
            weekend_end: self.end.unwrap_or(own.weekend_end),
            ..own
        }
    }

    /// The settings with this change, or why it is refused (an empty window).
    pub fn apply(&self, own: &GuardConfig) -> Result<GuardConfig, String> {
        let next = self.onto(own);
        next.weekend_window().validate()?;
        Ok(next)
    }
}

/// What the guard keeps for the weekend mode between two calls.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct WeekendState {
    /// The clock the schedule is read on: the host's last reading, except that a small backward
    /// step is not followed.
    clock_ms: Option<u64>,
    /// WEEKEND STRICT is in force by the mode.
    strict: bool,
}

impl WeekendState {
    pub(super) fn starting(own: &GuardConfig) -> WeekendState {
        WeekendState {
            clock_ms: None,
            strict: own.weekend_strict(None),
        }
    }

    pub(super) fn strict(&self) -> bool {
        self.strict
    }
}

/// The weekend mode as the desk shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WeekendView {
    pub mode: WeekendMode,
    pub start: WeekTime,
    pub end: WeekTime,
    /// WEEKEND STRICT is in force by the mode: `on`, or `auto` inside the window.
    pub strict: bool,
    /// `auto`: when the thresholds switch next, in ms since the epoch.
    pub next_change_ms: Option<u64>,
    /// The user's own settings: in force whenever WEEKEND STRICT is not.
    pub weekday: GuardConfig,
    /// The one-click profile those match (none = custom thresholds).
    pub weekday_profile: Option<GuardProfile>,
}

/// An automatic switch of the thresholds in force.
#[derive(Debug, Clone, PartialEq)]
pub struct WeekendSwitch {
    /// WEEKEND STRICT is now in force (`false`: the user's own settings are back).
    pub strict: bool,
    /// The first clock reading found the window open (the desk started inside it).
    pub at_start: bool,
    /// When the schedule switches next.
    pub until_ms: u64,
    /// What switched and why, and until when: the two halves of a log line.
    pub what: String,
    pub until: String,
}

/// A change of the weekend mode or window made by the user, as the two halves of a log line.
#[derive(Debug, Clone, PartialEq)]
pub struct WeekendNote {
    pub what: String,
    pub until: String,
}

impl WeekendNote {
    /// The line for a change of settings, if the weekend mode or a window in use changed.
    pub fn of_change(before: &WeekendView, after: &WeekendView) -> Option<WeekendNote> {
        use WeekendMode::{Auto, Off, On};
        let window = |view: &WeekendView| (view.start, view.end);
        let own = after.weekday.thresholds_label();
        let schedule = format!(
            "WEEKEND STRICT every week from {} to {} UTC",
            after.start, after.end
        );
        let scheduled = || match (after.strict, after.next_change_ms) {
            (true, Some(end)) => format!("in force now, until {} UTC", WeekTime::at(end)),
            (false, Some(start)) => format!("starts {} UTC", WeekTime::at(start)),
            _ => "waiting for the first clock reading".to_string(),
        };
        let (what, until) = match (before.mode, after.mode) {
            (Auto, Auto) if window(before) == window(after) => return None,
            (Auto, Auto) => (format!("weekend window changed: {schedule}"), scheduled()),
            (_, Auto) => (format!("weekend AUTO on: {schedule}"), scheduled()),
            (Off, Off) | (On, On) => return None,
            (Auto, Off) => (
                "weekend AUTO off: the calendar is ignored".to_string(),
                format!("{own} in force"),
            ),
            (Auto, On) => (
                "weekend AUTO off: WEEKEND STRICT switched on by hand".to_string(),
                "in force until you switch it off".to_string(),
            ),
            (Off, On) => (
                "WEEKEND STRICT switched on by hand".to_string(),
                "in force until you switch it off".to_string(),
            ),
            (On, Off) => (
                "WEEKEND STRICT switched off".to_string(),
                format!("{own} in force"),
            ),
        };
        Some(WeekendNote { what, until })
    }
}

impl Hip3Guard {
    /// The user's own settings, with the weekend mode and window: what a host saves. They are in
    /// force ([`Hip3Guard::config`]) whenever WEEKEND STRICT is not put over them by the mode.
    pub fn settings(&self) -> &GuardConfig {
        &self.own
    }

    /// The clock the weekend schedule is read on (see the module text), once there is a reading.
    pub fn weekend_clock_ms(&self) -> Option<u64> {
        self.weekend.clock_ms
    }

    pub fn weekend_view(&self) -> WeekendView {
        let own = &self.own;
        WeekendView {
            mode: own.weekend_mode,
            start: own.weekend_start,
            end: own.weekend_end,
            strict: self.weekend.strict,
            next_change_ms: self
                .weekend
                .clock_ms
                .filter(|_| own.weekend_mode == WeekendMode::Auto)
                .map(|now| own.weekend_window().next_change(now)),
            weekday: own.clone(),
            weekday_profile: GuardProfile::matching(own),
        }
    }

    /// The user's own settings change (already checked): what is in force follows.
    pub(super) fn adopt(&mut self, own: GuardConfig) {
        let before = self.weekend_view();
        self.own = own;
        self.weekend.strict = self.own.weekend_strict(self.weekend.clock_ms);
        let in_force = self.own.in_force(self.weekend.strict);
        self.apply_config(in_force);
        if let Some(note) = WeekendNote::of_change(&before, &self.weekend_view()) {
            let at = self.weekend.clock_ms.unwrap_or(self.last_now_ms);
            Self::log(
                &mut self.events,
                at,
                "weekend",
                format!("{} - {}", note.what, note.until),
            );
        }
    }

    /// Wall-clock reading (ms since the epoch, UTC), as often as the host ticks. Under the `auto`
    /// mode the thresholds in force switch on the first reading at or after a boundary of the
    /// window; the switch is returned once, for the host's log. Nothing is evaluated here: the
    /// next reading of each sensor is judged by the thresholds then in force.
    pub fn on_clock(&mut self, now_ms: u64) -> Option<WeekendSwitch> {
        let first = self.weekend.clock_ms.is_none();
        let back_ms = self
            .weekend
            .clock_ms
            .map_or(0, |seen| seen.saturating_sub(now_ms));
        if back_ms > 0 && back_ms < CLOCK_BACK_TOLERANCE_MS {
            return None;
        }
        self.weekend.clock_ms = Some(now_ms);
        let strict = self.own.weekend_strict(Some(now_ms));
        if strict == self.weekend.strict {
            return None;
        }
        self.weekend.strict = strict;
        let in_force = self.own.in_force(strict);
        self.apply_config(in_force);
        let window = self.own.weekend_window();
        let until_ms = window.next_change(now_ms);
        let (what, until) = if strict {
            let why = if first {
                "the desk started inside the weekend window"
            } else if back_ms > 0 {
                "the clock moved back into the weekend window"
            } else {
                "the weekend window opened"
            };
            (
                format!("WEEKEND STRICT in force: {why} ({window})"),
                format!("until {} UTC", WeekTime::at(until_ms)),
            )
        } else {
            let why = if back_ms > 0 {
                "the clock moved back out of the weekend window"
            } else {
                "the weekend window closed"
            };
            (
                format!(
                    "{} back in force: {why} ({window})",
                    self.own.thresholds_label()
                ),
                format!("WEEKEND STRICT again {} UTC", WeekTime::at(until_ms)),
            )
        };
        Self::log(
            &mut self.events,
            now_ms,
            "weekend",
            format!("{what} - {until}"),
        );
        Some(WeekendSwitch {
            strict,
            at_start: first,
            until_ms,
            what,
            until,
        })
    }
}

#[cfg(test)]
#[path = "hip3_weekend_tests.rs"]
mod tests;
