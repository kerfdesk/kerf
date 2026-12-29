// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use crate::sim_desk::{d, route, Desk, IO, XYZ};
use crate::venue::Route;
use crate::{parse_cloid, Tif};
use hl_core::book::Level;
use hl_core::builder::FeeTier;

const MINUTE: u64 = 60_000;

fn config(total: &str, duration_ms: u64, interval_ms: Option<u64>) -> TwapConfig {
    TwapConfig {
        leave_rest: false,
        total_sz: d(total),
        duration_ms,
        slice_interval_ms: interval_ms,
        randomize: false,
        mode: SliceMode::StrictPassive,
        seed: 1,
        taker_fee: 0.00045,
        maker_fee: 0.00015,
        fee: FeeStamp::published(FeeTier::Standard),
        adaptive: None,
    }
}

fn quoting() -> RouterConfig {
    let mut cfg = RouterConfig::new(true, Decimal::ZERO);
    cfg.min_requote_ms = 0;
    cfg.shield.enabled = false;
    cfg
}

fn start_on(desk: &mut Desk, route: &Route, cfg: TwapConfig, quoting: RouterConfig) -> PassiveTwap {
    start_at(desk, route, cfg, quoting, (3, 141.65))
}

fn start_at(
    desk: &mut Desk,
    route: &Route,
    cfg: TwapConfig,
    quoting: RouterConfig,
    (szd, ref_px): (u32, f64),
) -> PassiveTwap {
    let venues = route
        .legs()
        .iter()
        .enumerate()
        .map(|(i, leg)| {
            let spec = desk
                .markets
                .iter()
                .find(|m| m.def.coin == leg.coin())
                .unwrap()
                .spec
                .clone();
            RouterVenue::new(
                leg,
                40 + i as u32,
                spec,
                FeeStamp::published(FeeTier::Standard),
            )
            .unwrap()
        })
        .collect();
    let mut twap = PassiveTwap::new(1, cfg, quoting, venues, szd, ref_px, desk.now).unwrap();
    desk.books(&mut twap);
    twap
}

fn start(cfg: TwapConfig, quoting: RouterConfig) -> (Desk, PassiveTwap) {
    let mut desk = Desk::new(11, &[XYZ]);
    let twap = start_on(&mut desk, &Route::solo("xyz:NVDA"), cfg, quoting);
    (desk, twap)
}

fn exposure(desk: &Desk) -> Decimal {
    desk.filled_total() + desk.resting_total()
}

fn iocs(desk: &Desk) -> Vec<(Decimal, Decimal)> {
    desk.sent
        .iter()
        .filter_map(|c| {
            if let ExecCmd::Place {
                tif: Tif::Ioc,
                px,
                sz,
                ..
            } = c
            {
                Some((*px, *sz))
            } else {
                None
            }
        })
        .collect()
}

#[test]
fn plans_follow_duration_and_size() {
    let plan = |usd: f64, minutes: u64, interval: Option<u64>| {
        plan_slices(usd, minutes * MINUTE, interval).unwrap()
    };
    assert_eq!(
        (
            plan(100_000.0, 5, None).slices,
            plan(100_000.0, 5, None).interval_ms
        ),
        (20, 15_000)
    );
    assert_eq!(
        (
            plan(100_000.0, 30, None).slices,
            plan(100_000.0, 30, None).interval_ms
        ),
        (20, 90_000)
    );
    assert_eq!(
        (
            plan(100_000.0, 60, None).slices,
            plan(100_000.0, 60, None).interval_ms
        ),
        (20, 180_000)
    );
    // four hours: windows no longer than five minutes
    assert_eq!(
        (
            plan(100_000.0, 240, None).slices,
            plan(100_000.0, 240, None).interval_ms
        ),
        (48, 300_000)
    );
    assert_eq!(plan(100_000.0, 15, Some(60_000)).slices, 15);
    assert_eq!(plan(100_000.0, 1_440, Some(5_000)).slices, MAX_SLICES);
    // a small order gets fewer slices: each one is worth at least $12.50
    assert_eq!(plan(40.0, 60, None).slices, 3);
    assert_eq!(plan(10.0, 60, None).slices, 1);
    assert_eq!(plan(40.0, 60, None).interval_ms, 20 * MINUTE);
    for (usd, ms, interval) in [
        (9.99, 5 * MINUTE, None),
        (f64::NAN, 5 * MINUTE, None),
        (1e3, 59_999, None),
        (1e3, 25 * 60 * MINUTE, None),
        (1e3, 5 * MINUTE, Some(4_999)),
    ] {
        assert!(
            plan_slices(usd, ms, interval).is_err(),
            "{usd} {ms} {interval:?}"
        );
    }
}

#[test]
fn even_slices_add_up_to_the_total() {
    let (mut desk, mut twap) = start(config("2", 10 * MINUTE, Some(MINUTE)), quoting());
    assert_eq!(twap.plan().slices, 10);
    let mut releases = Vec::new();
    // the first slice went out with the first book
    let mut last = twap.released();
    assert_eq!(last, d("0.2"));
    for _ in 0..(10 * MINUTE / 50 + 40) {
        desk.run(&mut twap, 50);
        if twap.released() != last {
            releases.push((twap.elapsed_ms(), twap.released() - last));
            last = twap.released();
        }
        // every slice fills soon after it is shown
        desk.hit(&mut twap, "xyz:NVDA", d("100"));
        assert!(exposure(&desk) <= d("2"));
    }
    assert_eq!(releases.len(), 9);
    assert!(
        releases.iter().all(|(_, sz)| *sz == d("0.2")),
        "{releases:?}"
    );
    assert!(
        releases
            .iter()
            .enumerate()
            .all(|(i, (at, _))| *at == (i as u64 + 1) * MINUTE),
        "{releases:?}"
    );
    assert_eq!((twap.released(), desk.filled_total()), (d("2"), d("2")));
    assert_eq!(
        (twap.outcome(), twap.snapshot().reason.as_str()),
        (Some(ChaseOutcome::Done), "filled")
    );
    assert!(iocs(&desk).is_empty(), "strict passive never takes");
}

#[test]
fn random_slices_stay_in_their_bounds() {
    for seed in 0..40u64 {
        let mut cfg = config("3", 10 * MINUTE, Some(30_000));
        cfg.randomize = true;
        cfg.seed = seed;
        let (mut desk, mut twap) = start(cfg, quoting());
        let slices = twap.plan().slices;
        let mut releases: Vec<(u64, Decimal, Decimal, u64)> = Vec::new();
        let mut last = Decimal::ZERO;
        let note = |twap: &PassiveTwap, last: &mut Decimal, releases: &mut Vec<_>| {
            if twap.released() != *last {
                let left_before = d("3") - *last;
                let slices_left = slices - releases.len() as u64;
                releases.push((
                    twap.elapsed_ms(),
                    twap.released() - *last,
                    left_before,
                    slices_left,
                ));
                *last = twap.released();
            }
        };
        note(&twap, &mut last, &mut releases);
        while !twap.is_terminal() && twap.elapsed_ms() < 10 * MINUTE {
            desk.run(&mut twap, 50);
            note(&twap, &mut last, &mut releases);
            desk.hit(&mut twap, "xyz:NVDA", d("100"));
        }
        assert_eq!(twap.released(), d("3"), "seed {seed}");
        assert_eq!(releases.len() as u64, slices, "seed {seed}");
        for (i, (at, sz, left, slices_left)) in releases.iter().enumerate() {
            let even = to_f64(*left) / *slices_left as f64;
            if *slices_left > 1 {
                // within 15 % of an even share (plus a lot of rounding)
                assert!(
                    to_f64(*sz) >= even * 0.85 - 0.001 && to_f64(*sz) <= even * 1.15 + 0.001,
                    "seed {seed} slice {i}: {sz} vs {even}"
                );
            }
            assert!(to_f64(*sz) * 141.64 >= 10.0, "seed {seed} slice {i}: {sz}");
            // within 20 % of a window around its place on the grid, to the tick
            let grid = i as u64 * 30_000;
            assert!(
                at.abs_diff(grid) <= 6_000 + 50,
                "seed {seed} slice {i}: at {at}, grid {grid}"
            );
        }
        assert!(
            releases.windows(2).any(|w| w[0].1 != w[1].1),
            "seed {seed}: sizes vary"
        );
        assert_eq!(desk.filled_total(), d("3"), "seed {seed}");
    }
}

#[test]
fn unfilled_slice_is_worked_with_the_next() {
    let (mut desk, mut twap) = start(config("2", 10 * MINUTE, Some(MINUTE)), quoting());
    assert_eq!(desk.resting("xyz:NVDA"), d("0.2"));
    desk.run(&mut twap, MINUTE + 100);
    assert_eq!(
        (twap.released(), desk.resting("xyz:NVDA")),
        (d("0.4"), d("0.4"))
    );
    desk.hit(&mut twap, "xyz:NVDA", d("0.3"));
    desk.run(&mut twap, MINUTE);
    assert_eq!(
        (
            twap.released(),
            desk.resting("xyz:NVDA"),
            desk.filled_total()
        ),
        (d("0.6"), d("0.3"), d("0.3"))
    );
    assert!(iocs(&desk).is_empty());
    let snapshot = twap.snapshot();
    assert_eq!(
        (
            snapshot.slices_released,
            snapshot.phase,
            snapshot.filled_sz.as_str()
        ),
        (3, "working", "0.3")
    );
    assert!(snapshot.next_slice_in_ms.is_some_and(|ms| ms < MINUTE));
}

#[test]
fn catch_up_starts_at_eighty_percent() {
    let mut cfg = config("2", 10 * MINUTE, Some(MINUTE));
    cfg.mode = SliceMode::CatchUp;
    let (mut desk, mut twap) = start(cfg, quoting());
    desk.run(&mut twap, 47_000);
    assert!(
        iocs(&desk).is_empty(),
        "passive for the first 80 % of the window"
    );
    assert_eq!(desk.resting("xyz:NVDA"), d("0.2"));
    desk.run(&mut twap, 2_000);
    assert_eq!(iocs(&desk).len(), 1);
    assert_eq!(iocs(&desk)[0].1, d("0.2"));
    assert_eq!(
        (desk.filled_total(), desk.resting_total()),
        (d("0.2"), Decimal::ZERO)
    );
    // half of the second slice fills passively: the catch-up takes the other half
    desk.run(&mut twap, 12_000);
    assert_eq!(desk.resting("xyz:NVDA"), d("0.2"));
    desk.hit(&mut twap, "xyz:NVDA", d("0.1"));
    desk.run(&mut twap, 49_000);
    assert_eq!(
        iocs(&desk).iter().map(|i| i.1).collect::<Vec<_>>(),
        [d("0.2"), d("0.1")]
    );
    assert_eq!(desk.filled_total(), d("0.4"));
    assert!(exposure(&desk) <= twap.released());
}

#[test]
fn catch_up_never_pays_beyond_the_price_guard() {
    let mut cfg = config("2", 10 * MINUTE, Some(MINUTE));
    cfg.mode = SliceMode::CatchUp;
    let mut quoting = quoting();
    // the bid is 141.64, the ask 141.66: resting is allowed, taking is not
    quoting.price_limit = Some(d("141.65"));
    let (mut desk, mut twap) = start(cfg, quoting);
    desk.run(&mut twap, 3 * MINUTE);
    assert!(iocs(&desk).is_empty());
    assert_eq!(
        (desk.filled_total(), desk.resting("xyz:NVDA")),
        (Decimal::ZERO, d("0.8"))
    );
    for cmd in &desk.sent {
        if let ExecCmd::Place { px, .. } | ExecCmd::Modify { px, .. } = cmd {
            assert!(*px <= d("141.65"), "{cmd:?}");
        }
    }
}

#[test]
fn price_guard_stops_the_clock() {
    let mut quoting = quoting();
    quoting.price_limit = Some(d("141.70"));
    let (mut desk, mut twap) = start(config("2", 10 * MINUTE, Some(MINUTE)), quoting);
    desk.run(&mut twap, 30_000);
    let before = twap.elapsed_ms();
    // the market leaves above the cap for five minutes
    desk.shift("xyz:NVDA", 30);
    desk.run(&mut twap, 5 * MINUTE);
    let snapshot = twap.snapshot();
    assert_eq!(
        (snapshot.phase, snapshot.pause_reason),
        ("paused", Some("guard"))
    );
    assert!(
        twap.elapsed_ms() - before <= 100,
        "the clock stood still: {} -> {}",
        before,
        twap.elapsed_ms()
    );
    assert_eq!(
        (twap.released(), desk.resting_total()),
        (d("0.2"), Decimal::ZERO)
    );
    // back: it goes on where it stopped, one slice at a time
    desk.shift("xyz:NVDA", -30);
    desk.run(&mut twap, 2_000);
    assert_eq!(
        (twap.released(), desk.resting("xyz:NVDA")),
        (d("0.2"), d("0.2"))
    );
    desk.run(&mut twap, 30_000);
    assert_eq!(twap.released(), d("0.4"));
    assert!(!twap.is_terminal());
}

#[test]
fn wide_spread_stops_the_clock() {
    let mut quoting = quoting();
    quoting.max_spread_bps = Some(3.0);
    let (mut desk, mut twap) = start(config("2", 10 * MINUTE, Some(MINUTE)), quoting);
    desk.run(&mut twap, 10_000);
    desk.market("xyz:NVDA").spread = 10; // 7 bps
    desk.shift("xyz:NVDA", 0);
    desk.run(&mut twap, 3 * MINUTE);
    assert_eq!(twap.snapshot().pause_reason, Some("spread"));
    assert!(
        twap.elapsed_ms() <= 10_100
            && twap.released() == d("0.2")
            && desk.resting_total().is_zero()
    );
    desk.market("xyz:NVDA").spread = 2;
    desk.shift("xyz:NVDA", 0);
    desk.run(&mut twap, 52_000);
    assert_eq!(twap.released(), d("0.4"));
}

#[test]
fn stale_data_pause_resumes_without_a_burst() {
    let (mut desk, mut twap) = start(config("2", 10 * MINUTE, Some(MINUTE)), quoting());
    desk.run(&mut twap, 30_000);
    // the host: market data went stale (a dropped socket), for four minutes
    let commands = twap.set_paused("xyz:NVDA", true, desk.now);
    desk.handle(&mut twap, commands);
    for _ in 0..(4 * MINUTE / 50) {
        desk.now += 50;
        desk.tick(&mut twap);
    }
    assert_eq!(twap.snapshot().pause_reason, Some("paused"));
    assert_eq!(
        (twap.released(), desk.resting_total()),
        (d("0.2"), Decimal::ZERO)
    );
    assert!(twap.elapsed_ms() <= 30_050);
    // back: the first slice is quoted again; the four slices it "missed" do not all come out
    let commands = twap.set_paused("xyz:NVDA", false, desk.now);
    desk.handle(&mut twap, commands);
    desk.run(&mut twap, 5_000);
    assert_eq!(
        (twap.released(), desk.resting("xyz:NVDA")),
        (d("0.2"), d("0.2"))
    );
    desk.run(&mut twap, 26_000);
    assert_eq!(
        twap.released(),
        d("0.4"),
        "the second slice, a window after the first on the task's clock"
    );
    assert_eq!(exposure(&desk), d("0.4"));
}

#[test]
fn clock_jumps_do_not_release_slices() {
    let (mut desk, mut twap) = start(config("2", 10 * MINUTE, Some(MINUTE)), quoting());
    desk.run(&mut twap, 10_000);
    // the machine slept for an hour: one tick, at most one second of schedule
    desk.now += 60 * MINUTE;
    desk.books(&mut twap);
    desk.tick(&mut twap);
    assert!(twap.elapsed_ms() <= 11_050 && twap.released() == d("0.2") && !twap.is_terminal());
    // the clock steps back: nothing breaks, the schedule goes on
    desk.now -= 30 * MINUTE;
    desk.run(&mut twap, 51_000);
    assert_eq!(twap.released(), d("0.4"));
}

#[test]
fn saved_vs_taking_each_slice() {
    let (mut desk, mut twap) = {
        let mut desk = Desk::new(11, &[XYZ]);
        // a known book: taking 0.2 walks two ask levels
        let level = |px: &str, sz: &str| Level {
            px: d(px),
            sz: d(sz),
            n: 1,
        };
        let market = desk.market("xyz:NVDA");
        market.ext_bids = vec![level("141.64", "5"), level("141.63", "5")];
        market.ext_asks = vec![level("141.66", "0.15"), level("141.70", "5")];
        let mut cfg = config("0.2", 5 * MINUTE, None);
        cfg.mode = SliceMode::CatchUp;
        let twap = start_on(&mut desk, &Route::solo("xyz:NVDA"), cfg, quoting());
        (desk, twap)
    };
    assert_eq!(twap.plan().slices, 2, "$28 makes two slices");
    let slice = twap.released();
    assert_eq!(slice, d("0.1"));
    let benchmark = twap.slice_benchmark().unwrap();
    assert!((benchmark.benchmark_px - 141.66).abs() < 1e-9 && benchmark.benchmark_complete);
    // the slice fills as a maker at the bid
    desk.hit(&mut twap, "xyz:NVDA", d("0.1"));
    let saved = twap.savings();
    let price = (141.66 - 141.64) * 0.1;
    let fees = 0.00045 * 141.66 * 0.1 - (0.00015 + 0.00005) * 141.64 * 0.1;
    assert!(
        (saved.price_saved_usd - price).abs() < 1e-9 && (saved.fee_saved_usd - fees).abs() < 1e-9,
        "{saved:?}"
    );
    assert!((saved.saved_usd - (price + fees)).abs() < 1e-9);
    assert!((saved.saved_bps - (price + fees) / (141.66 * 0.1) * 10_000.0).abs() < 1e-6);
    assert!((saved.builder_fee_usd - 0.00005 * 141.64 * 0.1).abs() < 1e-12);

    // the second slice is taken by the catch-up: no price saved against its own benchmark,
    // and the builder fee on top of the taker fee is a cost
    desk.run(&mut twap, 5 * MINUTE);
    assert_eq!(desk.filled_total(), d("0.2"));
    let all = twap.savings();
    let taker_cost = -0.00005 * 141.66 * 0.1;
    assert!(
        (all.saved_usd - (price + fees + taker_cost)).abs() < 1e-9,
        "{all:?}"
    );
    assert!((all.filled_usd - (14.164 + 14.166)).abs() < 1e-9);
    assert_eq!(twap.snapshot().savings, all);
}

#[test]
fn time_up_ends_the_task() {
    let (mut desk, mut twap) = start(config("2", 2 * MINUTE, Some(30_000)), quoting());
    desk.hit(&mut twap, "xyz:NVDA", d("0.3"));
    desk.run(&mut twap, 2 * MINUTE + 1_000);
    assert_eq!(twap.outcome(), Some(ChaseOutcome::Done));
    assert_eq!(twap.snapshot().reason, "time is up: 0.3 of 2 filled");
    assert_eq!(desk.resting_total(), Decimal::ZERO);
    let before = desk.sent.len();
    desk.run(&mut twap, 5_000);
    assert_eq!(desk.sent.len(), before, "nothing after the end");

    let (mut desk, mut twap) = start(config("2", 2 * MINUTE, Some(30_000)), quoting());
    desk.run(&mut twap, 2 * MINUTE + 1_000);
    assert_eq!(
        (twap.outcome(), twap.snapshot().reason.as_str()),
        (Some(ChaseOutcome::Canceled), "time is up: 0 of 2 filled")
    );
}

#[test]
fn cancel_keeps_what_filled() {
    let (mut desk, mut twap) = start(config("2", 10 * MINUTE, Some(MINUTE)), quoting());
    desk.hit(&mut twap, "xyz:NVDA", d("0.15"));
    let commands = twap.cancel(desk.now);
    desk.handle(&mut twap, commands);
    desk.run(&mut twap, 1_000);
    assert_eq!(
        (twap.outcome(), twap.filled(), desk.resting_total()),
        (Some(ChaseOutcome::Canceled), d("0.15"), Decimal::ZERO)
    );
    desk.run(&mut twap, 2 * MINUTE);
    assert_eq!(twap.released(), d("0.2"), "no slice after a cancel");
}

#[test]
fn split_twap_works_two_deployers() {
    let mut desk = Desk::new(11, &[XYZ, IO]);
    let mut twap = start_on(
        &mut desk,
        &route(&[("xyz:NVDA", 1), ("io:NVDA", 1)]),
        config("4", 10 * MINUTE, Some(MINUTE)),
        quoting(),
    );
    assert_eq!(
        (desk.resting("xyz:NVDA"), desk.resting("io:NVDA")),
        (d("0.2"), d("0.2"))
    );
    // io's data goes stale: the task goes on with xyz alone, clock running
    let commands = twap.set_paused("io:NVDA", true, desk.now);
    desk.handle(&mut twap, commands);
    desk.run(&mut twap, MINUTE + 1_000);
    assert_eq!(
        (
            twap.released(),
            desk.resting("io:NVDA"),
            desk.resting("xyz:NVDA")
        ),
        (d("0.8"), Decimal::ZERO, d("0.8"))
    );
    let snapshot = twap.snapshot();
    assert_eq!((snapshot.phase, snapshot.pause_reason), ("working", None));
    assert_eq!(
        snapshot
            .router
            .legs
            .iter()
            .map(|l| l.state)
            .collect::<Vec<_>>(),
        ["working", "paused"]
    );
    // every order carries its own venue's engine id
    for cmd in &desk.sent {
        let ExecCmd::Place { cloid, coin, .. } = cmd else {
            continue;
        };
        let id = parse_cloid(cloid).unwrap().0;
        assert_eq!(id, if coin == "xyz:NVDA" { 40 } else { 41 });
    }
}

#[test]
fn never_fills_more_than_the_total() {
    for seed in 0..30u64 {
        let mut desk = Desk::new(seed, &[XYZ, IO]);
        let mut cfg = config("1.5", 3 * MINUTE, Some(15_000));
        cfg.randomize = true;
        cfg.seed = seed;
        cfg.mode = if seed % 2 == 0 {
            SliceMode::CatchUp
        } else {
            SliceMode::StrictPassive
        };
        let mut quoting = quoting();
        quoting.await_order_final = true;
        quoting.reprice_mode = crate::maker_chase::RepriceMode::CancelReplace;
        let mut twap = start_on(
            &mut desk,
            &route(&[("xyz:NVDA", 2), ("io:NVDA", 1)]),
            cfg,
            quoting,
        );
        desk.racy = true;
        desk.finals = true;
        let mut paused = false;
        for step in 0..(4 * MINUTE / 50) {
            desk.now += 50;
            if desk.rng.chance(0.3) {
                let coin = if desk.rng.chance(0.5) {
                    "xyz:NVDA"
                } else {
                    "io:NVDA"
                };
                let ticks = desk.rng.range(-2, 2) as i32;
                desk.shift(coin, ticks);
            }
            desk.books(&mut twap);
            desk.market_fills(&mut twap, 0.05);
            if desk.rng.chance(0.01) {
                paused = !paused;
                let commands = twap.set_paused("io:NVDA", paused, desk.now);
                desk.handle(&mut twap, commands);
            }
            desk.tick(&mut twap);
            assert!(
                desk.filled_total() <= d("1.5"),
                "seed {seed} step {step}: filled {}",
                desk.filled_total()
            );
            assert!(
                exposure(&desk)
                    <= twap.released().max(desk.filled_total()) + d("1.5") - twap.released(),
                "seed {seed} step {step}"
            );
        }
        assert!(
            twap.is_terminal(),
            "seed {seed}: {:?}",
            twap.snapshot().phase
        );
        assert_eq!(
            desk.resting_total(),
            Decimal::ZERO,
            "seed {seed}: nothing left on the books"
        );
        assert!(desk.idle() || desk.filled_total() <= d("1.5"));
    }
}

#[test]
fn refuses_what_cannot_be_sliced() {
    let desk = Desk::new(11, &[XYZ]);
    let venue = |desk: &Desk| {
        let route = Route::solo("xyz:NVDA");
        vec![RouterVenue::new(
            &route.legs()[0],
            40,
            desk.markets[0].spec.clone(),
            FeeStamp::published(FeeTier::Standard),
        )
        .unwrap()]
    };
    let new = |cfg: TwapConfig, px: f64| {
        PassiveTwap::new(1, cfg, quoting(), venue(&desk), 3, px, 0).map(|_| ())
    };
    assert!(new(config("0.05", 5 * MINUTE, None), 141.65)
        .unwrap_err()
        .contains("at least $10"));
    assert!(new(config("0", 5 * MINUTE, None), 141.65).is_err());
    assert!(new(config("1", 30_000, None), 141.65)
        .unwrap_err()
        .contains("1 minute"));
    assert!(new(config("1", 5 * MINUTE, None), f64::NAN).is_err());
    assert!(new(config("1", 5 * MINUTE, None), 0.0).is_err());
    assert!(PassiveTwap::new(
        1,
        config("1", 5 * MINUTE, None),
        quoting(),
        Vec::new(),
        3,
        141.65,
        0
    )
    .is_err());
}

/// Catch-up mode. While the catch-up pulls the passive order, the exchange refuses the
/// cancel five times with an error the chase does not know, and the chase gives the cancel up.
/// The TWAP must still end when its time is up.
#[test]
fn given_up_cancel_does_not_freeze_the_twap() {
    let mut cfg = config("2", 2 * MINUTE, Some(30_000));
    cfg.mode = SliceMode::CatchUp;
    let (mut desk, mut twap) = start(cfg, quoting());
    desk.run(&mut twap, 23_000);
    desk.faults.other_cancel = 1.0;
    desk.run(&mut twap, 40_000);
    desk.faults.other_cancel = 0.0;
    // three times its duration on a healthy network
    desk.run(&mut twap, 6 * MINUTE);
    let snapshot = twap.snapshot();
    println!(
        "phase {} elapsed {} of {} released {} filled {} leg {:?}",
        snapshot.phase,
        snapshot.elapsed_ms,
        snapshot.duration_ms,
        snapshot.released_sz,
        snapshot.filled_sz,
        snapshot
            .router
            .legs
            .iter()
            .map(|l| (l.state, l.chase.phase))
            .collect::<Vec<_>>()
    );
    assert!(
        twap.is_terminal(),
        "phase '{}' at {} ms of a {} ms schedule",
        snapshot.phase,
        snapshot.elapsed_ms,
        snapshot.duration_ms
    );
}

/// The host accepts a TWAP from $10; the router hands nothing below $10.50 to a venue.
/// Such a TWAP must be refused or fail - not end as "done / filled" without a single order.
#[test]
fn ten_dollar_twap_is_not_reported_as_filled() {
    let desk = Desk::new(11, &[XYZ]);
    let route = Route::solo("xyz:NVDA");
    let venues = vec![RouterVenue::new(
        &route.legs()[0],
        40,
        desk.markets[0].spec.clone(),
        FeeStamp::published(FeeTier::Standard),
    )
    .unwrap()];
    // what the host makes of "$10" at 141.65: 0.071 = $10.06
    let total = crate::size_for_usd(10.0, 141.65, 3);
    let mut cfg = config("1", 5 * MINUTE, None);
    cfg.total_sz = total;
    let mut desk = desk;
    let Ok(mut twap) = PassiveTwap::new(1, cfg, quoting(), venues, 3, 141.65, desk.now) else {
        return;
    };
    desk.books(&mut twap);
    desk.run(&mut twap, 2_000);
    let snapshot = twap.snapshot();
    println!(
        "outcome {:?} reason {:?} filled {} orders sent {}",
        snapshot.outcome,
        snapshot.reason,
        snapshot.filled_sz,
        desk.sent.len()
    );
    assert!(
        !(snapshot.outcome == Some(ChaseOutcome::Done) && desk.filled_total().is_zero()),
        "done with nothing filled: {:?}",
        snapshot.reason
    );
}

/// Split TWAP; the first venue's data goes stale (the host pauses it) and the market moves
/// on. The benchmark of the next slice must come from a live book, not from the paused venue's
/// last one.
#[test]
fn slice_benchmark_comes_from_a_live_book() {
    let mut desk = Desk::new(11, &[XYZ, IO]);
    let mut twap = start_on(
        &mut desk,
        &route(&[("xyz:NVDA", 1), ("io:NVDA", 1)]),
        config("4", 10 * MINUTE, Some(MINUTE)),
        quoting(),
    );
    // xyz's feed dies: the host pauses it and no book of it arrives any more
    let commands = twap.set_paused("xyz:NVDA", true, desk.now);
    desk.handle(&mut twap, commands);
    // the contract trades 1 % higher by the time the second slice is released
    desk.shift("io:NVDA", 142);
    for _ in 0..(MINUTE + 1_000) / 50 {
        desk.now += 50;
        let book = desk.book("io:NVDA");
        let commands = twap.on_book(&book, desk.now);
        desk.handle(&mut twap, commands);
        desk.tick(&mut twap);
    }
    assert_eq!(twap.released(), d("0.8"));
    let io_ask = to_f64(desk.market("io:NVDA").ask());
    let benchmark = twap.slice_benchmark().unwrap().benchmark_px;
    assert!(
        (benchmark / io_ask - 1.0).abs() < 0.002,
        "benchmark {benchmark} against a live ask of {io_ask}"
    );
}

/// The last fill arrives after the book that made the market "blocked" (spread guard): the
/// TWAP is filled in full and must end, not wait for the spread.
#[test]
fn filled_twap_ends_while_its_market_is_blocked() {
    let mut quoting = quoting();
    quoting.max_spread_bps = Some(3.0);
    let (mut desk, mut twap) = start(config("0.1", 5 * MINUTE, None), quoting);
    assert_eq!(
        (twap.plan().slices, desk.resting("xyz:NVDA")),
        (1, d("0.1"))
    );
    // someone sweeps the book: our order fills and the spread is wide. The book arrives first.
    desk.market("xyz:NVDA").spread = 10;
    desk.shift("xyz:NVDA", 0);
    let book = desk.book("xyz:NVDA");
    let cancel = twap.on_book(&book, desk.now);
    desk.hit_quietly(&mut twap, "xyz:NVDA", d("100"));
    desk.handle(&mut twap, cancel);
    assert_eq!((desk.filled_total(), twap.filled()), (d("0.1"), d("0.1")));
    desk.run(&mut twap, 10 * MINUTE);
    let snapshot = twap.snapshot();
    assert!(
        twap.is_terminal(),
        "filled {} of {}, phase '{}' ({:?})",
        snapshot.filled_sz,
        snapshot.total_sz,
        snapshot.phase,
        snapshot.pause_reason
    );
}

/// After the user's cancel no slice is released, however long the cancel takes.
#[test]
fn no_slice_is_released_after_the_cancel() {
    let (mut desk, mut twap) = start(config("2", 10 * MINUTE, Some(MINUTE)), quoting());
    desk.run(&mut twap, 50_000);
    assert_eq!(twap.released(), d("0.2"));
    // the exchange rate-limits us for a while: the cancel of the resting order is retried
    desk.faults.rate = 1.0;
    let commands = twap.cancel(desk.now);
    desk.handle(&mut twap, commands);
    desk.run(&mut twap, 25_000);
    desk.faults.rate = 0.0;
    desk.run(&mut twap, 30_000);
    let snapshot = twap.snapshot();
    assert_eq!(snapshot.outcome, Some(ChaseOutcome::Canceled));
    assert_eq!(
        (twap.released(), snapshot.slices_released),
        (d("0.2"), 1),
        "events: {:?}",
        snapshot
            .events
            .iter()
            .map(|e| e.text.clone())
            .collect::<Vec<_>>()
    );
}

/// Catch-up mode with the ask beyond the Price Guard: at 80 % of every window there is nothing
/// to take, so the resting order is not pulled for it. It keeps its place in the queue and the
/// next slice is added to it.
#[test]
fn empty_catch_up_pulls_no_order() {
    let mut cfg = config("2", 10 * MINUTE, Some(MINUTE));
    cfg.mode = SliceMode::CatchUp;
    let mut quoting = quoting();
    quoting.price_limit = Some(d("141.65"));
    let (mut desk, mut twap) = start(cfg, quoting);
    desk.run(&mut twap, 3 * MINUTE + 55_000);
    let pulled = desk
        .sent
        .iter()
        .filter(|c| matches!(c, ExecCmd::Cancel { .. } | ExecCmd::CancelByCloid { .. }))
        .count();
    assert_eq!(pulled, 0, "{:?}", desk.sent);
    assert!(iocs(&desk).is_empty());
    assert_eq!(
        (desk.filled_total(), desk.resting("xyz:NVDA")),
        (Decimal::ZERO, d("0.8"))
    );
    assert_eq!(twap.snapshot().router.stats.catch_ups, 0);
}

fn lvl(px: &str, sz: &str) -> Level {
    Level {
        px: d(px),
        sz: d(sz),
        n: 1,
    }
}

fn nvda(bids: &[(&str, &str)], asks: &[(&str, &str)]) -> L2Book {
    L2Book {
        coin: "xyz:NVDA".into(),
        time_ms: 0,
        bids: bids.iter().map(|(p, s)| lvl(p, s)).collect(),
        asks: asks.iter().map(|(p, s)| lvl(p, s)).collect(),
    }
}

/// A slice is a share of the size shown on the order's side near the mid; the levels further
/// away do not count; the cap and the $10 floor bound it.
#[test]
fn adaptive_slices_follow_the_depth_near_the_mid() {
    let a = AdaptiveSlice::default(); // 25 % within 10 bps
                                      // mid 141.65; the bids within 10 bps (141.51) are 141.64 x 100 and 141.60 x 50
    let book = nvda(
        &[("141.64", "100"), ("141.60", "50"), ("141.40", "5000")],
        &[("141.66", "100"), ("141.70", "50")],
    );
    let view = plan_adaptive(Some(&book), 141.65, true, a, 30_000, 0.0, 0.0);
    let depth = 141.64 * 100.0 + 141.60 * 50.0;
    assert!((view.depth_usd - depth).abs() < 1e-6, "{view:?}");
    let want = 0.25 * depth * (1.0 + 0.5 * view.urgency);
    assert!((view.slice_usd - want).abs() < 1e-6);
    assert!(!view.held_to_schedule);
    // a cap
    let capped = AdaptiveSlice {
        max_slice_usd: Some(500.0),
        ..a
    };
    assert_eq!(
        plan_adaptive(Some(&book), 141.65, true, capped, 30_000, 0.0, 0.0).slice_usd,
        500.0
    );
    // a thin book: never under the floor
    let thin = nvda(&[("141.64", "0.01")], &[("141.66", "0.01")]);
    assert_eq!(
        plan_adaptive(Some(&thin), 141.65, true, a, 30_000, 0.0, 0.0).slice_usd,
        MIN_SLICE_USD
    );
    // no book: the floor, and the schedule's window
    let blind = plan_adaptive(None, 141.65, true, a, 30_000, 0.0, 0.0);
    assert_eq!(
        (blind.slice_usd, blind.interval_ms, blind.obi),
        (MIN_SLICE_USD, 30_000, None)
    );
}

/// The book leaning toward the price leaving the order makes the slices come sooner (and larger);
/// leaning the order's way, later; a wide spread, later still; behind schedule, larger.
#[test]
fn adaptive_slices_hurry_when_the_book_leans_away() {
    let a = AdaptiveSlice::default();
    let bid_heavy = nvda(&[("141.64", "900")], &[("141.66", "100")]);
    let ask_heavy = nvda(&[("141.64", "100")], &[("141.66", "900")]);
    let buy_hurry = plan_adaptive(Some(&bid_heavy), 141.65, true, a, 30_000, 0.0, 0.0);
    let buy_wait = plan_adaptive(Some(&ask_heavy), 141.65, true, a, 30_000, 0.0, 0.0);
    assert!(buy_hurry.urgency > 0.5 && buy_wait.urgency < -0.5);
    assert!(
        buy_hurry.interval_ms < buy_wait.interval_ms,
        "{buy_hurry:?} {buy_wait:?}"
    );
    // a sell reads it the other way round
    let sell_hurry = plan_adaptive(Some(&ask_heavy), 141.65, false, a, 30_000, 0.0, 0.0);
    assert!(sell_hurry.urgency > 0.5);
    // a 14 bps spread lengthens the wait
    let wide = nvda(&[("141.55", "500")], &[("141.75", "500")]);
    let narrow = nvda(&[("141.64", "500")], &[("141.66", "500")]);
    assert!(
        plan_adaptive(Some(&wide), 141.65, true, a, 30_000, 0.0, 0.0).interval_ms
            > plan_adaptive(Some(&narrow), 141.65, true, a, 30_000, 0.0, 0.0).interval_ms
    );
    // the bounds of the wait hold
    let quick = AdaptiveSlice {
        min_interval_ms: 10_000,
        max_interval_ms: 12_000,
        ..a
    };
    for book in [&bid_heavy, &ask_heavy, &wide] {
        let v = plan_adaptive(Some(book), 141.65, true, quick, 30_000, 0.0, 0.0);
        assert!((10_000..=12_000).contains(&v.interval_ms));
    }
    // behind the even schedule by $3,000 on a thin book: the slice is raised to it
    let thin = nvda(&[("141.64", "1")], &[("141.66", "1")]);
    let late = plan_adaptive(Some(&thin), 141.65, true, a, 30_000, 0.0, 3_000.0);
    assert_eq!(late.slice_usd, 3_000.0);
    assert!(late.held_to_schedule);
    // settings out of range are refused
    assert!(AdaptiveSlice {
        depth_share: 0.0,
        ..a
    }
    .checked()
    .is_err());
    assert!(AdaptiveSlice {
        min_interval_ms: 1_000,
        ..a
    }
    .checked()
    .is_err());
    assert!(AdaptiveSlice {
        max_interval_ms: 4_000,
        ..a
    }
    .checked()
    .is_err());
    assert!(AdaptiveSlice {
        max_slice_usd: Some(5.0),
        ..a
    }
    .checked()
    .is_err());
    assert!(a.checked().is_ok());
}

/// An adaptive TWAP on the simulated exchange: it works the size within the duration, never
/// releases more than the total, and says what each slice was sized on.
#[test]
fn adaptive_twap_works_the_size_within_its_duration() {
    let mut cfg = config("40", 10 * MINUTE, None);
    cfg.adaptive = Some(AdaptiveSlice::default());
    let (mut desk, mut twap) = start(cfg, quoting());
    let first = twap
        .snapshot()
        .adaptive_last
        .expect("the first slice was sized on the book");
    assert!(first.depth_usd > 0.0 && first.slice_usd >= MIN_SLICE_USD);
    for _ in 0..(11 * MINUTE / 1_000) {
        desk.run(&mut twap, 1_000);
        desk.market_fills(&mut twap, 0.3);
        assert!(twap.released() <= twap.total_sz());
        assert!(exposure(&desk) <= twap.total_sz() + d("0.001"));
        if twap.is_terminal() {
            break;
        }
    }
    assert!(twap.is_terminal(), "{:?}", twap.snapshot().phase);
    assert_eq!(twap.released(), twap.total_sz());
    assert!(twap.elapsed_ms() <= 10 * MINUTE + 1_000);
    let snapshot = twap.snapshot();
    assert_eq!(snapshot.adaptive, Some(AdaptiveSlice::default()));
    assert!(snapshot
        .events
        .iter()
        .any(|e| e.text.contains("shown near the mid")));
}

/// The two-minute window of the default mode is not for adaptive slices: their gaps would all sit
/// at the longest one allowed.
#[test]
fn adaptive_slices_of_the_default_mode_keep_the_window_of_the_duration() {
    let mut cfg = config("40", 10 * MINUTE, None);
    cfg.mode = SliceMode::Carry;
    let (_, plain) = start(cfg.clone(), quoting());
    assert_eq!(plain.snapshot().slice_interval_ms, CARRY_INTERVAL_MS);
    cfg.adaptive = Some(AdaptiveSlice::default());
    let (_, twap) = start(cfg.clone(), quoting());
    let snapshot = twap.snapshot();
    assert!(snapshot.slice_interval_ms < AdaptiveSlice::default().max_interval_ms);
    // a window the person asked for stays theirs
    cfg.slice_interval_ms = Some(120_000);
    let (_, asked) = start(cfg, quoting());
    assert_eq!(asked.snapshot().slice_interval_ms, 120_000);
}

/// A deep book does not turn the TWAP into one order: a slice trades at most `pace_cap` times
/// the even schedule's pace over its gap, and says so.
#[test]
fn adaptive_slices_keep_to_the_pace_cap_on_a_deep_book() {
    let a = AdaptiveSlice::default(); // 25 % of the depth, pace cap 4
    let deep = nvda(&[("141.64", "50000")], &[("141.66", "50000")]);
    // $10,000 over 30 minutes: $5.56 a second
    let pace = 10_000.0 / 1_800_000.0;
    let view = plan_adaptive(Some(&deep), 141.65, true, a, 90_000, pace, 0.0);
    let want = 4.0 * pace * view.interval_ms as f64;
    assert!((view.slice_usd - want).abs() < 1e-6, "{view:?}");
    assert!(view.pace_capped && !view.held_to_schedule);
    assert!(view.slice_usd < 0.25 * view.depth_usd);
    // a looser cap lets more through, a book under the cap is not touched
    let loose = AdaptiveSlice {
        pace_cap: 20.0,
        ..a
    };
    assert!(
        plan_adaptive(Some(&deep), 141.65, true, loose, 90_000, pace, 0.0).slice_usd
            > view.slice_usd
    );
    let thin = nvda(&[("141.64", "0.5")], &[("141.66", "0.5")]);
    assert!(!plan_adaptive(Some(&thin), 141.65, true, a, 90_000, pace, 0.0).pace_capped);
    // behind the schedule the duration still wins over the cap
    let late = plan_adaptive(Some(&deep), 141.65, true, a, 90_000, pace, 5_000.0);
    assert_eq!(late.slice_usd, 5_000.0);
    assert!(late.held_to_schedule && !late.pace_capped);
    for cap in [0.5, 21.0, f64::NAN] {
        assert!(AdaptiveSlice { pace_cap: cap, ..a }.checked().is_err());
    }
}

fn carry(total: &str, minutes: u64) -> TwapConfig {
    let mut cfg = config(total, minutes * MINUTE, None);
    cfg.mode = SliceMode::Carry;
    cfg
}

#[test]
fn carry_is_the_default_in_two_minute_windows() {
    assert_eq!(SliceMode::default(), SliceMode::Carry);
    let (_, twap) = start(carry("2", 10), quoting());
    assert_eq!((twap.plan().slices, twap.plan().interval_ms), (5, 120_000));
    // a day keeps the window too
    let day = plan_slices(
        1e6,
        MAX_DURATION_MS,
        SliceMode::Carry.auto_interval_ms(false),
    )
    .unwrap();
    assert_eq!((day.slices, day.interval_ms), (720, 120_000));
    // a window asked for is kept
    let mut cfg = carry("2", 10);
    cfg.slice_interval_ms = Some(MINUTE);
    assert_eq!(start(cfg, quoting()).1.plan().slices, 10);
}

#[test]
fn carry_moves_what_is_left_into_the_next_slice_and_takes_only_at_the_end() {
    let (mut desk, mut twap) = start(carry("2", 10), quoting());
    assert_eq!(desk.resting("xyz:NVDA"), d("0.4"));
    desk.hit(&mut twap, "xyz:NVDA", d("0.1"));
    desk.run(&mut twap, 2 * MINUTE + 2_000);
    assert_eq!(twap.released(), d("0.8"));
    assert_eq!(
        desk.resting("xyz:NVDA"),
        d("0.7"),
        "the 0.3 left of the first slice are worked with the second"
    );
    desk.run(&mut twap, 7 * MINUTE + 50_000);
    assert!(iocs(&desk).is_empty(), "nothing is taken before the end");
    assert_eq!(desk.resting("xyz:NVDA"), d("1.9"));
    desk.run(&mut twap, 15_000);
    assert_eq!(
        iocs(&desk).iter().map(|i| i.1).sum::<Decimal>(),
        d("1.9"),
        "what is left at the end is taken, and no more"
    );
    assert_eq!(
        (twap.outcome(), twap.filled(), desk.resting_total()),
        (Some(ChaseOutcome::Done), d("2"), Decimal::ZERO)
    );
    let took = twap.finished_ms().unwrap() - twap.snapshot().started_ms;
    assert!(
        (10 * MINUTE..10 * MINUTE + 10_000).contains(&took),
        "over on time, not after {took} ms"
    );
}

#[test]
fn carry_quotes_a_tick_inside_the_spread_when_there_is_room() {
    let mut desk = Desk::new(11, &[XYZ]);
    let mut twap = start_on(
        &mut desk,
        &Route::solo("xyz:NVDA"),
        carry("2", 10),
        quoting(),
    );
    let quoted = |commands: &[ExecCmd]| {
        commands.iter().find_map(|c| match c {
            ExecCmd::Place { px, tif, .. } => Some((*px, *tif)),
            _ => None,
        })
    };
    let first = desk.sent.first().cloned().unwrap();
    let book = desk.book("xyz:NVDA");
    let (bid, ask) = (book.bids[0].px, book.asks[0].px);
    let (px, tif) = quoted(&[first]).unwrap();
    assert_eq!(tif, Tif::Alo);
    assert!(px < ask, "never across");
    let cancel = twap.cancel(desk.now);
    desk.handle(&mut twap, cancel);

    // a wide and a one-tick book, straight into a fresh task
    for (asks, want) in [("141.70", "141.61"), ("141.61", "141.60")] {
        let mut desk = Desk::new(11, &[XYZ]);
        let spec = desk.markets[0].spec.clone();
        let venue = RouterVenue::new(
            &Route::solo("xyz:NVDA").legs()[0],
            40,
            spec,
            FeeStamp::published(FeeTier::Standard),
        )
        .unwrap();
        let mut twap = PassiveTwap::new(
            1,
            carry("2", 10),
            quoting(),
            vec![venue],
            3,
            141.65,
            desk.now,
        )
        .unwrap();
        desk.now += 100;
        let mut sent = twap.on_book(&nvda(&[("141.60", "50")], &[(asks, "50")]), desk.now);
        sent.extend(twap.on_tick(desk.now + 100));
        assert_eq!(quoted(&sent), Some((d(want), Tif::Alo)), "ask {asks}");
    }
    assert!(bid < ask);
}

#[test]
fn carry_end_respects_the_price_guard() {
    let mut cfg = quoting();
    // the bid is within the guard, the other side is not: passive to the end, then nothing taken
    let mut probe = Desk::new(11, &[XYZ]);
    let book = probe.book("xyz:NVDA");
    cfg.price_limit = Some(book.bids[0].px);
    let (mut desk, mut twap) = start(carry("2", 4), cfg);
    desk.hit(&mut twap, "xyz:NVDA", d("0.3"));
    desk.run(&mut twap, 4 * MINUTE + 5_000);
    assert!(iocs(&desk).is_empty());
    assert_eq!(twap.snapshot().reason, "time is up: 0.3 of 2 filled");
    assert_eq!(
        (twap.outcome(), desk.resting_total()),
        (Some(ChaseOutcome::Done), Decimal::ZERO)
    );
}

#[test]
fn carry_canceled_during_its_last_take_never_takes_more_than_the_total() {
    for wait in [0u64, 50, 100, 200, 400] {
        let (mut desk, mut twap) = start(carry("2", 2), quoting());
        desk.run(&mut twap, 2 * MINUTE - 100);
        desk.run(&mut twap, wait);
        let commands = twap.cancel(desk.now);
        desk.handle(&mut twap, commands);
        desk.run(&mut twap, 30_000);
        assert!(twap.is_terminal());
        assert!(exposure(&desk) <= d("2"));
        assert_eq!(desk.resting_total(), Decimal::ZERO);
    }
}

/// Catch-up with adaptive slices: every slice, not only the first, waits as a maker for 80 % of
/// its own time before what is left of it is taken.
#[test]
fn catch_up_of_adaptive_slices_waits_for_each_slice() {
    let mut cfg = config("40", 60 * MINUTE, None);
    cfg.mode = SliceMode::CatchUp;
    cfg.adaptive = Some(AdaptiveSlice::default());
    let (mut desk, mut twap) = start(cfg, quoting());
    let (mut slices, mut taken, mut released_at) = (1, 0, 0);
    let mut checked = 0;
    for _ in 0..(20 * MINUTE / 100) {
        let wait = twap.snapshot().adaptive_last.map_or(0, |v| v.interval_ms);
        desk.run(&mut twap, 100);
        if iocs(&desk).len() > taken {
            taken = iocs(&desk).len();
            let waited = twap.elapsed_ms() - released_at;
            assert!(
                waited * 10 >= wait * 8 - 2_000,
                "slice {slices} was taken {waited} ms after its release, its time is {wait} ms"
            );
            checked += 1;
        }
        if twap.slices_released > slices {
            slices = twap.slices_released;
            released_at = twap.elapsed_ms();
        }
    }
    assert!(
        slices >= 4 && checked >= 3,
        "{slices} slices, {checked} taken"
    );
    // and the last one is still taken within the duration
    desk.run(&mut twap, 40 * MINUTE + 5_000);
    assert_eq!(twap.outcome(), Some(ChaseOutcome::Done));
    assert_eq!(twap.filled(), d("40"));
}

/// An adaptive slice is never smaller than the exchange takes as an order, whatever one lot of
/// the market is worth: rounded down to lots it came out as nothing, or under $10.
#[test]
fn adaptive_slices_are_never_below_the_minimum() {
    for (start, szd) in [("15", 0), ("7", 0), ("99000", 3), ("141.64", 3)] {
        let def = crate::fuzz_tests::MarketDef { szd, start, ..XYZ };
        let mid: f64 = start.parse().unwrap();
        let mut cfg = config("1", 60 * MINUTE, None);
        cfg.total_sz = px::round_sz(px::from_f64(1_000.0 / mid), szd);
        cfg.adaptive = Some(AdaptiveSlice {
            depth_share: 0.000_001,
            ..AdaptiveSlice::default()
        });
        let mut desk = Desk::new(11, &[def]);
        let route = Route::solo("xyz:NVDA");
        let twap = start_at(&mut desk, &route, cfg, quoting(), (szd, mid));
        assert_eq!(twap.snapshot().slices_released, 1);
        let usd = to_f64(twap.released()) * mid;
        assert!(
            usd >= 10.0,
            "a slice of ${usd:.2} at {start}, {szd} decimals"
        );
    }
}

#[path = "passive_twap_review_tests.rs"]
mod review;
