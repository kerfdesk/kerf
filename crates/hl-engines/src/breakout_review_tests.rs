// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Second reading of the breakout entry: the cancel, its retries and the last word.

use super::*;

/// Refuses the cancel `times` times with 429, each at once. Returns the moment of the last refusal.
fn refuse(entry: &mut BreakoutEntry, mut req: u64, times: usize) -> u64 {
    let mut at = 3_010;
    for left in (0..times).rev() {
        answer(
            entry,
            req,
            ExecResult::rejected("HTTP 429: rate limited"),
            at,
        );
        if left == 0 {
            break;
        }
        req = loop {
            at += 50;
            assert!(at < 120_000, "the cancel was not repeated");
            if let Some(cmd) = entry.on_tick(at).first() {
                break cmd.req_id();
            }
        };
        at += 10;
    }
    at
}

/// Four refused cancels, then the person presses cancel again: the order still rests and can fill,
/// so its cancel goes out within a second and a half, whatever the pause had grown to. (After
/// CANCEL ALL the desk's own look at the exchange takes the order off sooner; a single cancel has
/// no such look.)
#[test]
fn a_second_press_does_not_wait_for_the_grown_pause() {
    let (mut entry, req, _) = being_canceled();
    let at = refuse(&mut entry, req, 4) + 50;
    let mut sent = entry.cancel("canceled by the user", true, at);
    let mut t = at;
    while sent.is_empty() && t < at + 60_000 {
        t += 50;
        sent = entry.on_tick(t);
    }
    assert!(
        t - at <= 1_500,
        "the cancel went out {} ms after the press",
        t - at
    );
}

/// Only a refused cancel is sent again at once: one still on its way is not doubled, and the
/// host's own repeated pull waits out the pause.
#[test]
fn a_press_does_not_double_a_cancel_on_its_way() {
    let (mut entry, req, _) = being_canceled();
    assert!(entry.cancel("canceled by the user", true, 3_010).is_empty());
    let at = refuse(&mut entry, req, 3) + 50;
    assert!(entry.cancel("the feed is stale", false, at).is_empty());
    assert_eq!(entry.cancel("canceled by the user", true, at).len(), 1);
    assert!(entry
        .cancel("canceled by the user", true, at + 10)
        .is_empty());
}

/// Thirty presses, each refused: the entry does not give its order up for that, and its own
/// tries go on.
#[test]
fn many_refused_presses_do_not_use_up_the_tries() {
    let (mut entry, req, _) = being_canceled();
    let mut at = refuse(&mut entry, req, 2);
    for _ in 0..30 {
        at += 50;
        let sent = entry.cancel("canceled by the user", true, at);
        let [cmd] = sent.as_slice() else {
            panic!("{sent:?}");
        };
        answer(
            &mut entry,
            cmd.req_id(),
            ExecResult::rejected("HTTP 429: rate limited"),
            at + 10,
        );
    }
    assert_eq!(entry.state(), EntryState::Closing, "{}", entry.reason());
    let next = (at..at + 10_000)
        .step_by(50)
        .find(|t| !entry.on_tick(*t).is_empty());
    assert!(next.is_some(), "it still tries by itself");
}

/// The cancel found nothing, then the open orders show the order at rest: it is canceled again.
#[test]
fn an_order_seen_open_during_the_doubt_is_canceled_again() {
    let (mut entry, req, cloid) = being_canceled();
    assert!(answer(&mut entry, req, missing(), 3_100).is_empty());
    let mut sent = entry.on_order_open(&cloid, 3_500);
    let mut t = 3_500;
    while sent.is_empty() && t < 20_000 {
        t += 50;
        sent = entry.on_tick(t);
    }
    assert!(
        matches!(sent.as_slice(), [ExecCmd::CancelByCloid { cloid: c, .. }] if *c == cloid),
        "{sent:?} {:?} {}",
        entry.state(),
        entry.reason()
    );
}

/// A part filled before the cancel, the rest in doubt: the end counts each fill once, also when
/// the same one comes twice.
#[test]
fn the_same_fill_twice_during_the_doubt_counts_once() {
    let (mut entry, req, cloid) = being_canceled();
    entry.on_fill(&fill(cloid, "100.2", "0.4", 1), 3_050);
    answer(&mut entry, req, missing(), 3_100);
    entry.on_order_final(&cloid, d("0.7"), 3_150);
    assert!(!entry.is_terminal(), "0.3 is still on its way");
    entry.on_fill(&fill(cloid, "100.2", "0.4", 1), 3_160);
    assert_eq!(entry.filled(), d("0.4"));
    entry.on_fill(&fill(cloid, "100.2", "0.3", 2), 3_200);
    assert_eq!(entry.filled(), d("0.7"));
    assert_eq!(entry.state(), EntryState::Filled, "{}", entry.reason());
}

/// The cancel took the order off and nothing more comes: a part that filled is the last word.
#[test]
fn a_canceled_rest_keeps_what_filled() {
    let (mut entry, req, cloid) = being_canceled();
    entry.on_fill(&fill(cloid, "100.2", "0.4", 1), 3_050);
    answer(&mut entry, req, ExecResult::Canceled, 3_100);
    for t in (3_150..20_000).step_by(50) {
        assert!(entry.on_tick(t).is_empty());
    }
    assert_eq!(entry.state(), EntryState::Filled);
    assert_eq!(
        entry.reason(),
        "filled 0.4 of 1 @ 100.20: canceled by the user"
    );
}

/// A hundred presses in ten seconds while each answer takes half a second: one cancel at a time,
/// so no more of them than answers. In doubt (the order was not found) a press sends nothing and
/// does not put the end off.
#[test]
fn many_presses_are_no_flood() {
    let (mut entry, mut req, _) = being_canceled();
    let (mut sent, mut due) = (0, 3_500);
    for at in (3_100..13_100).step_by(100) {
        if at >= due {
            let busy = ExecResult::rejected("HTTP 429: rate limited");
            assert!(answer(&mut entry, req, busy, at).is_empty());
            due = u64::MAX;
        }
        for cmd in entry.cancel("canceled by the user", true, at) {
            (sent, req, due) = (sent + 1, cmd.req_id(), at + 500);
        }
    }
    assert!((15..=20).contains(&sent), "{sent} cancels");
    answer(&mut entry, req, missing(), 13_200);
    let mut at = 13_200;
    while !entry.is_terminal() && at < 60_000 {
        at += 100;
        assert!(entry.cancel("canceled by the user", true, at).is_empty());
        entry.on_tick(at);
    }
    assert!(at < 30_000, "ended {} ms after the answer", at - 13_200);
}
