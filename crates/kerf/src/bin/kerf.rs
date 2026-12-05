//! Desktop binary. On Windows it is a GUI-subsystem program, so a double-click opens no console
//! window; given a command it prints into the terminal it was started from.

#![cfg_attr(windows, windows_subsystem = "windows")]

fn main() -> std::process::ExitCode {
    kerf::start(kerf::Frontend::Desktop)
}
