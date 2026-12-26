// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Keep Awake: while it is on, the computer does not go to sleep under a running desk (and the
//! screen stays on when asked). Off by default; the setting is kept in kerf.toml.
//!
//! * Windows: a thread of its own holds `SetThreadExecutionState(ES_CONTINUOUS |
//!   ES_SYSTEM_REQUIRED [| ES_DISPLAY_REQUIRED])` for as long as it runs; the request belongs to
//!   that thread and ends with it;
//! * macOS: `caffeinate -i [-d] -w <pid>`, which holds an IOPMAssertion for this process and lets
//!   go when the desk exits, whatever way it exits;
//! * Linux: `systemd-inhibit --what=sleep[:idle]`, an inhibitor lock taken over logind's D-Bus
//!   for as long as its child runs.
//!
//! Turning it off (or quitting) lets the system sleep again.

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
pub struct KeepAwakeView {
    pub on: bool,
    pub display: bool,
    /// the system was asked and agreed
    pub active: bool,
    pub method: Option<&'static str>,
    pub error: Option<String>,
}

/// What holds the computer awake.
enum Holder {
    #[cfg(windows)]
    Thread {
        stop: std::sync::mpsc::Sender<()>,
        handle: Option<std::thread::JoinHandle<()>>,
    },
    #[cfg(not(windows))]
    Child(std::process::Child),
}

impl Drop for Holder {
    fn drop(&mut self) {
        match self {
            #[cfg(windows)]
            Holder::Thread { stop, handle } => {
                let _ = stop.send(());
                if let Some(handle) = handle.take() {
                    let _ = handle.join();
                }
            }
            #[cfg(not(windows))]
            Holder::Child(child) => {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

#[derive(Default)]
pub struct KeepAwake {
    holder: Option<Holder>,
    view: KeepAwakeView,
}

#[cfg(windows)]
const METHOD: &str = "SetThreadExecutionState";
#[cfg(target_os = "macos")]
const METHOD: &str = "caffeinate (IOPMAssertion)";
#[cfg(all(unix, not(target_os = "macos")))]
const METHOD: &str = "systemd-inhibit (logind)";

impl KeepAwake {
    pub fn view(&self) -> KeepAwakeView {
        self.view.clone()
    }

    /// Turns it on or off (again with the same setting: nothing changes).
    pub fn set(&mut self, on: bool, display: bool) -> KeepAwakeView {
        if on == self.view.on && display == self.view.display && (self.view.active || !on) {
            return self.view();
        }
        self.holder = None;
        self.view = KeepAwakeView {
            on,
            display,
            ..KeepAwakeView::default()
        };
        if on {
            match hold(display) {
                Ok(holder) => {
                    self.holder = Some(holder);
                    self.view.active = true;
                    self.view.method = Some(METHOD);
                }
                Err(error) => {
                    tracing::warn!("Keep Awake: {error}");
                    self.view.method = Some(METHOD);
                    self.view.error = Some(error);
                }
            }
        }
        self.view()
    }
}

#[cfg(windows)]
fn hold(display: bool) -> Result<Holder, String> {
    use windows_sys::Win32::System::Power::{
        SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED,
    };
    let (stop, stopped) = std::sync::mpsc::channel::<()>();
    let (told, answer) = std::sync::mpsc::channel::<bool>();
    let handle = std::thread::Builder::new()
        .name("keep-awake".into())
        .spawn(move || {
            let mut flags = ES_CONTINUOUS | ES_SYSTEM_REQUIRED;
            if display {
                flags |= ES_DISPLAY_REQUIRED;
            }
            // SAFETY: a plain Win32 call with flag values; it only sets this thread's state.
            let previous = unsafe { SetThreadExecutionState(flags) };
            let _ = told.send(previous != 0);
            // held until told to stop or the desk goes away
            let _ = stopped.recv();
            // SAFETY: as above; ES_CONTINUOUS alone clears this thread's request.
            unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
        })
        .map_err(|e| format!("the keep-awake thread could not start: {e}"))?;
    let agreed = answer
        .recv()
        .map_err(|_| "the keep-awake thread stopped at once".to_string())?;
    let holder = Holder::Thread {
        stop,
        handle: Some(handle),
    };
    if agreed {
        Ok(holder)
    } else {
        Err("Windows refused SetThreadExecutionState".into())
    }
}

#[cfg(not(windows))]
fn hold(display: bool) -> Result<Holder, String> {
    let mut command = command_for(display, std::process::id());
    let mut child = command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("{} could not start: {e}", METHOD))?;
    // one that refuses (no logind, no permission) exits at once
    std::thread::sleep(std::time::Duration::from_millis(150));
    match child.try_wait() {
        Ok(Some(status)) => Err(format!("{METHOD} ended at once ({status})")),
        Ok(None) => Ok(Holder::Child(child)),
        Err(e) => Err(format!("{METHOD}: {e}")),
    }
}

#[cfg(target_os = "macos")]
fn command_for(display: bool, pid: u32) -> std::process::Command {
    let mut c = std::process::Command::new("/usr/bin/caffeinate");
    c.arg("-i");
    if display {
        c.arg("-d");
    }
    c.arg("-w").arg(pid.to_string());
    c
}

#[cfg(all(unix, not(target_os = "macos")))]
fn command_for(display: bool, _pid: u32) -> std::process::Command {
    let mut c = std::process::Command::new("systemd-inhibit");
    c.arg(if display {
        "--what=sleep:idle"
    } else {
        "--what=sleep"
    })
    .arg("--who=KERF")
    .arg("--why=KERF is running a trading desk")
    .arg("--mode=block")
    .arg("sleep")
    .arg("infinity");
    c
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_turns_on_and_off_and_says_how() {
        let mut awake = KeepAwake::default();
        assert_eq!(awake.view(), KeepAwakeView::default());
        let on = awake.set(true, false);
        assert!(on.on);
        assert_eq!(on.method, Some(METHOD));
        // the build machine is Windows: the call is there and agrees
        #[cfg(windows)]
        assert!(on.active && on.error.is_none(), "{on:?}");
        let again = awake.set(true, false);
        assert_eq!(again, on);
        let screen = awake.set(true, true);
        assert!(screen.display);
        let off = awake.set(false, false);
        assert_eq!(off, KeepAwakeView::default());
    }
}
