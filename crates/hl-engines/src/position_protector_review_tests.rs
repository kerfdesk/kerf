// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Second reading of the protector: the stop it set is not on the exchange any more.

use super::*;

/// The trail set a stop, and now no stop is armed. It has to place one again or say that none
/// rests; a card that says "stop moved to 128.65" is wrong.
#[test]
#[ignore = "red: the trail goes on without a stop and its card still names the one it set"]
fn a_trail_whose_stop_is_gone_places_it_again_or_says_so() {
    let mut p = trailing_long();
    let mut moves = 0;
    for now in (5_000..65_000).step_by(1_000) {
        moves += usize::from(p.on_mark(129.30, None, now).is_some());
    }
    let shown = p.snapshot();
    assert!(
        moves > 0 || shown.stop_px.is_none(),
        "a minute without a stop: state {}, stop {:?}, \"{}\"",
        shown.state,
        shown.stop_px,
        shown.message
    );
}

/// Auto-BE watches on after its stop was set (the entry moved while the move was in flight). The
/// stop is gone and the entry comes back: breakeven is not done, there is no stop.
#[test]
#[ignore = "red: done, 'the stop is already at or beyond breakeven', with no stop armed"]
fn breakeven_is_not_done_without_a_stop() {
    let mut p = long(auto_be(0.5, None));
    assert_eq!(stop(p.on_mark(129.50, None, 0)), "128.03");
    p.on_position(Decimal::from(10), 128.5, 100);
    confirm(&mut p, 200);
    assert!(p.is_watching(), "short of the new breakeven");
    p.on_position(Decimal::from(10), 128.0, 1_000);
    let proposal = p.on_mark(129.50, None, 10_000);
    assert!(
        proposal.is_some() || p.is_watching(),
        "no stop is armed: \"{}\"",
        p.snapshot().message
    );
}
