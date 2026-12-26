// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use crate::l2testdata::{make, scratch};
use hl_engines::l2lab::{SideKind, StrategyKind};

fn params() -> Params {
    Params {
        side: SideKind::Both,
        size_usd: 200.0,
        ..Params::default()
    }
}

fn go(path: &Path, params: &Params) -> Replay {
    run_file(path, params, &mut |_: f64| true).expect("a replay")
}

#[test]
fn a_recording_replays_to_the_same_bytes_every_time() {
    let dir = scratch("same");
    let path = dir.join("a.kl2");
    make(&path, 3, 600, true);
    let first = serde_json::to_string(&go(&path, &params())).unwrap();
    let second = serde_json::to_string(&go(&path, &params())).unwrap();
    assert_eq!(first, second);
    // and from another thread, and from a copy of the file under another name
    let copy = dir.join("copy-of-a.kl2");
    std::fs::copy(&path, &copy).unwrap();
    let there = {
        let p = params();
        std::thread::spawn(move || serde_json::to_string(&go(&copy, &p).report).unwrap())
            .join()
            .unwrap()
    };
    let here = serde_json::to_string(&go(&path, &params()).report).unwrap();
    assert_eq!(here, there);
    let replay = go(&path, &params());
    assert!(replay.source.complete && replay.source.problem.is_none());
    assert_eq!(replay.source.market, "BTC");
    assert!(replay.report.fills_total > 0, "{:#?}", replay.report.orders);
    assert!(replay.report.tape.books > 1_000);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_same_tape_at_three_latencies_and_the_strategy_reference() {
    let dir = scratch("latency");
    let path = dir.join("a.kl2");
    make(&path, 8, 600, true);
    let runs = run_latencies(&path, &params(), &[0, 50, 200], &mut |_: f64| true).unwrap();
    assert_eq!(runs.len(), 3);
    let latencies: Vec<u64> = runs.iter().map(|r| r.report.params.latency_ms).collect();
    assert_eq!(latencies, [0, 50, 200]);
    // the same tape in each
    assert!(runs
        .iter()
        .all(|r| r.report.tape.events == runs[0].report.tape.events));
    // the requests the exchange gets fall as the latency grows: each one waits for its answer
    assert!(runs[0].report.orders.requests > runs[2].report.orders.requests);
    // the progress goes across the three runs and ends at 1
    let mut seen = Vec::new();
    run_latencies(&path, &params(), &[0, 50], &mut |f: f64| {
        seen.push(f);
        true
    })
    .unwrap();
    assert!(seen.windows(2).all(|w| w[0] <= w[1] + 1e-12));
    assert!((seen.last().unwrap() - 1.0).abs() < 1e-9);
    let join = go(
        &path,
        &Params {
            strategy: StrategyKind::Join,
            ..params()
        },
    );
    assert!(join.report.fills_total > 0);
    assert_eq!(join.report.orders.shield_retreats, 0);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_cut_recording_is_replayed_as_far_as_it_reads_and_says_so() {
    let dir = scratch("cut");
    let path = dir.join("a.kl2");
    make(&path, 5, 300, true);
    let whole = go(&path, &params());
    let bytes = std::fs::read(&path).unwrap();
    let cut = dir.join("cut.kl2");
    std::fs::write(&cut, &bytes[..bytes.len() * 2 / 3]).unwrap();
    let part = go(&cut, &params());
    assert!(!part.source.complete);
    assert!(part
        .source
        .problem
        .as_deref()
        .is_some_and(|p| p.contains("cut off")));
    assert!(
        part.report.notes[0].contains("what could be read"),
        "{:?}",
        part.report.notes
    );
    assert!(part.report.tape.books > 0 && part.report.tape.books < whole.report.tape.books);
    // without its end frame
    let mut shortened = bytes.clone();
    shortened.truncate(bytes.len());
    let unfinished = dir.join("unfinished.kl2");
    make(&unfinished, 5, 300, false);
    let open = go(&unfinished, &params());
    assert!(!open.source.complete);
    assert!(open
        .source
        .problem
        .as_deref()
        .is_some_and(|p| p.contains("not finished")));
    assert_eq!(open.report.tape.books, whole.report.tape.books);
    // a file that is no recording is refused with words
    let junk = dir.join("junk.kl2");
    std::fs::write(&junk, b"not a recording").unwrap();
    assert!(run_file(&junk, &params(), &mut |_: f64| true)
        .unwrap_err()
        .contains("not a KERF L2 recording"));
    assert!(run_file(&dir.join("nothing.kl2"), &params(), &mut |_: f64| true).is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_replay_can_be_cancelled_and_refuses_bad_settings() {
    let dir = scratch("cancel");
    let path = dir.join("a.kl2");
    make(&path, 2, 400, true);
    let mut calls = 0;
    let stopped = run_file(&path, &params(), &mut |_: f64| {
        calls += 1;
        calls < 2
    });
    assert_eq!(stopped.unwrap_err(), "the replay was cancelled");
    let bad = Params {
        size_usd: 1.0,
        ..params()
    };
    assert!(run_file(&path, &bad, &mut |_: f64| true)
        .unwrap_err()
        .contains("$10"));
    let _ = std::fs::remove_dir_all(&dir);
}
