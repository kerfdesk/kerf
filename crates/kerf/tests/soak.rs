// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Soak test: 200,000 synthetic market-data updates through the whole core (maker engines
//! re-quoting on every move, paper fills, the HIP-3 guard, the radar on 80 markets, browser
//! pushes). Own test binary with a counting allocator, so the heap numbers belong to this run only.
//!
//! Passes when nothing panics, the live heap is flat after warm-up and the per-update time does
//! not drift upward.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

struct Counting;

static LIVE: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() {
            LIVE.fetch_add(layout.size(), Ordering::Relaxed);
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) };
        LIVE.fetch_sub(layout.size(), Ordering::Relaxed);
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let out = unsafe { System.realloc(ptr, layout, new_size) };
        if !out.is_null() {
            LIVE.fetch_add(new_size, Ordering::Relaxed);
            LIVE.fetch_sub(layout.size(), Ordering::Relaxed);
        }
        out
    }
}

#[global_allocator]
static GLOBAL: Counting = Counting;

/// The counter is the whole process's heap: the soak runs go one at a time, or each would count
/// the other's allocations as its own growth.
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());

#[test]
fn memory_stays_flat_over_200k_updates() {
    const TICKS: usize = 200_000;
    let _alone = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    let start = LIVE.load(Ordering::Relaxed);
    let mut heap = Vec::new();
    let report = kerf::core::soak(TICKS, |done| {
        heap.push((done, LIVE.load(Ordering::Relaxed)))
    });
    let end = LIVE.load(Ordering::Relaxed);

    let mib = |bytes: usize| bytes as f64 / (1024.0 * 1024.0);
    println!("soak: {report:#?}");
    for (done, bytes) in &heap {
        println!(
            "  after {done:>7} updates: live heap {:.2} MiB",
            mib(bytes.saturating_sub(start))
        );
    }
    println!(
        "  after the run (core dropped): {:.2} MiB",
        mib(end.saturating_sub(start))
    );

    // Flat: once the first 20% has warmed up books, radar and pulses, the heap grows by less than
    // 1 MiB over the remaining 160,000 updates.
    let warm = heap[1].1;
    let last = heap.last().expect("checkpoints").1;
    assert!(
        last <= warm + 1024 * 1024,
        "live heap grew from {:.2} to {:.2} MiB",
        mib(warm - start),
        mib(last - start)
    );
    // Stable: no drift from growing buffers. Only meaningful in an optimized build.
    if !cfg!(debug_assertions) {
        assert!(
            no_drift(&report.decile_avg_ns, &report.decile_ref_ns),
            "{report:?}"
        );
    }
    // the execution log keeps its newest 1000 rows since v1.2.0 (300 before: an active session lost its
    // early fills and markouts); about 1 KiB a row, and the run starts with all of them
    assert!(
        report.exec_log <= 1_000 && report.alerts <= 50,
        "{report:?}"
    );
    bounded_tape_and_journal(&report);
    // The re-quote count depends on wall-clock time (the chase's anti-flicker throttle uses the
    // real clock: ~15 re-quotes in a 7 s release run, several times more in a 30 s debug run),
    // so only check that the engines did something.
    assert!(
        report.requotes > 0 && report.fills > 0,
        "the engines really worked: {report:?}"
    );
}

/// The same run with a Passive TWAP in catch-up mode, a Smart Maker split across two deployers
/// (both restarted whenever they finish) and a trailing stop on top: still flat, and the routed
/// engines really traded.
#[test]
fn routed_engines_stay_flat_over_200k_updates() {
    const TICKS: usize = 200_000;
    let _alone = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    let start = LIVE.load(Ordering::Relaxed);
    let mut heap = Vec::new();
    let report = kerf::core::soak_routed(TICKS, |done| {
        heap.push((done, LIVE.load(Ordering::Relaxed)))
    });
    let mib = |bytes: usize| bytes as f64 / (1024.0 * 1024.0);
    println!("routed soak: {report:#?}");
    for (done, bytes) in &heap {
        println!(
            "  after {done:>7} updates: live heap {:.2} MiB",
            mib(bytes.saturating_sub(start))
        );
    }
    let warm = heap[1].1;
    let last = heap.last().expect("checkpoints").1;
    assert!(
        last <= warm + 1024 * 1024,
        "live heap grew from {:.2} to {:.2} MiB",
        mib(warm - start),
        mib(last - start)
    );
    if !cfg!(debug_assertions) {
        assert!(
            no_drift(&report.decile_avg_ns, &report.decile_ref_ns),
            "{report:?}"
        );
    }
    // the execution log keeps its newest 1000 rows since v1.2.0 (300 before: an active session lost its
    // early fills and markouts); about 1 KiB a row, and the run starts with all of them
    assert!(
        report.exec_log <= 1_000 && report.alerts <= 50,
        "{report:?}"
    );
    bounded_tape_and_journal(&report);
    assert!(
        report.twap_fills > 0 && report.split_fills > 0,
        "the routed engines really worked: {report:?}"
    );
    // one working TWAP, one working split, nothing finished kept
    assert!(report.routed_tasks <= 2, "{report:?}");
}

/// The tape of the shown market and the journal file stay within their bounds over the run: 200
/// prints, five minutes of one-second buckets, 1,024 remembered trade ids; two journal files of at
/// most one limit each, every record written.
fn bounded_tape_and_journal(report: &kerf::core::SoakReport) {
    let (prints, buckets, tids) = report.tape;
    assert!(
        prints > 0 && prints <= 200 && buckets <= 300 && tids <= 1_024,
        "tape {:?}",
        report.tape
    );
    assert!(
        report.journal_records > 0,
        "the journal was written: {report:?}"
    );
    assert!(
        report.journal_bytes <= 2 * report.journal_limit,
        "journal {} bytes for a limit of {}",
        report.journal_bytes,
        report.journal_limit
    );
    assert_eq!(report.journal_dropped, 0, "{report:?}");
}

/// No drift if either holds:
/// - the fastest of the last three tenths is at most 2x the fastest of the first three (a random
///   slowdown on a busy machine hits single tenths, the fastest one is clean);
/// - the same holds for tick time over the reference job's time in each tenth (load that starts
///   halfway and stays slows both alike).
///
/// A drift from growing buffers slows only the ticks, and every later tenth, so it fails both.
fn no_drift(ticks: &[u64], refs: &[u64]) -> bool {
    fn late_vs_early(values: &[f64], slack: f64) -> bool {
        let fastest = |v: &[f64]| v.iter().copied().fold(f64::INFINITY, f64::min);
        let late = fastest(&values[values.len().saturating_sub(3)..]);
        let early = fastest(&values[..values.len().min(3)]);
        late <= (early * 2.0).max(early + slack)
    }
    let raw: Vec<f64> = ticks.iter().map(|t| *t as f64).collect();
    let ratio: Vec<f64> = ticks
        .iter()
        .zip(refs)
        .map(|(t, r)| *t as f64 / (*r).max(1) as f64)
        .collect();
    late_vs_early(&raw, 20_000.0) || (ratio.len() == ticks.len() && late_vs_early(&ratio, 0.0))
}

#[test]
fn drift_check_tells_load_from_drift() {
    let flat = [
        36_000, 35_000, 36_000, 37_000, 36_000, 35_000, 36_000, 37_000, 36_000, 36_000,
    ];
    let refs = [10_000; 10];
    assert!(no_drift(&flat, &refs));
    // outside load from the fifth tenth on: ticks and the reference job both 3x slower
    let ticks = [
        38_741, 35_556, 36_262, 36_795, 112_696, 116_129, 113_599, 117_567, 111_480, 113_521,
    ];
    let loaded = [
        10_000, 9_800, 10_100, 10_000, 31_000, 32_500, 31_200, 33_000, 30_900, 31_400,
    ];
    assert!(no_drift(&ticks, &loaded));
    // a drift: the ticks slow down tenth after tenth while the reference job stays put
    let drifting = [
        36_000, 44_000, 52_000, 60_000, 68_000, 76_000, 84_000, 92_000, 100_000, 108_000,
    ];
    assert!(!no_drift(&drifting, &refs));
    // one slow tenth near the end is noise
    let spike = [
        36_000, 35_000, 36_000, 37_000, 36_000, 35_000, 36_000, 37_000, 150_000, 36_000,
    ];
    assert!(no_drift(&spike, &refs));
}
