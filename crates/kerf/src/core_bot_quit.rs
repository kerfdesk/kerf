// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A clean quit of a LIVE desk (QUIT ENGINE, Ctrl+C, the window closed) and the bots. A bot has no key and its door is
//! closed: nobody could take its orders off after that. So the desk does it on its way out: every order of a bot that
//! could open is canceled, and the exchange is asked whether any is left; its stops and the orders that only close
//! stay, as a person's do. Only then the dead man's switch is taken off. While one such order may still rest, the
//! deadline is left on the exchange: it cancels what KERF could not.

use super::*;

/// How long the engines' cancels are waited for, and the bots' (nobody could cancel their orders after the end).
const ENGINES_WAIT_MS: u64 = 3_000;
const BOTS_WAIT_MS: u64 = 12_000;

impl CoreHandle {
    /// The end of a session: the engines stop, the bots leave, and their cancels are waited for.
    pub(crate) async fn stop_everything(&self) {
        let _ = self.request(ApiRequest::StopAll).await;
        let started = Instant::now();
        let waited = |ms: u64| started.elapsed() >= Duration::from_millis(ms);
        while !waited(BOTS_WAIT_MS) {
            tokio::time::sleep(Duration::from_millis(100)).await;
            let left = self.request(ApiRequest::ActiveCount).await.ok();
            let count = |key: &str| left.as_ref().map_or(1, |v| v[key].as_u64().unwrap_or(0));
            let engines = count("active") > 0 && !waited(ENGINES_WAIT_MS);
            let bots = left.is_some() && count("bots_leaving") > 0;
            if !engines && !bots {
                break;
            }
        }
    }
}

impl Core {
    /// `StopAll`, the last request of a session: the bots leave.
    pub(super) fn bots_quit(&mut self, now: u64) {
        if self.exec_mode != ExecMode::Live {
            // PAPER orders end with the process
            return;
        }
        self.bots.quitting = true;
        self.bot_parked_drop("KERF is closing: this action was not sent");
        let mut bots: Vec<u32> = self.bot_opening_orders().into_iter().collect();
        bots.sort_unstable();
        bots.dedup();
        for bot in bots {
            self.bot_exit_begin(bot, None, Vec::new(), false, true, now);
        }
    }

    /// The bots whose orders are being taken off for the quit: the process waits for them.
    pub(super) fn bots_leaving(&self) -> usize {
        if self.bots.quitting {
            self.bots.exits.len()
        } else {
            0
        }
    }

    /// The bot of every order that can open and rests, or may (sent and not answered, its answer lost): one entry an
    /// order.
    pub(super) fn bot_opening_orders(&self) -> Vec<u32> {
        let resting = self.orders_view();
        let mut out: Vec<u32> = resting
            .iter()
            .filter(|o| !o.reduce_only)
            .filter_map(|o| self.bot_owner(&o.cloid?))
            .collect();
        let doubts = self.bots.doubts.values().filter(|d| !d.reduce_only);
        out.extend(doubts.map(|d| d.bot));
        out.extend(self.bots.opening_in_flight());
        out
    }
}

#[cfg(test)]
#[path = "core_bot_quit_tests.rs"]
mod tests;
