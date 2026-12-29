// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Second reading of the TWAP: adaptive catch-up slices with pauses and an early cancel.

use super::*;

fn catch_up(total: &str, minutes: u64) -> TwapConfig {
    let mut cfg = config(total, minutes * MINUTE, None);
    cfg.mode = SliceMode::CatchUp;
    cfg.adaptive = Some(AdaptiveSlice::default());
    cfg
}

/// Pauses at odd moments of an adaptive catch-up: never more than the total is out, and what is
/// left is still bought to the end.
#[test]
fn pauses_in_an_adaptive_catch_up_never_exceed_the_total() {
    for shift in [0u64, 1_300, 7_700, 21_000, 47_000] {
        let (mut desk, mut twap) = start(catch_up("20", 20), quoting());
        desk.run(&mut twap, 30_000 + shift);
        for _ in 0..4 {
            let commands = twap.set_paused("xyz:NVDA", true, desk.now);
            desk.handle(&mut twap, commands);
            desk.run(&mut twap, 9_000 + shift);
            let commands = twap.set_paused("xyz:NVDA", false, desk.now);
            desk.handle(&mut twap, commands);
            desk.run(&mut twap, 60_000);
            assert!(exposure(&desk) <= d("20"), "shift {shift}");
        }
        desk.run(&mut twap, 25 * MINUTE);
        assert_eq!(twap.outcome(), Some(ChaseOutcome::Done), "shift {shift}");
        assert_eq!(twap.filled(), d("20"), "shift {shift}");
        assert_eq!(desk.resting_total(), Decimal::ZERO);
    }
}

/// Canceled at odd moments of an adaptive catch-up, also around a take: nothing rests afterwards
/// and nothing more is bought.
#[test]
fn an_adaptive_catch_up_canceled_at_any_moment_stays_canceled() {
    for wait in (0..180_000).step_by(3_700) {
        let (mut desk, mut twap) = start(catch_up("20", 20), quoting());
        desk.run(&mut twap, wait);
        let commands = twap.cancel(desk.now);
        desk.handle(&mut twap, commands);
        desk.run(&mut twap, 10_000);
        assert!(twap.is_terminal(), "canceled at {wait}");
        assert_eq!(desk.resting_total(), Decimal::ZERO, "canceled at {wait}");
        let bought = desk.filled_total();
        desk.run(&mut twap, 5 * MINUTE);
        assert_eq!(desk.filled_total(), bought, "canceled at {wait}");
    }
}

/// A TWAP to buy `cfg` on a market the test feeds with books of its own: nothing is seen yet.
fn unfed(cfg: TwapConfig) -> (Desk, PassiveTwap) {
    let desk = Desk::new(11, &[XYZ]);
    let route = Route::solo("xyz:NVDA");
    let venue = RouterVenue::new(
        &route.legs()[0],
        40,
        desk.markets[0].spec.clone(),
        FeeStamp::published(FeeTier::Standard),
    )
    .unwrap();
    let twap = PassiveTwap::new(1, cfg, quoting(), vec![venue], 3, 100.0, desk.now).unwrap();
    (desk, twap)
}

fn quotes(bids: &[(&str, &str)], asks: &[(&str, &str)]) -> L2Book {
    let side = |levels: &[(&str, &str)]| -> Vec<serde_json::Value> {
        levels
            .iter()
            .map(|(px, sz)| serde_json::json!({ "px": px, "sz": sz, "n": 1 }))
            .collect()
    };
    L2Book::from_wire(
        serde_json::json!({ "coin": "xyz:NVDA", "time": 1, "levels": [side(bids), side(asks)] }),
    )
    .unwrap()
}

/// `ms` of this book; with `hit`, whatever rests is filled whole at every step.
fn feed(desk: &mut Desk, twap: &mut PassiveTwap, book: &L2Book, ms: u64, hit: bool) {
    for _ in 0..ms / 50 {
        desk.now += 50;
        let commands = twap.on_book(book, desk.now);
        desk.handle(twap, commands);
        desk.tick(twap);
        if hit {
            desk.hit_quietly(twap, "xyz:NVDA", d("1000"));
        }
    }
}

/// A thin book that leans against the order and a wide spread make the wait for the next slice
/// longer than the time left. Every order fills the moment it rests, so the whole size does.
#[test]
#[ignore = "red: the wait for the next slice goes past the end, the last part is never released"]
fn an_adaptive_wait_longer_than_the_time_left_releases_the_rest() {
    let thin = quotes(&[("99.91", "40")], &[("100.10", "100000")]);
    let mut left = Vec::new();
    for (mode, leave_rest) in [
        (SliceMode::StrictPassive, false),
        (SliceMode::CatchUp, false),
        (SliceMode::Carry, true),
    ] {
        let mut cfg = config("100", MINUTE, Some(15_000));
        cfg.mode = mode;
        cfg.leave_rest = leave_rest;
        cfg.adaptive = Some(AdaptiveSlice::default());
        let (mut desk, mut twap) = unfed(cfg);
        feed(&mut desk, &mut twap, &thin, 70_000, true);
        assert!(twap.is_terminal(), "{mode:?}");
        if twap.filled() != d("100") {
            left.push(format!(
                "{mode:?}: released {}, {}",
                twap.released(),
                twap.snapshot().reason
            ));
        }
    }
    assert!(left.is_empty(), "{left:#?}");
}

/// The last order fills as one side of the book goes empty: everything is bought, so the task
/// ends then and not when its time is up.
#[test]
#[ignore = "red: a whole TWAP waits for a price while one side of the book is empty"]
fn a_filled_twap_ends_while_one_side_of_the_book_is_empty() {
    let both = quotes(&[("99.99", "400")], &[("100.01", "400")]);
    let bids_only = quotes(&[("99.99", "400")], &[]);
    let (mut desk, mut twap) = unfed(config("2", 2 * MINUTE, Some(MINUTE)));
    feed(&mut desk, &mut twap, &both, 30_000, true);
    feed(&mut desk, &mut twap, &both, 31_000, false);
    assert_eq!((twap.released(), twap.filled()), (d("2"), d("1")));
    let commands = twap.on_book(&bids_only, desk.now);
    // the order fills before the cancel that this book calls for reaches the exchange
    desk.hit_quietly(&mut twap, "xyz:NVDA", d("1"));
    desk.handle(&mut twap, commands);
    assert_eq!(twap.filled(), d("2"));
    feed(&mut desk, &mut twap, &bids_only, 10_000, false);
    assert!(
        twap.is_terminal(),
        "2 of 2 filled and still working after 10 s, {} ms of 120000 gone",
        twap.elapsed_ms()
    );
}
