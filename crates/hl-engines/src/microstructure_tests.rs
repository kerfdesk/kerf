// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use rust_decimal::Decimal;
use std::str::FromStr;

fn d(v: f64) -> Decimal {
    Decimal::from_str(&format!("{v}")).unwrap()
}

fn level(px: f64, sz: f64) -> Level {
    Level {
        px: d(px),
        sz: d(sz),
        n: 1,
    }
}

fn book(bids: &[(f64, f64)], asks: &[(f64, f64)]) -> L2Book {
    L2Book {
        coin: "BTC".into(),
        time_ms: 0,
        bids: bids.iter().map(|(p, s)| level(*p, *s)).collect(),
        asks: asks.iter().map(|(p, s)| level(*p, *s)).collect(),
    }
}

fn print(px: f64, sz: f64, buy: bool) -> Trade {
    Trade {
        coin: "BTC".into(),
        side: if buy { "B" } else { "A" }.into(),
        px: d(px),
        sz: d(sz),
        time: 0,
        tid: 0,
        users: None,
    }
}

#[test]
fn imbalance_weighs_the_touch_most() {
    let even = book(
        &[(99.0, 10.0), (98.0, 10.0)],
        &[(101.0, 10.0), (102.0, 10.0)],
    );
    let obi = weighted_obi(&even.bids, &even.asks, 10, 5.0).unwrap();
    assert!(obi.abs() < 0.02, "{obi}");
    // twice the size at the best bid: clearly positive
    let heavy = book(
        &[(99.0, 20.0), (98.0, 10.0)],
        &[(101.0, 10.0), (102.0, 10.0)],
    );
    assert!(weighted_obi(&heavy.bids, &heavy.asks, 10, 5.0).unwrap() > 0.25);
    // the same extra size far from the mid barely counts
    let far = book(
        &[(99.0, 10.0), (90.0, 1_000.0)],
        &[(101.0, 10.0), (102.0, 10.0)],
    );
    let far_obi = weighted_obi(&far.bids, &far.asks, 10, 5.0).unwrap();
    assert!(
        far_obi.abs() < 0.05,
        "a level 1,000 bps away weighs 2^-200: {far_obi}"
    );
    // a long half life counts it again
    assert!(weighted_obi(&far.bids, &far.asks, 10, 5_000.0).unwrap() > 0.5);
    // only the asked levels count
    let deep = book(&[(99.0, 10.0), (98.9, 500.0)], &[(101.0, 10.0)]);
    assert!(weighted_obi(&deep.bids, &deep.asks, 1, 5.0).unwrap().abs() < 0.02);
    // no side, no value; bounds hold
    assert_eq!(weighted_obi(&[], &even.asks, 10, 5.0), None);
    let one_sided = book(&[(99.0, 10.0)], &[(101.0, 0.0)]);
    assert_eq!(
        weighted_obi(&one_sided.bids, &one_sided.asks, 10, 5.0),
        Some(1.0)
    );
    assert_eq!(weighted_obi(&even.bids, &even.asks, 10, 0.0), None);
}

#[test]
fn vpin_is_the_mean_imbalance_of_full_buckets() {
    let mut vpin = Vpin::new(10_000.0, 10);
    assert_eq!(vpin.value(), None);
    // balanced buckets: buy 5k then sell 5k, five times
    for _ in 0..5 {
        vpin.on_print(5_000.0, true);
        vpin.on_print(5_000.0, false);
    }
    assert_eq!(vpin.buckets(), 5);
    assert!(vpin.value().unwrap() < 1e-9);
    // five one-sided buckets: the mean over ten is a half
    for _ in 0..5 {
        vpin.on_print(10_000.0, true);
    }
    assert!((vpin.value().unwrap() - 0.5).abs() < 1e-9);
    // ten more one-sided: the balanced ones have left the window
    vpin.on_print(100_000.0, false);
    assert!((vpin.value().unwrap() - 1.0).abs() < 1e-9);
    // a print larger than a bucket spills over: 25k = two full buckets and half of the third
    let mut vpin = Vpin::new(10_000.0, 10);
    vpin.on_print(25_000.0, true);
    assert_eq!(vpin.buckets(), 2);
    assert!((vpin.filling() - 0.5).abs() < 1e-9);
    // a bucket below the floor is raised to it; bad prints are ignored
    assert_eq!(Vpin::new(10.0, 10).bucket_usd(), VPIN_MIN_BUCKET_USD);
    let mut vpin = Vpin::new(10_000.0, 10);
    vpin.on_print(f64::NAN, true);
    vpin.on_print(-5.0, true);
    assert_eq!(vpin.filling(), 0.0);
    assert_eq!(Vpin::bucket_for(43_200_000_000.0), 1_000_000.0);
}

/// The ring's running sum against a recomputation from every bucket, over random prints.
#[test]
fn vpin_window_matches_an_independent_count() {
    let mut seed = 0x1234_5678_9abc_def0u64;
    let mut rand = move || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    for window in [1usize, 5, 30, 64] {
        let bucket = 7_500.0;
        let mut vpin = Vpin::new(bucket, window);
        let (mut buy, mut sell) = (0.0f64, 0.0f64);
        let mut closed: Vec<f64> = Vec::new();
        for _ in 0..20_000 {
            let usd = (rand() % 9_000) as f64 + 1.0;
            let is_buy = rand() % 3 != 0;
            vpin.on_print(usd, is_buy);
            // the same pour, written plainly
            let mut left = usd;
            while left > 0.0 {
                let part = left.min(bucket - buy - sell);
                if is_buy {
                    buy += part
                } else {
                    sell += part
                }
                left -= part;
                if buy + sell >= bucket * (1.0 - 1e-12) {
                    closed.push(((buy - sell).abs() / bucket).min(1.0));
                    buy = 0.0;
                    sell = 0.0;
                }
            }
            let tail = &closed[closed.len().saturating_sub(window)..];
            if tail.len() >= VPIN_MIN_BUCKETS.min(window) {
                let want = tail.iter().sum::<f64>() / tail.len() as f64;
                assert!(
                    (vpin.value().unwrap() - want).abs() < 1e-9,
                    "window {window}"
                );
            } else {
                assert_eq!(vpin.value(), None);
            }
        }
    }
}

#[test]
fn a_level_that_takes_twice_what_it_shows_and_holds_absorbed() {
    let mut micro = Microstructure::new(14_400_000.0); // absorption from $5,000
    let quote = |bid_sz: f64| book(&[(100.0, bid_sz), (99.9, 50.0)], &[(100.1, 50.0)]);
    micro.on_book(&quote(100.0), 0.1, 0); // $10,000 shown at the bid
                                          // sells of $25,000 into 100.0 while it keeps refilling to ~$8,000-10,000
    for i in 0..5 {
        micro.on_trade(&print(100.0, 50.0, false), 100 + i * 100);
        micro.on_book(&quote(90.0), 0.1, 150 + i * 100);
    }
    let events: Vec<&AbsorptionEvent> = micro.absorptions().collect();
    assert_eq!(events.len(), 1, "{events:?}");
    let event = events[0];
    assert_eq!((event.side, event.px), (BookSide::Bid, 100.0));
    assert!(event.hit_usd >= 20_000.0 && (event.shown_usd - 10_000.0).abs() < 1e-6);
    assert_eq!(micro.absorbing(event.at_ms + 1_000), Some(BookSide::Bid));
    assert_eq!(micro.absorbing(event.at_ms + ABSORPTION_TTL_MS + 1), None);
    // more sells into the same level in the same window: no second event
    micro.on_trade(&print(100.0, 100.0, false), 700);
    assert_eq!(micro.absorptions().count(), 1);
}

#[test]
fn a_level_that_gives_way_did_not_absorb() {
    // the bid is eaten and not refilled: a sweep, not absorption
    let mut micro = Microstructure::new(14_400_000.0);
    micro.on_book(&book(&[(100.0, 100.0)], &[(100.1, 50.0)]), 0.1, 0);
    micro.on_trade(&print(100.0, 100.0, false), 100);
    micro.on_book(&book(&[(100.0, 10.0)], &[(100.1, 50.0)]), 0.1, 150);
    micro.on_trade(&print(100.0, 120.0, false), 200);
    micro.on_book(&book(&[(100.0, 5.0)], &[(100.1, 50.0)]), 0.1, 250);
    assert_eq!(
        micro.absorptions().count(),
        0,
        "the shown size fell under half its high"
    );
    // the bid breaks two ticks: the window starts again at the new level
    let mut micro = Microstructure::new(14_400_000.0);
    micro.on_book(&book(&[(100.0, 100.0)], &[(100.1, 50.0)]), 0.1, 0);
    micro.on_trade(&print(100.0, 150.0, false), 100);
    micro.on_book(&book(&[(99.8, 100.0)], &[(99.9, 50.0)]), 0.1, 150);
    micro.on_trade(&print(100.0, 150.0, false), 200);
    assert_eq!(micro.absorptions().count(), 0);
    // buys into the ask are resistance
    let mut micro = Microstructure::new(14_400_000.0);
    micro.on_book(&book(&[(99.9, 50.0)], &[(100.0, 100.0)]), 0.1, 0);
    micro.on_trade(&print(100.0, 250.0, true), 100);
    micro.on_book(&book(&[(99.9, 50.0)], &[(100.0, 95.0)]), 0.1, 150);
    let event = micro.absorptions().next().copied().unwrap();
    assert_eq!(event.side, BookSide::Ask);
    // aggressive flow below the floor never counts
    let mut micro = Microstructure::new(14_400_000.0);
    micro.on_book(&book(&[(100.0, 1.0)], &[(100.1, 50.0)]), 0.1, 0);
    micro.on_trade(&print(100.0, 40.0, false), 100);
    micro.on_book(&book(&[(100.0, 1.0)], &[(100.1, 50.0)]), 0.1, 150);
    assert_eq!(
        micro.absorptions().count(),
        0,
        "$4,000 of sells is under the $5,000 floor"
    );
}

#[test]
fn signals_bring_the_three_together_and_stay_bounded() {
    let mut micro = Microstructure::new(1_440_000.0); // the smallest bucket, $1,000
    let mut seed = 7u64;
    let mut now = 0;
    for _ in 0..50_000 {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        now += 20;
        let mid = 100.0 + ((seed >> 40) % 50) as f64 / 10.0;
        let bid_sz = 1.0 + ((seed >> 20) % 100) as f64;
        micro.on_book(
            &book(&[(mid - 0.05, bid_sz)], &[(mid + 0.05, 50.0)]),
            0.1,
            now,
        );
        micro.on_trade(
            &print(
                mid - 0.05,
                ((seed >> 8) % 30) as f64 + 1.0,
                seed.is_multiple_of(2),
            ),
            now,
        );
        let s = micro.signals(now);
        assert!(s.obi.is_none_or(|v| (-1.0..=1.0).contains(&v)));
        assert!(s.vpin.is_none_or(|v| (0.0..=1.0).contains(&v)));
    }
    assert!(micro.signals(now).vpin.is_some());
    assert!(micro.absorptions().count() <= ABSORPTIONS_KEPT);
}
