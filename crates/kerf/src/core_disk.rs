// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A disk that takes no more, said once: the desk trades on, and its trades wait in memory for the journal.

use super::*;

/// The trouble is over when nothing failed for this long: a disk that is full to the brim takes a line now and then.
const OVER_AFTER_MS: u64 = 60_000;

/// A file that cannot be written for a moment (a virus scanner holds it, a copy is made of it) is not worth an alert:
/// its records wait and are written. Counted from the start of this failure, not of the first one: two short ones a
/// little apart are two moments. A full disk is said at once.
const SAY_AFTER_MS: u64 = 10_000;

/// The trouble there is, until it is over.
#[derive(Debug, Default)]
pub(super) struct DiskTrouble {
    began_ms: Option<u64>,
    /// since when the journal could not be written without a break
    shut_ms: Option<u64>,
    /// when something could last not be written
    seen_ms: u64,
    /// the alert about market data was raised
    said_data: bool,
    /// the alert about trades was raised
    said_trades: bool,
    /// `Journal::lost` when it began
    lost_before: u64,
}

impl Core {
    /// Once a second: what waits for the disk is tried again, and the person is told once when it begins and once when
    /// it is over.
    pub(super) fn disk_tick(&mut self, now: u64) {
        let (mut waiting, mut lost, mut trouble) = (0, 0, None);
        if let Some(journal) = self.journal.as_mut() {
            journal.retry();
            lost = journal.lost();
            waiting = journal.dropped() - lost;
            trouble = journal.trouble().cloned().filter(|_| waiting > 0);
        }
        if trouble.is_none() {
            self.disk_trouble.shut_ms = None;
        }
        if trouble.is_none() && !self.recorder.disk_full() {
            self.disk_over(now, waiting, lost);
            return;
        }
        let state = &mut self.disk_trouble;
        if state.began_ms.is_none() {
            state.began_ms = Some(now);
            state.lost_before = lost;
        }
        state.seen_ms = now;
        let message = match trouble {
            Some(_) if state.said_trades => return,
            Some(trouble) => {
                let why = if trouble.full {
                    "The disk is full: trades are not being recorded. Free some space".to_string()
                } else if now.saturating_sub(*state.shut_ms.get_or_insert(now)) < SAY_AFTER_MS {
                    return;
                } else {
                    format!(
                        "The trade journal cannot be written ({}): trades are not being recorded. Check its folder",
                        trouble.text
                    )
                };
                state.said_trades = true;
                format!("{why}. KERF keeps them in memory and writes them once it can; quit, or switch the mode or the account, before that and they are lost.")
            }
            None if state.said_data || state.said_trades => return,
            None => {
                state.said_data = true;
                "The disk is full: market data is not being recorded, and the next trades will not be either. Free some space."
                    .to_string()
            }
        };
        self.alert(AlertLevel::Critical, "", message);
    }

    fn disk_over(&mut self, now: u64, waiting: u64, lost: u64) {
        if self.disk_trouble.began_ms.is_none()
            || waiting > 0
            || now.saturating_sub(self.disk_trouble.seen_ms) < OVER_AFTER_MS
        {
            return;
        }
        let was = std::mem::take(&mut self.disk_trouble);
        let gone = lost.saturating_sub(was.lost_before);
        let message = if gone > 0 {
            format!("The trade journal is written again. {gone} of its records are lost: more waited than KERF keeps.")
        } else if was.said_trades {
            "The trade journal is written again: the trades that waited are in it.".to_string()
        } else if was.said_data {
            "There is room on the disk again: market data is recorded.".to_string()
        } else {
            return;
        };
        self.alert(AlertLevel::Info, "", message);
    }
}

#[cfg(test)]
#[path = "core_disk_tests.rs"]
mod tests;
