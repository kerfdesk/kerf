// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The HIP-3 Guard's weekend schedule on the desk: the wall clock that drives it, its lines in the
//! execution log and its alerts. The schedule itself is `hl_engines::hip3_guard::weekend`.
//!
//! Every automatic switch writes one line into the execution log (what switched, why, until
//! when) and raises an info-level alert: a toast without the alarm, because nothing is wrong and
//! no order was touched. A change of the mode or window by the user, and a start inside the
//! window, write the line only: the user is looking at the desk at that moment.

use super::*;
use hl_engines::hip3_guard::weekend::{edit_settings, WeekendNote};
use hl_engines::hip3_guard::GuardProfile;

impl Core {
    /// The wall clock, on every tick: the guard switches between the user's own thresholds and
    /// WEEKEND STRICT at the boundaries of the weekly window, here on the first tick at or after
    /// one (after a sleep as well: the clock is read, never counted).
    pub(super) fn weekend_tick(&mut self, now: u64) {
        let window = self.guard.config().depth_window_pct;
        let Some(switch) = self.guard.on_clock(now) else {
            return;
        };
        // The same as a change of settings by hand: another depth window needs aggregated books
        // that cover it.
        if self.guard.config().depth_window_pct != window {
            self.resubscribe_coarse();
        }
        tracing::info!("HIP-3 Guard: {} - {}", switch.what, switch.until);
        if !switch.at_start {
            self.alert(
                AlertLevel::Info,
                "",
                format!("HIP-3 Guard: {} - {}", switch.what, switch.until),
            );
        }
        self.log_weekend(switch.what, switch.until);
    }

    /// A guard that has not read the wall clock yet (a request between the start and the first
    /// tick) reads it now, by the tick's own path: under the `auto` mode it has nothing else to go
    /// by, and would answer that WEEKEND STRICT is not in force inside the window.
    fn read_the_clock_once(&mut self) {
        if self.guard.weekend_clock_ms().is_none() {
            self.weekend_tick(now_ms());
        }
    }

    fn log_weekend(&mut self, what: String, until: String) {
        self.log_exec("guard", "weekend", "", what, until, true, Timing::default());
    }

    /// New settings of the user's own (thresholds, switches, weekend mode and window). Unusable
    /// ones are refused with the reason and the current ones stay. The answer carries the
    /// settings in force (`config`) and the user's own (`settings`): the caller saves the latter,
    /// so WEEKEND STRICT put in force by the weekend mode never ends up in kerf.toml as the
    /// user's thresholds.
    pub(super) fn set_guard_settings(&mut self, settings: GuardConfig) -> Result<Value, String> {
        self.read_the_clock_once();
        let window = self.guard.config().depth_window_pct;
        let before = self.guard.weekend_view();
        self.guard.try_set_config(settings)?;
        if self.guard.config().depth_window_pct != window {
            self.resubscribe_coarse();
        }
        let weekend = self.guard.weekend_view();
        if let Some(note) = WeekendNote::of_change(&before, &weekend) {
            tracing::info!("HIP-3 Guard: {} - {}", note.what, note.until);
            self.log_weekend(note.what, note.until);
        }
        Ok(json!({
            "ok": true,
            "config": self.guard.config(),
            "settings": self.guard.settings(),
            "weekend": weekend,
        }))
    }

    /// Thresholds and switches sent by a client, put onto the user's own settings (see
    /// `weekend::edit_settings`). Whether WEEKEND STRICT is in force is the guard's own answer,
    /// not a second reading of the clock that can disagree with it (a tick not run yet, a small
    /// backward step the guard does not follow).
    pub(super) fn edit_guard_settings(&mut self, sent: GuardConfig) -> Result<Value, String> {
        self.read_the_clock_once();
        let strict_now = self.guard.weekend_view().strict;
        let next = edit_settings(self.guard.settings(), &sent, strict_now);
        self.set_guard_settings(next)
    }

    /// The Guard's profile in force and its weekend schedule, for the automation API.
    pub(super) fn guard_ext_view(&self) -> Value {
        let weekend = self.guard.weekend_view();
        json!({
            "profile": GuardProfile::matching(self.guard.config()),
            "weekend_mode": weekend.mode,
            "weekend_start": weekend.start,
            "weekend_end": weekend.end,
            "weekend_strict": weekend.strict,
            "next_change_ms": weekend.next_change_ms,
        })
    }
}

#[cfg(test)]
#[path = "core_weekend_tests.rs"]
mod tests;
