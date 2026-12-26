// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Console build of the same program (`kerf-cli.exe` on Windows), for terminals and scripts.

fn main() -> std::process::ExitCode {
    kerf::start(kerf::Frontend::Console)
}
