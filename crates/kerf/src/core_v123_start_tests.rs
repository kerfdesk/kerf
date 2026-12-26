// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.2.3 tests of the core alone: what the desk says in its log in the first seconds after the
//! start. A market that has shown no book yet is loading, not stale: it is said at INFO. A market
//! that had a book and lost it warns exactly as before.

use super::*;

/// A core of an offline desk, started `age_ms` ago, with a market selected and a live socket (so the
/// only thing that can make the market stale is its own book).
fn core_started(age_ms: u64) -> (Core, String, u64) {
    let (mut core, _rx, _ui) = offline_core(4);
    let now = now_ms();
    core.started_ms = now - age_ms;
    core.ws_connected = true;
    core.last_ws_rx_ms = now;
    let coin = core.universe.markets[0].coin.clone();
    core.selected = coin.clone();
    // nothing is stale yet: the test looks at the moment a market becomes it
    core.stale.clear();
    (core, coin, now)
}

fn said_stale_at_warn(log: &str) -> bool {
    log.lines().any(|line| {
        line.contains(" WARN ") && line.contains("market data stale - passive engines paused")
    })
}

/// The line a first start printed in the terminal ("WARN xyz:NVDA: market data stale - passive engines
/// paused", 2 s after the start) was a market that had not shown its first book yet. It is now an INFO
/// line that says what is happening, and the pause itself is unchanged.
#[test]
fn a_market_that_has_shown_no_book_yet_is_not_warned_about_at_the_start() {
    let (mut core, coin, now) = core_started(2_000);
    assert!(!core.book_rx.contains_key(&coin), "no book yet");
    let log = crate::app::captured_log(|| core.refresh_stale(now));
    assert!(!said_stale_at_warn(&log), "{log}");
    assert!(
        log.contains(" INFO ") && log.contains("waiting for its first market data"),
        "{log}"
    );
    assert!(
        core.stale.contains(&coin),
        "the engines still wait for the book"
    );
}

/// A market that HAD a book and lost it is the warning it always was, in the first seconds as well.
#[test]
fn a_market_that_had_data_and_lost_it_warns_as_before() {
    let (mut core, coin, now) = core_started(2_000);
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    assert!(core.book_rx.contains_key(&coin), "the book came");
    // the book goes silent for 20 s, and the market is not heard of either
    core.book_rx.insert(coin.clone(), now - 20_000);
    core.ctx_rx.remove(&coin);
    let log = crate::app::captured_log(|| core.refresh_stale(now));
    assert!(said_stale_at_warn(&log), "{log}");
    assert!(core.stale.contains(&coin));
}

/// A market that stays without a book past the first seconds is a problem, and says so as it did.
#[test]
fn a_market_with_no_book_long_after_the_start_warns_as_before() {
    let (mut core, coin, now) = core_started(FIRST_DATA_GRACE_MS + 5_000);
    assert!(!core.book_rx.contains_key(&coin));
    let log = crate::app::captured_log(|| core.refresh_stale(now));
    assert!(said_stale_at_warn(&log), "{log}");
}
