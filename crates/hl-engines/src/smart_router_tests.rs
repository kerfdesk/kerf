// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use crate::sim_desk::{d, route, Desk, IO, KM, XYZ};
use crate::venue::Route;
use hl_core::builder::FeeTier;

const FIRST_ID: u32 = 40;

fn venues(desk: &Desk, shares: &[(&str, u32)]) -> Vec<RouterVenue> {
    venues_of(desk, &route(shares))
}

fn venues_of(desk: &Desk, route: &Route) -> Vec<RouterVenue> {
    route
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
                FIRST_ID + i as u32,
                spec,
                FeeStamp::published(FeeTier::Standard),
            )
            .unwrap()
        })
        .collect()
}

fn config(is_buy: bool, total: &str) -> RouterConfig {
    let mut cfg = RouterConfig::new(is_buy, d(total));
    cfg.min_requote_ms = 0;
    cfg.shield.enabled = false;
    cfg
}

/// Three venues, 6 : 3 : 1, and a router that buys `total` on them.
fn three(total: &str) -> (Desk, SmartRouter) {
    let mut desk = Desk::new(7, &[XYZ, IO, KM]);
    let venues = venues(&desk, &[("xyz:NVDA", 6), ("io:NVDA", 3), ("km:NVDA", 1)]);
    let mut router = SmartRouter::new(1, config(true, total), venues, desk.now).unwrap();
    desk.books(&mut router);
    (desk, router)
}

fn resting_total(desk: &mut Desk) -> Decimal {
    desk.resting_total()
}

/// What the venues have filled plus what still rests: it may never exceed the order.
fn exposure(desk: &mut Desk) -> Decimal {
    desk.filled_total() + resting_total(desk)
}

#[test]
fn splits_by_weight() {
    let (mut desk, router) = three("10");
    let (xyz, io, km) = (
        desk.resting("xyz:NVDA"),
        desk.resting("io:NVDA"),
        desk.resting("km:NVDA"),
    );
    assert_eq!(xyz + io + km, d("10"), "the whole size rests, nothing more");
    assert!(
        (xyz - d("6")).abs() <= d("0.02")
            && (io - d("3")).abs() <= d("0.02")
            && (km - d("1")).abs() <= d("0.02"),
        "{xyz} {io} {km}"
    );
    assert_eq!(km, km.round_dp(2), "km trades in lots of 0.01");
    // post-only buys at each venue's own best bid
    for cmd in &desk.sent {
        let ExecCmd::Place {
            tif,
            is_buy,
            px,
            coin,
            ..
        } = cmd
        else {
            panic!("{cmd:?}")
        };
        assert!(*tif == Tif::Alo && *is_buy);
        assert_eq!(
            *px,
            desk.markets
                .iter()
                .find(|m| m.def.coin == *coin)
                .unwrap()
                .bid
        );
    }
    let snapshot = router.snapshot();
    assert!(snapshot.split && snapshot.phase == "working" && snapshot.legs.len() == 3);
    assert_eq!(snapshot.coins, ["xyz:NVDA", "io:NVDA", "km:NVDA"]);
}

/// Strict Zero-Overfill set on a split order reaches the chase of every venue (which then waits
/// for final statuses whatever the router was told).
#[test]
fn strict_zero_overfill_reaches_every_venue() {
    let desk = Desk::new(7, &[XYZ, IO, KM]);
    let venues = venues(&desk, &[("xyz:NVDA", 6), ("io:NVDA", 3), ("km:NVDA", 1)]);
    let mut cfg = config(true, "10");
    cfg.zero_overfill = true;
    let router = SmartRouter::new(1, cfg, venues, desk.now).unwrap();
    for leg in &router.legs {
        assert!(
            leg.chase.config().zero_overfill && leg.chase.config().await_order_final,
            "{}",
            leg.chase.coin()
        );
    }
}

#[test]
fn fills_stop_at_the_budget() {
    let (mut desk, mut router) = three("10");
    for coin in ["km:NVDA", "xyz:NVDA", "io:NVDA"] {
        desk.hit(&mut router, coin, d("100"));
        assert!(exposure(&mut desk) <= d("10"), "{}", exposure(&mut desk));
    }
    desk.run(&mut router, 2_000);
    assert_eq!(desk.filled_total(), d("10"));
    assert_eq!(router.filled(), d("10"));
    assert_eq!(
        (router.outcome(), router.reason()),
        (Some(ChaseOutcome::Done), "filled")
    );
    assert_eq!(resting_total(&mut desk), Decimal::ZERO);
    // nothing more after the end
    let before = desk.sent.len();
    desk.run(&mut router, 1_000);
    assert_eq!(desk.sent.len(), before);
}

#[test]
fn paused_venue_hands_its_share_over() {
    let (mut desk, mut router) = three("10");
    let io_before = desk.resting("io:NVDA");
    let commands = router.set_paused("io:NVDA", true, desk.now);
    desk.handle(&mut router, commands);
    assert_eq!(
        desk.resting("io:NVDA"),
        Decimal::ZERO,
        "its order is pulled at once"
    );
    assert_eq!(
        resting_total(&mut desk),
        d("10") - io_before,
        "its share waits until its late fills could have come"
    );
    desk.run(&mut router, 500);
    assert_eq!(
        resting_total(&mut desk),
        d("10"),
        "the other venues work its {io_before}"
    );
    assert_eq!(router.snapshot().legs[1].state, "paused");
    assert!(router.snapshot().stats.reallocations >= 1);

    // back again: it has no share, so it takes half of what the slowest venue has left
    let commands = router.set_paused("io:NVDA", false, desk.now);
    desk.handle(&mut router, commands);
    desk.run(&mut router, 6_500);
    assert!(desk.resting("io:NVDA") > Decimal::ZERO, "io works again");
    assert_eq!(resting_total(&mut desk), d("10"));
}

#[test]
fn share_moves_after_confirmed_cut() {
    let (mut desk, mut router) = three("10");
    // answers and fills now take their time; io fills while its cancel is on the way
    desk.racy = true;
    desk.finals = true;
    let commands = router.set_paused("io:NVDA", true, desk.now);
    desk.handle(&mut router, commands);
    for step in 0..200 {
        if step == 1 {
            desk.hit(&mut router, "io:NVDA", d("1.5"));
        }
        desk.now += 50;
        desk.tick(&mut router);
        assert!(
            exposure(&mut desk) <= d("10"),
            "step {step}: {} filled, {} resting",
            desk.filled_total(),
            resting_total(&mut desk)
        );
        assert!(
            router.held() <= d("10"),
            "step {step}: held {}",
            router.held()
        );
    }
    assert_eq!(
        exposure(&mut desk),
        d("10"),
        "what io did not fill was handed on"
    );
}

#[test]
fn overfill_on_one_venue_cuts_the_others() {
    let (mut desk, mut router) = three("10");
    let io_share = desk.resting("io:NVDA");
    // io's order fills, then the exchange reports one more fill of it (a re-price race)
    desk.hit(&mut router, "io:NVDA", d("100"));
    let extra = Fill {
        tid: 9_999,
        sz: d("0.5"),
        ..desk.truth.last().unwrap().clone()
    };
    desk.truth.push(extra.clone());
    let commands = router.on_fill(&extra, desk.now);
    desk.handle(&mut router, commands);
    desk.run(&mut router, 500);
    assert_eq!(router.filled(), io_share + d("0.5"));
    assert_eq!(
        exposure(&mut desk),
        d("10"),
        "the other venues gave up the 0.5"
    );
    for coin in ["xyz:NVDA", "km:NVDA"] {
        desk.hit(&mut router, coin, d("100"));
    }
    desk.run(&mut router, 1_000);
    assert_eq!(desk.filled_total(), d("10"));
    assert_eq!(router.outcome(), Some(ChaseOutcome::Done));
}

#[test]
fn small_order_is_not_split_below_ten_dollars() {
    let mut desk = Desk::new(7, &[XYZ, IO]);
    let venues = venues(&desk, &[("xyz:NVDA", 9), ("io:NVDA", 1)]);
    // 0.2 is $28: a tenth of it would be $2.83
    let mut router = SmartRouter::new(1, config(true, "0.2"), venues, desk.now).unwrap();
    desk.books(&mut router);
    assert_eq!(
        (desk.resting("xyz:NVDA"), desk.resting("io:NVDA")),
        (d("0.2"), Decimal::ZERO)
    );
    for cmd in &desk.sent {
        let ExecCmd::Place { px, sz, .. } = cmd else {
            continue;
        };
        assert!(to_f64(*px) * to_f64(*sz) >= MIN_ORDER_NOTIONAL, "{cmd:?}");
    }
}

#[test]
fn venue_dust_moves_to_tradable_venue() {
    let mut desk = Desk::new(7, &[XYZ, IO]);
    let venues = venues(&desk, &[("xyz:NVDA", 1), ("io:NVDA", 1)]);
    let mut router = SmartRouter::new(1, config(true, "1"), venues, desk.now).unwrap();
    desk.books(&mut router);
    // io fills all but 0.03 ($4), then its market moves: that order cannot be re-posted
    let io_share = desk.resting("io:NVDA");
    desk.hit(&mut router, "io:NVDA", io_share - d("0.03"));
    desk.shift("io:NVDA", 3);
    desk.run(&mut router, 500);
    assert_eq!(desk.resting("io:NVDA"), Decimal::ZERO);
    assert_eq!(exposure(&mut desk), d("1"), "xyz took the 0.03");
    desk.hit(&mut router, "xyz:NVDA", d("100"));
    desk.run(&mut router, 1_000);
    assert_eq!(
        (desk.filled_total(), router.outcome()),
        (d("1"), Some(ChaseOutcome::Done))
    );
}

#[test]
fn venue_beyond_the_price_limit_gives_way() {
    let mut desk = Desk::new(7, &[XYZ, IO]);
    let venues = venues(&desk, &[("xyz:NVDA", 1), ("io:NVDA", 1)]);
    let mut cfg = config(true, "10");
    cfg.price_limit = Some(d("141.70"));
    let mut router = SmartRouter::new(1, cfg, venues, desk.now).unwrap();
    desk.books(&mut router);
    assert!(desk.resting("io:NVDA") > Decimal::ZERO);
    // io runs away above the cap
    desk.shift("io:NVDA", 20);
    desk.run(&mut router, 300);
    assert_eq!(router.snapshot().legs[1].state, "guard");
    assert_eq!(
        (desk.resting("io:NVDA"), desk.resting("xyz:NVDA")),
        (Decimal::ZERO, d("10"))
    );
    // and comes back
    desk.shift("io:NVDA", -20);
    desk.run(&mut router, 7_000);
    assert!(desk.resting("io:NVDA") > Decimal::ZERO);
    for cmd in &desk.sent {
        if let ExecCmd::Place { px, .. } | ExecCmd::Modify { px, .. } = cmd {
            assert!(*px <= d("141.70"), "{cmd:?}");
        }
    }
    // both beyond the cap: nothing rests, the task waits
    desk.shift("io:NVDA", 20);
    desk.shift("xyz:NVDA", 20);
    desk.run(&mut router, 300);
    assert_eq!(resting_total(&mut desk), Decimal::ZERO);
    assert!(
        router.is_blocked() && router.blocked_reason() == Some("guard") && !router.is_terminal()
    );
}

#[test]
fn wide_spread_venue_gets_no_size() {
    let mut desk = Desk::new(7, &[XYZ, IO]);
    let venues = venues(&desk, &[("xyz:NVDA", 1), ("io:NVDA", 1)]);
    let mut cfg = config(true, "10");
    cfg.max_spread_bps = Some(3.0);
    desk.market("io:NVDA").spread = 10; // 7 bps
    desk.shift("io:NVDA", 0);
    let mut router = SmartRouter::new(1, cfg, venues, desk.now).unwrap();
    desk.books(&mut router);
    assert_eq!(
        (desk.resting("xyz:NVDA"), desk.resting("io:NVDA")),
        (d("10"), Decimal::ZERO)
    );
    assert_eq!(router.snapshot().legs[1].state, "spread");
}

#[test]
fn refuses_venues_that_do_not_belong() {
    let desk = Desk::new(7, &[XYZ, IO, KM]);
    let route = route(&[("xyz:NVDA", 1), ("io:NVDA", 1)]);
    // a leg of the route with another market's spec
    let km = desk.markets[2].spec.clone();
    let err = RouterVenue::new(
        &route.legs()[1],
        41,
        km,
        FeeStamp::published(FeeTier::Standard),
    )
    .unwrap_err();
    assert!(err.contains("does not match"), "{err}");
    let twice = vec![
        venues_of(&desk, &route)[0].clone(),
        venues_of(&desk, &route)[0].clone(),
    ];
    assert!(SmartRouter::new(1, config(true, "1"), twice, 0).is_err());
    assert!(SmartRouter::new(1, config(true, "1"), Vec::new(), 0).is_err());
    assert!(SmartRouter::new(1, config(true, "-1"), venues_of(&desk, &route), 0).is_err());
}

/// Routing splits one perp contract across its deployers; a spot market is never a venue.
#[test]
fn spot_venue_is_refused() {
    let desk = Desk::new(7, &[XYZ, IO]);
    let route = route(&[("xyz:NVDA", 1), ("io:NVDA", 1)]);
    let spot = MarketSpec {
        spot: true,
        ..desk.markets[0].spec.clone()
    };
    let err = RouterVenue::new(
        &route.legs()[0],
        40,
        spot,
        FeeStamp::published(FeeTier::Standard),
    )
    .unwrap_err();
    assert_eq!(
        err,
        "routing across venues is not available on a spot market (xyz:NVDA)"
    );
}

#[test]
fn cancel_pulls_every_venue() {
    let (mut desk, mut router) = three("10");
    desk.hit(&mut router, "xyz:NVDA", d("2"));
    let commands = router.cancel(desk.now);
    desk.handle(&mut router, commands);
    desk.run(&mut router, 1_000);
    assert_eq!(
        (router.outcome(), router.filled()),
        (Some(ChaseOutcome::Canceled), d("2"))
    );
    assert!(
        router.snapshot().legs.iter().all(|l| l.state == "closed"),
        "no venue of a finished task is shown working"
    );
    assert_eq!(resting_total(&mut desk), Decimal::ZERO);
    assert!(router.claimed_cloids().is_empty() && router.resting_cloids().is_empty());
}

#[test]
fn failed_venue_leaves_the_rest_working() {
    let desk = Desk::new(7, &[XYZ, IO]);
    let venues = venues(&desk, &[("xyz:NVDA", 1), ("io:NVDA", 1)]);
    let mut router = SmartRouter::new(1, config(true, "10"), venues, 1_000).unwrap();
    let mut desk = desk;
    let (xyz, io) = (desk.book("xyz:NVDA"), desk.book("io:NVDA"));
    let mut commands = router.on_book(&xyz, 1_000);
    commands.extend(router.on_book(&io, 1_000));
    let req = |coin: &str, commands: &[ExecCmd]| {
        commands
            .iter()
            .find(|c| c.coin() == coin)
            .map(ExecCmd::req_id)
            .unwrap()
    };
    // the exchange refuses io's order for good
    let more = router.on_exec_result(
        req("io:NVDA", &commands),
        ExecResult::rejected("Insufficient margin to place order."),
        Timing::default(),
        1_050,
    );
    assert!(
        more.is_empty(),
        "xyz's own order is still unanswered: {more:?}"
    );
    let more = router.on_exec_result(
        req("xyz:NVDA", &commands),
        ExecResult::Resting { oid: 1 },
        Timing::default(),
        1_100,
    );
    assert_eq!(router.snapshot().legs[1].state, "failed");
    // xyz takes io's share: one re-post at the full size
    let ExecCmd::Modify { sz, .. } = &more[0] else {
        panic!("{more:?}")
    };
    assert_eq!(*sz, d("10"));
    assert!(!router.is_terminal());

    // every venue failed: the task fails with the exchange's reason
    let venues = venues_of(&desk, &Route::solo("xyz:NVDA"));
    let mut router = SmartRouter::new(2, config(true, "10"), venues, 1_000).unwrap();
    let commands = router.on_book(&xyz, 1_000);
    router.on_exec_result(
        commands[0].req_id(),
        ExecResult::rejected("Insufficient margin to place order."),
        Timing::default(),
        1_050,
    );
    router.on_tick(1_100);
    assert_eq!(router.outcome(), Some(ChaseOutcome::Failed));
    assert!(
        router.reason().contains("Insufficient margin"),
        "{}",
        router.reason()
    );
}

fn solo(total: &str, limit: Option<&str>) -> (Desk, SmartRouter) {
    let mut desk = Desk::new(7, &[XYZ]);
    let venues = venues_of(&desk, &Route::solo("xyz:NVDA"));
    let mut cfg = config(true, total);
    cfg.keep_open = true;
    cfg.price_limit = limit.map(d);
    let mut router = SmartRouter::new(1, cfg, venues, desk.now).unwrap();
    desk.books(&mut router);
    (desk, router)
}

#[test]
fn catch_up_takes_what_is_left() {
    let (mut desk, mut router) = solo("1", None);
    desk.hit(&mut router, "xyz:NVDA", d("0.4"));
    let ask = desk.market("xyz:NVDA").ask();
    let commands = router.catch_up(d("0.6"), desk.now);
    desk.handle(&mut router, commands);
    desk.run(&mut router, 500);
    let ioc = desk.sent.iter().find_map(|c| match c {
        ExecCmd::Place {
            tif: Tif::Ioc,
            px,
            sz,
            cloid,
            reduce_only,
            ..
        } => Some((*px, *sz, *cloid, *reduce_only)),
        _ => None,
    });
    let (limit, sz, cloid, reduce_only) = ioc.expect("an IOC went out");
    assert_eq!(sz, d("0.6"));
    assert!(
        limit > ask && to_f64(limit) <= to_f64(ask) * 1.001 + 0.011,
        "10 bps through the ask: {limit} vs {ask}"
    );
    assert_eq!(
        parse_cloid(&cloid).map(|c| (c.0, c.1)),
        Some((FIRST_ID, LEG_TAKER))
    );
    assert!(!reduce_only);
    assert_eq!(
        (desk.filled_total(), router.filled(), router.filled_bound()),
        (d("1"), d("1"), d("1"))
    );
    assert!(
        !router.is_catching_up() && router.is_quiet() && !router.is_terminal(),
        "kept open for its owner"
    );
    assert_eq!(resting_total(&mut desk), Decimal::ZERO);
    assert_eq!(router.snapshot().legs[0].taker_sz, "0.6");
}

#[test]
fn catch_up_takes_no_more_than_asked() {
    let (mut desk, mut router) = solo("1", None);
    let commands = router.catch_up(d("0.25"), desk.now);
    desk.handle(&mut router, commands);
    desk.run(&mut router, 500);
    assert_eq!(desk.filled_total(), d("0.25"));
    // the rest is quoted again
    assert_eq!(resting_total(&mut desk), d("0.75"));
    assert_eq!(exposure(&mut desk), d("1"));
}

#[test]
fn catch_up_stays_within_the_price_limit() {
    // the cap is the bid: resting there is fine, taking the ask is not
    let (mut desk, mut router) = solo("1", Some("141.64"));
    let commands = router.catch_up(d("1"), desk.now);
    desk.handle(&mut router, commands);
    desk.run(&mut router, 500);
    assert!(!desk
        .sent
        .iter()
        .any(|c| matches!(c, ExecCmd::Place { tif: Tif::Ioc, .. })));
    assert_eq!(
        (desk.filled_total(), resting_total(&mut desk)),
        (Decimal::ZERO, d("1"))
    );
    assert!(!router.is_catching_up());

    // a cap between the ask and the slippage bound caps the IOC's limit
    let (mut desk, mut router) = solo("1", Some("141.67"));
    let commands = router.catch_up(d("1"), desk.now);
    desk.handle(&mut router, commands);
    desk.run(&mut router, 500);
    let limit = desk.sent.iter().find_map(|c| match c {
        ExecCmd::Place {
            tif: Tif::Ioc, px, ..
        } => Some(*px),
        _ => None,
    });
    assert_eq!(limit, Some(d("141.67")));
}

#[test]
fn catch_up_waits_for_the_passive_order() {
    let (mut desk, mut router) = solo("1", None);
    desk.racy = true;
    desk.finals = true;
    let commands = router.catch_up(d("1"), desk.now);
    desk.handle(&mut router, commands);
    // the resting order fills 0.7 before its cancel lands; the fill arrives late
    desk.hit(&mut router, "xyz:NVDA", d("0.7"));
    for step in 0..100 {
        desk.now += 50;
        desk.tick(&mut router);
        assert!(exposure(&mut desk) <= d("1"), "step {step}");
    }
    assert_eq!(
        desk.filled_total(),
        d("1"),
        "the IOC took only what the passive order had left"
    );
}

/// A catch-up for the whole size whose IOC got no answer: the IOC's command and the desk.
fn unanswered_ioc() -> (Desk, SmartRouter, u64, Cloid) {
    let (mut desk, mut router) = solo("1", None);
    let commands = router.catch_up(d("1"), desk.now);
    desk.handle(&mut router, commands);
    // by hand from here: the IOC comes out once the canceled order's fills could have come
    let mut ioc = None;
    while ioc.is_none() {
        desk.now += 50;
        ioc = router
            .on_tick(desk.now)
            .into_iter()
            .find(|c| matches!(c, ExecCmd::Place { tif: Tif::Ioc, .. }));
        assert!(desk.now < 5_000);
    }
    let Some(ExecCmd::Place {
        req_id, cloid, sz, ..
    }) = ioc
    else {
        unreachable!()
    };
    assert_eq!(sz, d("1"));
    let more = router.on_exec_result(
        req_id,
        ExecResult::transport("timeout waiting for the exchange"),
        Timing::default(),
        desk.now,
    );
    assert!(more.is_empty(), "{more:?}");
    (desk, router, req_id, cloid)
}

fn taker_fill(cloid: Cloid, tid: u64, sz: &str) -> Fill {
    Fill {
        coin: "xyz:NVDA".into(),
        oid: 77,
        cloid: Some(cloid),
        tid,
        px: d("141.66"),
        sz: d(sz),
        is_buy: true,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: 0,
    }
}

#[test]
fn lost_ioc_answer_keeps_its_size_reserved() {
    let (mut desk, mut router, _, cloid) = unanswered_ioc();
    let sent_at = desk.now;
    // It may have filled: nothing is quoted or taken next to it, however long no word of it comes.
    while desk.now < sent_at + 40_000 {
        desk.now += 50;
        let book = desk.book("xyz:NVDA");
        assert!(
            router.on_book(&book, desk.now).is_empty() && router.on_tick(desk.now).is_empty(),
            "at {}",
            desk.now
        );
        assert_eq!(router.held(), d("1"));
        assert_eq!(router.unknown_orders(), [cloid], "the host asks on");
        if desk.now == sent_at + 3_000 {
            // part of it did fill, as the fill stream says
            assert!(router
                .on_fill(&taker_fill(cloid, 1, "0.4"), desk.now)
                .is_empty());
            assert!(
                router
                    .on_fill(&taker_fill(cloid, 1, "0.4"), desk.now)
                    .is_empty(),
                "the same fill twice counts once"
            );
        }
    }
    // the exchange's word: it filled 0.4 and is over. That counts, and the catch-up goes on for the rest
    let commands = router.on_order_final(&cloid, d("0.4"), desk.now);
    desk.handle(&mut router, commands);
    desk.run(&mut router, 1_500);
    assert!(router.unknown_orders().is_empty());
    assert_eq!(
        desk.filled_total() + desk.resting("xyz:NVDA"),
        d("0.6"),
        "0.4 of the IOC counts, and the 0.6 it left is sent after the word on it"
    );
    assert!(router.filled_bound() <= d("1"));
}

/// The connection is down for a minute right after a catch-up IOC went out: no answer, no fill, no word of the
/// exchange on the order. The IOC had filled whole. Counted as unfilled after 15 s, its size was quoted again, and
/// what was quoted could fill as well before the fills of the IOC came: 2 bought for an order of 1.
#[test]
fn a_lost_ioc_that_filled_is_not_bought_a_second_time() {
    let (mut desk, mut router, _, cloid) = unanswered_ioc();
    let sent_at = desk.now;
    // a minute with no word of the IOC from anywhere: no answer, no status, no fill
    let mut sent = Vec::new();
    while desk.now < sent_at + 60_000 {
        desk.now += 50;
        let book = desk.book("xyz:NVDA");
        sent.extend(router.on_book(&book, desk.now));
        sent.extend(router.on_tick(desk.now));
        if desk.now == sent_at + 20_000 {
            let said = router
                .snapshot()
                .events
                .iter()
                .filter(|e| {
                    e.text
                        .contains("stays reserved and nothing is sent in its place")
                })
                .count();
            assert_eq!(said, 1, "the person is told once");
        }
    }
    assert!(
        sent.is_empty(),
        "nothing is sent in the place of an IOC that may have filled: {sent:?}"
    );
    assert_eq!(router.unknown_orders(), [cloid], "the host asks on");
    // the connection is back: the IOC had filled whole
    let commands = router.on_fill(&taker_fill(cloid, 1, "1"), desk.now);
    desk.handle(&mut router, commands);
    desk.run(&mut router, 2_000);
    assert_eq!(router.filled(), d("1"));
    assert_eq!(
        desk.filled_total() + desk.resting("xyz:NVDA"),
        Decimal::ZERO,
        "the IOC is all that was bought"
    );
    assert!(router.unknown_orders().is_empty());
}

#[test]
fn final_status_settles_a_lost_ioc_answer() {
    let (mut desk, mut router, _, cloid) = unanswered_ioc();
    // the order stream: the IOC filled 0.7 and is gone; its fills are still on the way
    let commands = router.on_order_final(&cloid, d("0.7"), desk.now);
    assert!(commands.is_empty());
    assert_eq!(
        router.filled_bound(),
        d("0.7"),
        "counted before the fills arrive"
    );
    let commands = router.on_fill(&taker_fill(cloid, 9_001, "0.7"), desk.now + 50);
    desk.handle(&mut router, commands);
    desk.run(&mut router, 1_500);
    // the catch-up was for 1: a second IOC takes the 0.3 the first one left
    assert_eq!(
        (router.filled(), desk.resting("xyz:NVDA")),
        (d("1"), Decimal::ZERO)
    );
    let iocs = desk
        .sent
        .iter()
        .filter(|c| matches!(c, ExecCmd::Place { tif: Tif::Ioc, .. }))
        .count();
    assert_eq!(
        iocs, 1,
        "the first IOC was answered by hand, the second went through the desk"
    );
    assert!(!router.is_catching_up());
}

#[test]
fn budget_grows_and_never_drops_below_fills() {
    let (mut desk, mut router) = solo("1", None);
    desk.hit(&mut router, "xyz:NVDA", d("0.6"));
    let (budget, commands) = router.set_budget(d("2"), desk.now);
    desk.handle(&mut router, commands);
    assert_eq!((budget, exposure(&mut desk)), (d("2"), d("2")));
    let (budget, commands) = router.set_budget(d("0.1"), desk.now);
    desk.handle(&mut router, commands);
    desk.run(&mut router, 300);
    assert_eq!(budget, d("0.6"), "what is filled stays in the budget");
    assert_eq!(
        (resting_total(&mut desk), desk.filled_total()),
        (Decimal::ZERO, d("0.6"))
    );
}

#[test]
fn hold_pulls_and_resumes() {
    let (mut desk, mut router) = three("10");
    let commands = router.set_hold(true, desk.now);
    desk.handle(&mut router, commands);
    desk.run(&mut router, 300);
    assert_eq!(resting_total(&mut desk), Decimal::ZERO);
    assert_eq!(router.snapshot().phase, "paused");
    let commands = router.set_hold(false, desk.now);
    desk.handle(&mut router, commands);
    desk.run(&mut router, 300);
    assert_eq!(resting_total(&mut desk), d("10"));
}

#[test]
fn sell_side_mirrors() {
    let mut desk = Desk::new(7, &[XYZ, IO]);
    let venues = venues(&desk, &[("xyz:NVDA", 1), ("io:NVDA", 1)]);
    let mut cfg = config(false, "4");
    cfg.price_limit = Some(d("141.60"));
    let mut router = SmartRouter::new(1, cfg, venues, desk.now).unwrap();
    desk.books(&mut router);
    assert_eq!(resting_total(&mut desk), d("4"));
    for cmd in &desk.sent {
        let ExecCmd::Place {
            is_buy, px, coin, ..
        } = cmd
        else {
            panic!("{cmd:?}")
        };
        assert!(
            !is_buy
                && *px
                    == desk
                        .markets
                        .iter()
                        .find(|m| m.def.coin == *coin)
                        .unwrap()
                        .ask()
        );
    }
    // io drops under the floor
    desk.shift("io:NVDA", -20);
    desk.run(&mut router, 300);
    assert_eq!(
        (desk.resting("io:NVDA"), desk.resting("xyz:NVDA")),
        (Decimal::ZERO, d("4"))
    );
}

#[test]
fn a_cut_stays_on_the_venues_own_lot() {
    let (mut desk, mut router) = three("10");
    // xyz and io fill; then a late fill of 0.005 on xyz (its lot is 0.001) takes that much from km,
    // which trades in lots of 0.01
    desk.hit(&mut router, "xyz:NVDA", d("100"));
    desk.hit(&mut router, "io:NVDA", d("100"));
    let extra = Fill {
        tid: 9_999,
        sz: d("0.005"),
        ..desk
            .truth
            .iter()
            .find(|f| f.coin == "xyz:NVDA")
            .unwrap()
            .clone()
    };
    desk.truth.push(extra.clone());
    let commands = router.on_fill(&extra, desk.now);
    desk.handle(&mut router, commands);
    desk.run(&mut router, 500);
    for cmd in desk.sent.iter().filter(|c| c.coin() == "km:NVDA") {
        if let ExecCmd::Place { sz, .. } | ExecCmd::Modify { sz, .. } = cmd {
            assert_eq!(*sz, sz.round_dp(2), "{cmd:?}");
        }
    }
    assert!(exposure(&mut desk) <= d("10"), "{}", exposure(&mut desk));
    assert!(
        desk.resting("km:NVDA") > Decimal::ZERO,
        "km still works its share, one lot smaller"
    );
}

/// What is left is worth a few cents more than $10: too little for the router to hand to a venue
/// again, so the task must end as filled instead of waiting forever.
#[test]
fn remainder_just_above_ten_dollars_ends_the_task() {
    let mut desk = Desk::new(7, &[XYZ, IO]);
    let venues = venues(&desk, &[("xyz:NVDA", 1), ("io:NVDA", 1)]);
    let mut router = SmartRouter::new(1, config(true, "1"), venues, desk.now).unwrap();
    desk.books(&mut router);
    desk.hit(&mut router, "xyz:NVDA", d("100"));
    // io fills all but 0.072 ($10.20), then is paused and resumed: its share came back to the budget
    let io_share = desk.resting("io:NVDA");
    desk.hit(&mut router, "io:NVDA", io_share - d("0.072"));
    for paused in [true, false] {
        let commands = router.set_paused("io:NVDA", paused, desk.now);
        desk.handle(&mut router, commands);
        desk.run(&mut router, 600);
    }
    desk.run(&mut router, 8_000);
    assert_eq!(
        router.outcome(),
        Some(ChaseOutcome::Done),
        "{}",
        router.snapshot().phase
    );
    assert!(
        router.reason().contains("too small to trade"),
        "{}",
        router.reason()
    );
    assert_eq!(desk.resting_total(), Decimal::ZERO);
}

/// The IOC of a catch-up, sent by hand (the passive order is pulled through the desk first).
fn first_ioc(desk: &mut Desk, router: &mut SmartRouter, cap: &str) -> (u64, Cloid, Decimal) {
    let commands = router.catch_up(d(cap), desk.now);
    desk.handle(router, commands);
    let mut ioc = None;
    while ioc.is_none() {
        desk.now += 50;
        ioc = router
            .on_tick(desk.now)
            .into_iter()
            .find(|c| matches!(c, ExecCmd::Place { tif: Tif::Ioc, .. }));
        assert!(desk.now < 5_000);
    }
    let Some(ExecCmd::Place {
        req_id, cloid, sz, ..
    }) = ioc
    else {
        unreachable!()
    };
    (req_id, cloid, sz)
}

fn later_iocs(
    desk: &mut Desk,
    router: &mut SmartRouter,
    mut later: Vec<ExecCmd>,
    ms: u64,
) -> (Vec<Decimal>, Vec<ExecCmd>) {
    for _ in 0..ms / 50 {
        desk.now += 50;
        let book = desk.book("xyz:NVDA");
        later.extend(router.on_book(&book, desk.now));
        later.extend(router.on_tick(desk.now));
    }
    let iocs = later
        .iter()
        .filter_map(|c| match c {
            ExecCmd::Place {
                tif: Tif::Ioc, sz, ..
            } => Some(*sz),
            _ => None,
        })
        .collect();
    (iocs, later)
}

/// An IOC that the book filled only in part: the rest of the requested catch-up is still to take.
#[test]
fn catch_up_goes_on_after_a_partial_ioc() {
    let (mut desk, mut router) = solo("1", None);
    let (req_id, cloid, sz) = first_ioc(&mut desk, &mut router, "1");
    assert_eq!(sz, d("1"));
    // only 0.3 was offered within the IOC's limit: the exchange filled 0.3 and dropped the rest
    let mut later = router.on_exec_result(
        req_id,
        ExecResult::Filled {
            oid: 77,
            total_sz: d("0.3"),
            avg_px: d("141.66"),
        },
        Timing::default(),
        desk.now,
    );
    later.extend(router.on_fill(&taker_fill(cloid, 1, "0.3"), desk.now));
    let (iocs, later) = later_iocs(&mut desk, &mut router, later, 4_000);
    assert_eq!(
        iocs,
        [d("0.7")],
        "0.7 of the 1 asked for is still to take with IOC orders: {later:?}"
    );
}

/// An IOC that was never sent (rate limit) is tried again, as the retry timer says.
#[test]
fn catch_up_retries_a_refused_ioc() {
    let (mut desk, mut router) = solo("1", None);
    let (req_id, _, sz) = first_ioc(&mut desk, &mut router, "1");
    assert_eq!(sz, d("1"));
    let later = router.on_exec_result(
        req_id,
        ExecResult::Rejected {
            kind: RejectKind::RateLimited,
            message: "HTTP 429: rate limited".into(),
        },
        Timing::default(),
        desk.now,
    );
    let (iocs, later) = later_iocs(&mut desk, &mut router, later, 4_000);
    assert_eq!(
        iocs,
        [d("1")],
        "the IOC was not sent: one retry after IOC_RETRY_MS: {later:?}"
    );
}

/// A venue is paused and the exchange refuses the cancel of its order five times with an
/// error the chase does not know: the chase gives the cancel up and ends ("the order may still
/// rest"). The router must not wait for that venue for ever.
#[test]
fn given_up_cancel_releases_the_router() {
    let mut desk = Desk::new(7, &[XYZ, IO]);
    let venues = venues(&desk, &[("xyz:NVDA", 1), ("io:NVDA", 1)]);
    let mut router = SmartRouter::new(1, config(true, "10"), venues, desk.now).unwrap();
    desk.books(&mut router);
    assert_eq!(
        (desk.resting("xyz:NVDA"), desk.resting("io:NVDA")),
        (d("5"), d("5"))
    );
    desk.faults.other_cancel = 1.0;
    let commands = router.set_paused("io:NVDA", true, desk.now);
    desk.handle(&mut router, commands);
    desk.run(&mut router, 40_000);
    desk.faults.other_cancel = 0.0;
    let io = &router.snapshot().legs[1];
    println!(
        "io: state {} chase {} / {:?} / {}",
        io.state, io.chase.phase, io.chase.outcome, io.chase.reason
    );
    assert_eq!(
        desk.resting("io:NVDA"),
        d("5"),
        "the order whose cancel was refused still rests"
    );
    // xyz fills everything it has
    desk.hit(&mut router, "xyz:NVDA", d("100"));
    desk.run(&mut router, 60_000);
    let snapshot = router.snapshot();
    println!(
        "router: phase {} filled {} quiet {} legs {:?}",
        snapshot.phase,
        snapshot.filled_sz,
        router.is_quiet(),
        snapshot
            .legs
            .iter()
            .map(|l| (l.state, l.chase.phase))
            .collect::<Vec<_>>()
    );
    assert!(
        router.is_terminal(),
        "the task ends and says an order may still rest; it is '{}' with {} of 10 filled",
        snapshot.phase,
        snapshot.filled_sz
    );
}

/// Two venues, the second with a coarser lot. The first fails for good; what is left is
/// worth more than $10.50 but less than that on the coarse venue's lot grid. Nothing can ever
/// trade it: the task has to end.
#[test]
fn untradable_remainder_ends_the_task() {
    let mut desk = Desk::new(7, &[IO, KM]);
    let venues = venues(&desk, &[("io:NVDA", 1), ("km:NVDA", 1)]);
    // 0.079 is $11.19; on km's 0.01 grid it is 0.07 = $9.92
    let mut router = SmartRouter::new(1, config(true, "0.079"), venues, desk.now).unwrap();
    let (io, km) = (desk.book("io:NVDA"), desk.book("km:NVDA"));
    let mut commands = router.on_book(&io, desk.now);
    commands.extend(router.on_book(&km, desk.now));
    assert_eq!(commands.len(), 1, "io takes it all: {commands:?}");
    let more = router.on_exec_result(
        commands[0].req_id(),
        ExecResult::rejected("Insufficient margin to place order."),
        Timing::default(),
        desk.now,
    );
    assert!(more.is_empty(), "{more:?}");
    desk.run(&mut router, 120_000);
    let snapshot = router.snapshot();
    assert!(desk.sent.is_empty(), "{:?}", desk.sent);
    assert!(
        router.is_terminal(),
        "nothing rests and nothing can: phase '{}', legs {:?}",
        snapshot.phase,
        snapshot
            .legs
            .iter()
            .map(|l| (l.state, l.share_sz.clone()))
            .collect::<Vec<_>>()
    );
}

/// Time near the end of u64 (invariant: no panics).
#[test]
fn no_overflow_at_the_end_of_time() {
    let mut desk = Desk::new(7, &[XYZ]);
    desk.now = u64::MAX - 2_000;
    let venues = venues_of(&desk, &Route::solo("xyz:NVDA"));
    let mut cfg = config(true, "1");
    cfg.keep_open = true;
    let mut router = SmartRouter::new(1, cfg, venues, desk.now).unwrap();
    desk.books(&mut router);
    let commands = router.catch_up(d("1"), desk.now);
    desk.handle(&mut router, commands);
    let mut ioc = None;
    while ioc.is_none() {
        desk.now += 50;
        ioc = router
            .on_tick(desk.now)
            .into_iter()
            .find(|c| matches!(c, ExecCmd::Place { tif: Tif::Ioc, .. }));
    }
    desk.now = u64::MAX - 100;
    let req_id = ioc.unwrap().req_id();
    router.on_exec_result(
        req_id,
        ExecResult::Rejected {
            kind: RejectKind::RateLimited,
            message: "HTTP 429: rate limited".into(),
        },
        Timing::default(),
        desk.now,
    );
}

/// Two venues, km with the coarser lot. km filled its share; io has 0.150 ($21.25) left.
/// Nothing moves on the market: io's resting order must be left alone.
#[test]
fn no_cut_and_restore_loop() {
    let mut desk = Desk::new(7, &[IO, KM]);
    let venues = venues(&desk, &[("io:NVDA", 1), ("km:NVDA", 1)]);
    let mut router = SmartRouter::new(1, config(true, "0.3"), venues, desk.now).unwrap();
    desk.books(&mut router);
    assert_eq!(
        (desk.resting("io:NVDA"), desk.resting("km:NVDA")),
        (d("0.15"), d("0.15"))
    );
    desk.hit(&mut router, "km:NVDA", d("100"));
    desk.run(&mut router, 1_000);
    let before = desk.sent.len();
    desk.run(&mut router, 60_000);
    let churn: Vec<String> = desk.sent[before..]
        .iter()
        .map(|c| match c {
            ExecCmd::Place { sz, .. } => format!("place {sz}"),
            ExecCmd::Modify { sz, .. } => format!("modify {sz}"),
            other => other.kind().to_string(),
        })
        .collect();
    assert!(
        churn.is_empty(),
        "a quiet market for a minute, {} requests on io: {churn:?} ({} reallocations)",
        churn.len(),
        router.snapshot().stats.reallocations
    );
}

/// Live settings. A re-price cancels the resting order; it had filled in full a moment
/// before, and its fill and final status are still on their way. Then the PC's clock is set
/// forward by a minute (time sync, resume from sleep). 50 ms of real time have passed: nothing
/// may be posted next to an order whose fills are unknown.
#[test]
fn clock_jump_keeps_fill_wait() {
    let mut desk = Desk::new(7, &[XYZ]);
    let venues = venues_of(&desk, &Route::solo("xyz:NVDA"));
    let mut cfg = config(true, "1");
    cfg.await_order_final = true;
    cfg.reprice_mode = RepriceMode::CancelReplace;
    let mut router = SmartRouter::new(1, cfg, venues, 1_000).unwrap();
    let book = desk.book("xyz:NVDA");
    let commands = router.on_book(&book, 1_000);
    let ExecCmd::Place {
        req_id,
        cloid,
        sz,
        px,
        ..
    } = commands[0].clone()
    else {
        panic!("{commands:?}")
    };
    assert_eq!(sz, d("1"));
    assert!(router
        .on_exec_result(
            req_id,
            ExecResult::Resting { oid: 1 },
            Timing::default(),
            1_050
        )
        .is_empty());
    // the bid moves away: cancel + replace
    desk.shift("xyz:NVDA", -3);
    let moved = desk.book("xyz:NVDA");
    let commands = router.on_book(&moved, 1_300);
    let ExecCmd::Cancel {
        req_id: cancel_req, ..
    } = commands[0].clone()
    else {
        panic!("{commands:?}")
    };
    let commands = router.on_exec_result(
        cancel_req,
        ExecResult::rejected("Order was never placed, already canceled, or filled."),
        Timing::default(),
        1_350,
    );
    assert!(commands.is_empty(), "{commands:?}");
    // the clock steps forward by a minute between two ticks
    let mut posted = router.on_tick(1_400);
    posted.extend(router.on_tick(61_400));
    // ...and only now the fill of the old order arrives
    let fill = Fill {
        coin: "xyz:NVDA".into(),
        oid: 1,
        cloid: Some(cloid),
        tid: 1,
        px,
        sz: d("1"),
        is_buy: true,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: false,
        time_ms: 1_290,
    };
    router.on_fill(&fill, 61_450);
    let again: Vec<Decimal> = posted
        .iter()
        .filter_map(|c| {
            if let ExecCmd::Place { sz, .. } = c {
                Some(*sz)
            } else {
                None
            }
        })
        .collect();
    assert!(
        again.is_empty(),
        "the order was 1 and 1 is filled; posted on top of it: {again:?}"
    );
}

fn ask_levels(levels: &[(&str, &str)]) -> Vec<hl_core::book::Level> {
    levels
        .iter()
        .map(|(px, sz)| hl_core::book::Level {
            px: d(px),
            sz: d(sz),
            n: 1,
        })
        .collect()
}

/// Why nothing can be taken, the Price Guard, the asks of the book, what the catch-up is asked for.
type NothingToTake = (
    &'static str,
    Option<&'static str>,
    &'static [(&'static str, &'static str)],
    &'static str,
);

/// A catch-up that could take nothing leaves the passive order where it is: its place in the
/// queue is not given up, and no request is spent, for an IOC that cannot be sent.
#[test]
fn blocked_catch_up_keeps_passive_order() {
    let cases: [NothingToTake; 3] = [
        (
            "the ask is beyond the Price Guard",
            Some("141.64"),
            &[("141.66", "5"), ("141.67", "5")],
            "1",
        ),
        (
            "less than $10 on offer within the IOC's limit",
            None,
            &[("141.66", "0.05"), ("143.00", "5")],
            "1",
        ),
        (
            "what is left is below $10",
            None,
            &[("141.66", "5"), ("141.67", "5")],
            "0.05",
        ),
    ];
    for (name, limit, asks, cap) in cases {
        let (mut desk, mut router) = solo("1", limit);
        desk.market("xyz:NVDA").ext_asks = ask_levels(asks);
        desk.run(&mut router, 200);
        let sent = desk.sent.len();
        assert_eq!(desk.resting("xyz:NVDA"), d("1"), "{name}");
        let commands = router.catch_up(d(cap), desk.now);
        assert!(commands.is_empty(), "{name}: {commands:?}");
        desk.run(&mut router, 500);
        assert_eq!(desk.sent.len(), sent, "{name}: {:?}", &desk.sent[sent..]);
        assert!(
            !router.is_catching_up() && desk.resting("xyz:NVDA") == d("1"),
            "{name}"
        );
        assert_eq!(router.snapshot().stats.catch_ups, 0, "{name}");
        assert!(
            router
                .snapshot()
                .events
                .iter()
                .any(|e| e.text.contains("catch-up skipped")),
            "{name}"
        );
    }
}

/// No venue can work at all (nothing on the other side of the book, or the spread beyond the Max
/// Spread Guard): no catch-up is started and no IOC goes out.
#[test]
fn catch_up_needs_a_working_venue() {
    for (name, asks, max_spread) in [
        ("empty other side", &[][..], None),
        ("wide spread", &[("142.40", "5")][..], Some(20.0)),
    ] {
        let mut desk = Desk::new(7, &[XYZ]);
        let venues = venues_of(&desk, &Route::solo("xyz:NVDA"));
        let mut cfg = config(true, "1");
        cfg.keep_open = true;
        cfg.max_spread_bps = max_spread;
        let mut router = SmartRouter::new(1, cfg, venues, desk.now).unwrap();
        desk.books(&mut router);
        desk.run(&mut router, 200);
        let book = {
            let mut book = desk.book("xyz:NVDA");
            book.asks = ask_levels(asks);
            book
        };
        let commands = router.on_book(&book, desk.now);
        desk.handle(&mut router, commands);
        let commands = router.catch_up(d("1"), desk.now);
        desk.handle(&mut router, commands);
        assert!(!router.is_catching_up(), "{name}");
        assert_eq!(router.snapshot().stats.catch_ups, 0, "{name}");
        assert!(
            !desk
                .sent
                .iter()
                .any(|c| matches!(c, ExecCmd::Place { tif: Tif::Ioc, .. })),
            "{name}"
        );
    }
}

/// The check passes and the passive order fills in part before its cancel lands: the IOC takes
/// only the rest, and the venue never holds more than the order.
#[test]
fn catch_up_counts_fill_in_transit() {
    let (mut desk, mut router) = solo("1", None);
    desk.racy = true;
    desk.finals = true;
    desk.market("xyz:NVDA").ext_asks = ask_levels(&[("141.66", "0.5"), ("141.67", "5")]);
    desk.run(&mut router, 200);
    let commands = router.catch_up(d("1"), desk.now);
    assert!(
        router.is_catching_up(),
        "$70 on offer at the ask: worth taking"
    );
    desk.handle(&mut router, commands);
    desk.hit(&mut router, "xyz:NVDA", d("0.4"));
    for step in 0..100 {
        desk.now += 50;
        desk.tick(&mut router);
        assert!(exposure(&mut desk) <= d("1"), "step {step}");
    }
    let taken: Decimal = desk
        .sent
        .iter()
        .filter_map(|c| {
            if let ExecCmd::Place {
                tif: Tif::Ioc, sz, ..
            } = c
            {
                Some(*sz)
            } else {
                None
            }
        })
        .sum();
    assert!(
        taken <= d("0.6"),
        "the IOC orders asked for {taken}, 0.6 was left"
    );
    assert!(router.filled() <= d("1") && router.filled() >= d("0.4"));
}
