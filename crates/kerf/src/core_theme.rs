// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The core's side of `kerf-theme.toml` (`theme.rs` holds the file's rules): it looks at the file
//! about once a second, pushes `{"t":"theme", ...}` to the pages when what the file says changed,
//! and answers the desk-page routes of the theme (`api_theme.rs`).
//!
//! The look at the file (two stats, a bounded read, the validation) runs on a blocking thread and
//! comes back as a [`CoreMsg::Theme`]: the core's loop does no disk work for it. A desk that is
//! off screen (muted, another account in front) does not look at all and looks at once when it
//! comes back. Nothing here is reachable from MCP, the automation API or a webhook.

use super::*;

/// What the desk page asks of the theme.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThemeOp {
    /// the theme shown now, its problems and the file's path
    View,
    /// the page changed the file (`POST` / `DELETE /api/theme`): look at it now and answer with
    /// what is shown
    Reload,
}

impl Core {
    /// Called on every tick: starts a look when one is due.
    pub(super) fn theme_tick(&mut self, now: u64) {
        if self.ui_muted {
            return;
        }
        let Some(job) = self.theme.begin(now) else {
            return;
        };
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                let tx = self.tx.clone();
                runtime.spawn_blocking(move || {
                    let _ = tx.send(CoreMsg::Theme(Box::new(job.run(false))));
                });
            }
            // no runtime (a test that drives the core by hand): the look is taken here
            Err(_) => {
                let probe = job.run(false);
                self.on_theme_probe(probe, now);
            }
        }
    }

    /// A look came back: when what is shown changed, every page hears it.
    pub(super) fn on_theme_probe(&mut self, probe: crate::theme::Probe, now: u64) {
        if let Some(message) = self.theme.apply(probe, now) {
            self.push(message);
        }
    }

    /// The theme as a page starting up needs it (right after the hello).
    pub(super) fn push_theme(&self) {
        self.push(self.theme.message());
    }

    pub(super) fn theme_op(&mut self, op: ThemeOp) -> Result<Value, String> {
        if op == ThemeOp::Reload {
            if let Some(message) = self.theme.look_now(now_ms()) {
                self.push(message);
            }
        }
        Ok(self.theme.view())
    }
}
