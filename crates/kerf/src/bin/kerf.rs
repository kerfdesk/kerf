// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Desktop binary. On Windows it is a GUI-subsystem program, so a double-click opens no console
//! window; given a command it prints into the terminal it was started from.

#![cfg_attr(windows, windows_subsystem = "windows")]

fn main() -> std::process::ExitCode {
    kerf::start(kerf::Frontend::Desktop)
}
