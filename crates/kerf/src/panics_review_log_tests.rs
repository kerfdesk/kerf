// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Second reading of "nothing outside ends the program" (T-167): the log on a full disk. A child module of `app`.

use super::*;

const NAME: &str = "app::panics_review_log_tests::says_a_line_on_a_full_disk";
const CHILD: &str = "KERF_REVIEW_LOG_CHILD";

/// Run by the test below in a process of its own (the log and the standard error are the process's).
#[cfg(target_os = "linux")]
#[test]
#[ignore = "the child process of kerf_outlives_a_full_disk_under_its_log"]
fn says_a_line_on_a_full_disk() {
    if std::env::var_os(CHILD).is_none() {
        return;
    }
    let full = std::fs::OpenOptions::new().write(true).open("/dev/full");
    let log = RotatingLog {
        path: "/dev/full".into(),
        file: Some(full.unwrap()),
        limit: 10_000,
        dropped: 0,
    };
    init_logging(Some(log), true);
    tracing::info!("KERF writes a line");
}

/// `kerf run --headless > kerf.out 2>&1` on a server whose disk is full: neither kerf.log nor the standard error can be
/// written. A line for the log must not end the program (a release build stops at a panic).
#[cfg(target_os = "linux")]
#[test]
fn kerf_outlives_a_full_disk_under_its_log() {
    let run = |error: std::process::Stdio| {
        std::process::Command::new(std::env::current_exe().unwrap())
            .args([NAME, "--exact", "--ignored", "--nocapture"])
            .env(CHILD, "1")
            .stdout(std::process::Stdio::null())
            .stderr(error)
            .status()
            .unwrap()
    };
    // the standard error can be written: the line is lost, the program goes on
    assert!(run(std::process::Stdio::null()).success());
    let full = std::fs::OpenOptions::new().write(true).open("/dev/full");
    let ended = run(full.unwrap().into());
    assert!(
        ended.success(),
        "a line for the log ended the program: {ended}"
    );
}
