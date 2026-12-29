// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Second reading of the Smart Maker: a limit set while it works, and the cancel.

use super::*;

/// A limit tighter than the resting price, set while the other side of the book is empty: the
/// order must not stay beyond it.
#[test]
#[ignore = "red: the order stays beyond the new limit until the other side is back"]
fn a_new_limit_moves_the_order_on_a_one_sided_book() {
    let mut c = chase("10");
    started(&mut c);
    let one_sided = book(&[("141.64", "40")], &[]);
    c.on_book(&one_sided, 2_000);
    c.set_price_limit(Some(d("141.50")));
    let mut sent = c.on_book(&one_sided, 2_100);
    for t in (2_150..8_000).step_by(50) {
        sent.extend(c.on_tick(t));
    }
    assert!(
        !sent.is_empty(),
        "the order stays at 141.64, the limit is 141.50"
    );
}

/// A limit wider than the one before lets the order follow the book again.
#[test]
fn a_wider_limit_lets_the_order_follow() {
    let mut c = chase("10");
    started(&mut c);
    c.set_price_limit(Some(d("141.64")));
    let up = book(&[("141.68", "40")], &[("141.70", "50")]);
    let mut sent = c.on_book(&up, 2_000);
    sent.extend(c.on_tick(2_500));
    assert!(sent.is_empty(), "{sent:?}");
    c.set_price_limit(Some(d("141.67")));
    let (_, _, px, ..) = modify(&c.on_book(&up, 4_000));
    assert_eq!(px, d("141.67"));
}

/// A limit exactly at the resting price moves nothing.
#[test]
fn a_limit_at_the_resting_price_sends_nothing() {
    let mut c = chase("10");
    started(&mut c);
    c.set_price_limit(Some(d("141.64")));
    let mut sent = c.on_book(&default_book(), 2_000);
    for t in (2_050..6_000).step_by(50) {
        sent.extend(c.on_tick(t));
    }
    assert!(sent.is_empty(), "{sent:?}");
}

/// Paused, and the cancel of its order refused four times with 429: the person's cancel still goes
/// out within a second and a half of the press.
#[test]
#[ignore = "red: the press waits for the grown pause, up to 8 s"]
fn a_press_does_not_wait_for_the_grown_pause() {
    let mut c = chase("10");
    started(&mut c);
    let (mut req, _) = cancel(&c.set_paused(true, 2_000));
    let mut t = 2_010;
    for left in (0..4).rev() {
        c.on_exec_result(req, rate_limited(), Timing::default(), t);
        if left > 0 {
            let (at, cmds) = next_command(&mut c, t, t + 60_000);
            (req, _) = cancel(&cmds);
            t = at + 10;
        }
    }
    let press = t + 50;
    let sent = c.cancel(press);
    let at = if sent.is_empty() {
        next_command(&mut c, press, press + 60_000).0
    } else {
        press
    };
    assert!(
        at - press <= 1_500,
        "the cancel went out {} ms later",
        at - press
    );
}
