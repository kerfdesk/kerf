// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a test may say about time (docs/testing.md, "Timed tests").
//!
//! A test that compares a measured time with a constant says as much about the machine it runs on
//! as about the code, and on a hot or busy one it fails without the product being any worse. Three
//! kinds of test use a clock, and each has one rule:
//!
//! * a number the project publishes or documents (CANCEL ALL within 50 ms behind 40,000 book
//!   updates, a reaction in milliseconds): the constant is never changed. It is enforced where the
//!   timing can be trusted, on the gate machine, which sets `KERF_TIMED_TESTS=1` ([`gate`]).
//!   Anywhere else the test holds the same code to a limit measured in the same process
//!   ([`Calibration`]), so that it still fails when the mechanism is broken and not when the
//!   machine is slow. The measured time is printed in both modes;
//! * a logic test that only uses time as a deadline ("it must not wait for the other side"): the
//!   deadline is a fuse and goes through [`fuse`] like every other one;
//! * a fuse against a hang (a poll that gives up, a read that is never answered): [`fuse`] scales it
//!   by `KERF_TEST_FUSE_SCALE` (default 1; a slow gate may raise it), so one variable moves them all.

use std::collections::HashMap;
use std::time::{Duration, Instant};

/// Whether the machine vouches for its timing: `KERF_TIMED_TESTS=1`. The Linux test machine of the
/// gate sets it; a developer's machine, a loaded CI runner and a laptop on battery do not.
pub(crate) fn gate() -> bool {
    std::env::var("KERF_TIMED_TESTS").is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
}

/// The multiplier of every fuse: `KERF_TEST_FUSE_SCALE` (a number of at least 1; default 1).
pub(crate) fn fuse_scale() -> f64 {
    std::env::var("KERF_TEST_FUSE_SCALE")
        .ok()
        .and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 1.0)
        .unwrap_or(1.0)
}

/// A fuse against a hang, scaled (`fuse_scale`).
pub(crate) fn fuse(limit: Duration) -> Duration {
    limit.mul_f64(fuse_scale())
}

/// [`fuse`] of a whole number of seconds.
pub(crate) fn fuse_secs(secs: u64) -> Duration {
    fuse(Duration::from_secs(secs))
}

/// A fixed piece of CPU-bound work in the shape of what the desk does all day (a hash map, a
/// vector, integer and float arithmetic): the same amount on every machine, never touching a
/// socket, a file or a lock.
fn work() -> u64 {
    let mut seed = 0x9E37_79B9_7F4A_7C15_u64;
    let mut map: HashMap<u64, f64> = HashMap::new();
    let mut rows: Vec<f64> = Vec::new();
    for i in 0..60_000_u64 {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        let key = seed & 0x3FFF;
        let entry = map.entry(key).or_insert(0.0);
        *entry += (seed % 1_000) as f64 * 0.001;
        if i % 7 == 0 {
            rows.push(*entry);
        }
    }
    let total: f64 = rows.iter().sum();
    std::hint::black_box(total as u64 ^ map.len() as u64)
}

/// The probe on the gate machine, a debug build and a release build (the fastest of nine runs, on
/// the Linux test machine with nothing but its usual background work): what `slowness` divides by.
const PROBE_GATE: Duration = Duration::from_micros(if cfg!(debug_assertions) {
    13_000
} else {
    2_450
});

/// The fastest of `runs` runs of the probe: a pause of the machine in the middle of one run does
/// not count, a machine that is slow all the time does.
fn probe(runs: u32) -> Duration {
    (0..runs)
        .map(|_| {
            let started = Instant::now();
            std::hint::black_box(work());
            started.elapsed()
        })
        .min()
        .unwrap_or(PROBE_GATE)
}

/// How much slower this process runs than the gate machine just now: at least 1.
pub(crate) fn slowness() -> f64 {
    (probe(9).as_secs_f64() / PROBE_GATE.as_secs_f64()).max(1.0)
}

/// The speed of the machine around one measurement: taken before it and after it, the slower of the
/// two counts (a machine that got busy in the middle is a busy machine).
pub(crate) struct Calibration {
    before: f64,
}

impl Calibration {
    pub(crate) fn begin() -> Calibration {
        Calibration { before: slowness() }
    }

    /// Fails the test unless `took` is within `limit`: exactly `limit` on the gate machine, `limit`
    /// times how much slower than it this machine is anywhere else. Prints the time either way.
    pub(crate) fn within(&self, what: &str, took: Duration, limit: Duration) {
        let slow = self.before.max(slowness());
        let (allowed, mode) = if gate() {
            (limit, "gate".to_string())
        } else {
            (limit.mul_f64(slow), format!("relative, machine x{slow:.1}"))
        };
        println!("{what}: {took:?} (limit {allowed:?}, {mode})");
        assert!(
            took < allowed,
            "{what} took {took:?}, limit {allowed:?} ({mode})"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_probe_is_the_same_work_every_time_and_a_fuse_never_shrinks() {
        assert_eq!(work(), work());
        // what the probe takes here, against what it takes on the gate machine (the number to set `PROBE_GATE` from)
        println!(
            "probe: {:?} here, {PROBE_GATE:?} on the gate machine",
            probe(9)
        );
        assert!(slowness() >= 1.0);
        assert!(fuse(Duration::from_secs(5)) >= Duration::from_secs(5));
        assert_eq!(fuse_secs(3), fuse(Duration::from_secs(3)));
    }
}
