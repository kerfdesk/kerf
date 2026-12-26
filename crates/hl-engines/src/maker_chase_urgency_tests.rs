// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Urgency of the Smart Maker: when what is left is taken through the spread (the time is up,
//! the price moved away, the user asked), the step in front of the touch, and what stays the
//! same whatever the urgency - the task's identity, the Anti-Snipe Shield, the price limit.

use super::*;
use crate::urgency::Urgency;
use crate::RejectKind;
use serde_json::json;
use std::str::FromStr;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

fn spec() -> MarketSpec {
    MarketSpec {
        coin: "xyz:NVDA".into(),
        asset_id: 110_002,
        sz_decimals: 3,
        taker_fee: 0.00009,
        maker_fee: 0.00003,
        spot: false,
    }
}

fn book(bids: &[(&str, &str)], asks: &[(&str, &str)]) -> L2Book {
    let side = |levels: &[(&str, &str)]| -> Vec<serde_json::Value> {
        levels
            .iter()
            .map(|(px, sz)| json!({ "px": px, "sz": sz, "n": 1 }))
            .collect()
    };
    L2Book::from_wire(json!({ "coin": "xyz:NVDA", "time": 1, "levels": [side(bids), side(asks)] }))
        .unwrap()
}

fn default_book() -> L2Book {
    book(
        &[("141.64", "100"), ("141.63", "200")],
        &[("141.66", "50"), ("141.67", "300")],
    )
}

fn chase_with(urgency: Urgency, total: &str) -> MakerChase {
    let mut cfg = ChaseConfig::new("xyz:NVDA", true, d(total));
    cfg.urgency = urgency.plan();
    cfg.shield.enabled = false;
    MakerChase::new(7, cfg, spec(), 0)
}

/// The one post-only order of `cmds`: (request, price, size, client id).
fn alo(cmds: &[ExecCmd]) -> (u64, Decimal, Decimal, Cloid) {
    match cmds {
        [ExecCmd::Place {
            req_id,
            px,
            sz,
            tif: Tif::Alo,
            cloid,
            ..
        }] => (*req_id, *px, *sz, *cloid),
        other => panic!("expected one post-only order, got {other:?}"),
    }
}

/// The one taking order of `cmds`: (request, limit, size, client id).
fn ioc(cmds: &[ExecCmd]) -> (u64, Decimal, Decimal, Cloid) {
    match cmds {
        [ExecCmd::Place {
            req_id,
            px,
            sz,
            tif: Tif::Ioc,
            cloid,
            ..
        }] => (*req_id, *px, *sz, *cloid),
        other => panic!("expected one IOC, got {other:?}"),
    }
}

fn cancel(cmds: &[ExecCmd]) -> u64 {
    match cmds {
        [ExecCmd::Cancel { req_id, .. }] => *req_id,
        other => panic!("expected one Cancel, got {other:?}"),
    }
}

fn fill(tid: u64, px: &str, sz: &str, cloid: Cloid, crossed: bool) -> Fill {
    Fill {
        coin: "xyz:NVDA".into(),
        oid: 0,
        cloid: Some(cloid),
        tid,
        px: d(px),
        sz: d(sz),
        is_buy: true,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed,
        time_ms: 0,
    }
}

/// Rests the first order of `c` on the default book; returns its client id and price.
fn rested(c: &mut MakerChase) -> (Cloid, Decimal) {
    let (req, px, _, cloid) = alo(&c.on_book(&default_book(), 1_000));
    assert!(c
        .on_exec_result(
            req,
            ExecResult::Resting { oid: 501 },
            Timing::default(),
            1_010
        )
        .is_empty());
    (cloid, px)
}

/// The resting order is pulled (`cancel_req` answered) and the next look takes what is left.
fn pulled_then_ioc(
    c: &mut MakerChase,
    cancel_req: u64,
    now: u64,
) -> (u64, Decimal, Decimal, Cloid) {
    let after = c.on_exec_result(
        cancel_req,
        ExecResult::Canceled,
        Timing::default(),
        now + 20,
    );
    if !after.is_empty() {
        return ioc(&after);
    }
    for step in 1..=20 {
        let cmds = c.on_tick(now + 20 + step * 100);
        if !cmds.is_empty() {
            return ioc(&cmds);
        }
    }
    panic!(
        "no taking order within 2 s of the cancel: {:?}",
        c.snapshot().events
    );
}

/// The IOC is answered filled in full at `px`, and its fill comes in.
fn taken(c: &mut MakerChase, req: u64, cloid: Cloid, px: &str, sz: &str, now: u64) {
    c.on_exec_result(
        req,
        ExecResult::Filled {
            oid: 900,
            total_sz: d(sz),
            avg_px: d(px),
        },
        Timing::default(),
        now,
    );
    c.on_fill(&fill(77, px, sz, cloid, true), now + 5);
    for step in 1..=20 {
        if c.is_terminal() {
            return;
        }
        assert!(c.on_tick(now + 5 + step * 100).is_empty());
    }
}

#[test]
fn now_takes_at_once_and_ends_filled() {
    let mut c = chase_with(Urgency::Now, "10");
    let (req, limit, sz, cloid) = ioc(&c.on_book(&default_book(), 1_000));
    assert_eq!(sz, d("10"));
    assert!(
        limit >= d("141.66"),
        "the limit reaches the best ask: {limit}"
    );
    assert!(
        limit <= d("141.74"),
        "and no more than 5 bps past it: {limit}"
    );
    assert_eq!(c.snapshot().phase, "taking");
    taken(&mut c, req, cloid, "141.66", "10", 1_050);
    let snap = c.snapshot();
    assert_eq!(snap.outcome, Some(ChaseOutcome::Done), "{:?}", snap.events);
    assert_eq!(
        (snap.maker_sz.as_str(), snap.taker_sz.as_str()),
        ("0", "10")
    );
    assert_eq!(snap.stats.takes, 1);
    assert_eq!(snap.urgency, "now");
    assert!(
        snap.events.iter().any(|e| e.text.contains("urgency Now")),
        "{:?}",
        snap.events
    );
}

#[test]
fn normal_takes_what_is_left_when_its_minute_is_up() {
    // the step in front has a test of its own
    let mut cfg = ChaseConfig::new("xyz:NVDA", true, d("10"));
    cfg.urgency = Urgency::Normal.plan().joining();
    cfg.urgency.step_in_below = None;
    cfg.shield.enabled = false;
    let mut c = MakerChase::new(7, cfg, spec(), 0);
    let (cloid, px) = rested(&mut c);
    assert_eq!(px, d("141.64"), "it starts as a maker at the touch");
    assert!(c
        .on_fill(&fill(1, "141.64", "4", cloid, false), 5_000)
        .is_empty());
    assert_eq!(c.snapshot().take_at_ms, Some(60_000));
    // for a minute it only rests
    for t in [10_000, 30_000, 59_900] {
        assert!(c.on_tick(t).is_empty(), "nothing at {t}");
        assert!(c.taking().is_none());
    }
    let req = cancel(&c.on_tick(60_000));
    assert_eq!(c.taking(), Some("not filled in 60 s"));
    let (req, limit, sz, taker) = pulled_then_ioc(&mut c, req, 60_000);
    assert_eq!(sz, d("6"), "only what the maker did not fill is taken");
    assert!(limit >= d("141.66"));
    assert_eq!(
        crate::parse_cloid(&taker).map(|(engine, _, _)| engine),
        Some(7),
        "the taking order is the same task's: its stop and take-profit go on"
    );
    taken(&mut c, req, taker, "141.66", "6", 60_500);
    let snap = c.snapshot();
    assert_eq!(snap.outcome, Some(ChaseOutcome::Done), "{:?}", snap.events);
    assert_eq!((snap.maker_sz.as_str(), snap.taker_sz.as_str()), ("4", "6"));
    assert_eq!(snap.filled_sz, "10");
    assert_eq!(c.taken(), d("6"));
}

#[test]
fn urgent_takes_after_fifteen_seconds_or_when_the_price_moves_two_bps_away() {
    // the time
    let mut c = chase_with(Urgency::Urgent, "10");
    let (req, px, _, _) = alo(&c.on_book(&default_book(), 1_000));
    assert_eq!(
        px,
        d("141.65"),
        "urgent steps one tick in front of the touch"
    );
    c.on_exec_result(
        req,
        ExecResult::Resting { oid: 501 },
        Timing::default(),
        1_010,
    );
    assert!(c.on_tick(14_900).is_empty());
    let req = cancel(&c.on_tick(15_000));
    assert_eq!(c.taking(), Some("not filled in 15 s"));
    let (_, _, sz, _) = pulled_then_ioc(&mut c, req, 15_000);
    assert_eq!(sz, d("10"));

    // the price: 141.65 at the start, 141.69 now is 2.8 bps away
    let mut c = chase_with(Urgency::Urgent, "10");
    let (req, _, _, _) = alo(&c.on_book(&default_book(), 1_000));
    c.on_exec_result(
        req,
        ExecResult::Resting { oid: 501 },
        Timing::default(),
        1_010,
    );
    let near = book(&[("141.65", "100")], &[("141.67", "50")]);
    let moved = c.on_book(&near, 2_000);
    assert!(c.taking().is_none(), "0.7 bps is not a move: {moved:?}");
    let away = book(&[("141.68", "100")], &[("141.70", "50")]);
    let cmds = c.on_book(&away, 6_000);
    assert!(
        c.taking().is_some_and(|why| why.contains("bps away")),
        "{:?} {cmds:?}",
        c.taking()
    );
    let (_, limit, _, _) = pulled_then_ioc(&mut c, cancel(&cmds), 6_000);
    assert!(limit >= d("141.70"), "{limit}");
}

#[test]
fn passive_never_takes() {
    let mut c = chase_with(Urgency::Passive, "10");
    rested(&mut c);
    assert_eq!(c.snapshot().take_at_ms, None);
    assert!(c.on_tick(600_000).is_empty());
    let away = book(&[("141.90", "100")], &[("141.92", "50")]);
    let cmds = c.on_book(&away, 601_000);
    assert!(
        matches!(cmds.as_slice(), [ExecCmd::Modify { px, .. }] if *px == d("141.90")),
        "it follows the touch as a maker: {cmds:?}"
    );
    assert!(c.taking().is_none());
    assert_eq!(c.snapshot().stats.takes, 0);
}

#[test]
fn take_now_takes_a_passive_order_as_the_same_task() {
    let mut c = chase_with(Urgency::Passive, "10");
    let (cloid, _) = rested(&mut c);
    c.on_fill(&fill(1, "141.64", "3", cloid, false), 2_000);
    let req = cancel(&c.take_now(5_000));
    assert_eq!(c.taking(), Some("asked to take now"));
    assert_eq!(c.snapshot().phase, "taking");
    // asking twice changes nothing
    assert!(c.take_now(5_010).is_empty());
    let (req, _, sz, taker) = pulled_then_ioc(&mut c, req, 5_000);
    assert_eq!(sz, d("7"));
    assert_eq!(
        crate::parse_cloid(&taker).map(|(engine, _, _)| engine),
        crate::parse_cloid(&cloid).map(|(engine, _, _)| engine)
    );
    taken(&mut c, req, taker, "141.66", "7", 5_500);
    let snap = c.snapshot();
    assert_eq!(snap.outcome, Some(ChaseOutcome::Done), "{:?}", snap.events);
    assert_eq!((snap.maker_sz.as_str(), snap.taker_sz.as_str()), ("3", "7"));
    assert_eq!(snap.urgency, "passive");
}

#[test]
fn a_fill_that_lands_while_the_order_is_pulled_is_not_taken_again() {
    let mut c = chase_with(Urgency::Passive, "10");
    let (cloid, _) = rested(&mut c);
    let req = cancel(&c.take_now(5_000));
    // the resting order fills 8 before the cancel lands
    c.on_fill(&fill(1, "141.64", "8", cloid, false), 5_010);
    let (_, _, sz, _) = pulled_then_ioc(&mut c, req, 5_000);
    assert_eq!(
        sz,
        d("2"),
        "the take is for what is left, never for the whole order"
    );
}

#[test]
fn take_now_is_ignored_by_an_order_that_stands_or_is_over() {
    let mut cfg = ChaseConfig::new("xyz:NVDA", true, d("10"));
    cfg.urgency = Urgency::Urgent.plan();
    cfg.standing = true;
    cfg.shield.enabled = false;
    let mut c = MakerChase::new(7, cfg, spec(), 0);
    assert_eq!(c.urgency(), Urgency::Passive, "a standing order only rests");
    let (req, px, _, _) = alo(&c.on_book(&default_book(), 1_000));
    assert_eq!(px, d("141.64"));
    c.on_exec_result(
        req,
        ExecResult::Resting { oid: 501 },
        Timing::default(),
        1_010,
    );
    assert!(c.take_now(2_000).is_empty());
    assert!(c.taking().is_none());
    assert!(c.on_tick(120_000).is_empty());

    let mut c = chase_with(Urgency::Passive, "10");
    rested(&mut c);
    let req = cancel(&c.cancel(2_000));
    c.on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_020);
    for step in 1..=10 {
        c.on_tick(2_020 + step * 100);
    }
    assert!(c.is_terminal());
    assert!(c.take_now(4_000).is_empty());
    assert!(c.taking().is_none());
}

#[test]
fn a_take_that_finds_nothing_looks_again_and_gives_up_after_eight() {
    let mut c = chase_with(Urgency::Now, "10");
    let mut now = 1_000;
    let mut cmds = c.on_book(&default_book(), now);
    for miss in 1..=8 {
        let (req, _, _, _) = ioc(&cmds);
        let after = c.on_exec_result(
            req,
            ExecResult::Rejected {
                kind: RejectKind::NoLiquidity,
                message: "Order could not immediately match against any resting orders.".into(),
            },
            Timing::default(),
            now + 10,
        );
        assert!(after.is_empty(), "no retry in the same instant: {after:?}");
        if miss == 8 {
            break;
        }
        assert!(c.on_tick(now + 100).is_empty(), "it waits a moment first");
        now += 300;
        cmds = c.on_tick(now);
    }
    let snap = c.snapshot();
    assert_eq!(snap.outcome, Some(ChaseOutcome::Failed));
    assert!(snap.reason.contains("could not take"), "{:?}", snap.reason);
}

#[test]
fn a_take_stays_within_the_price_the_order_may_follow_the_market_to() {
    // 5 bps of chase: 141.65 * 1.0005 = 141.72
    let mut cfg = ChaseConfig::new("xyz:NVDA", true, d("10"));
    cfg.urgency = Urgency::Urgent.plan();
    cfg.max_chase_bps = 5.0;
    cfg.shield.enabled = false;
    let mut c = MakerChase::new(7, cfg, spec(), 0);
    let (req, _, _, _) = alo(&c.on_book(&default_book(), 1_000));
    c.on_exec_result(
        req,
        ExecResult::Resting { oid: 501 },
        Timing::default(),
        1_010,
    );
    // the market runs 20 bps: beyond the limit, so nothing is taken up there
    let far = book(&[("141.92", "100")], &[("141.94", "50")]);
    let cmds = c.on_book(&far, 3_000);
    assert!(c.taking().is_some());
    assert!(
        !cmds
            .iter()
            .any(|cmd| matches!(cmd, ExecCmd::Place { tif: Tif::Ioc, .. })),
        "{cmds:?}"
    );
    for t in [3_500, 4_000, 5_000, 20_000] {
        let cmds = c.on_tick(t);
        assert!(
            !cmds
                .iter()
                .any(|cmd| matches!(cmd, ExecCmd::Place { tif: Tif::Ioc, .. })),
            "no IOC beyond the limit at {t}: {cmds:?}"
        );
    }
    assert!(
        c.snapshot()
            .events
            .iter()
            .any(|e| e.text.contains("beyond this order's price limit")),
        "{:?}",
        c.snapshot().events
    );
}

#[test]
fn urgent_steps_in_front_but_never_across() {
    // a spread of one tick has no room in front: it joins
    let mut c = chase_with(Urgency::Urgent, "10");
    let tight = book(&[("141.65", "100")], &[("141.66", "50")]);
    let (_, px, _, _) = alo(&c.on_book(&tight, 1_000));
    assert_eq!(px, d("141.65"));
    assert_eq!(c.snapshot().stats.steps_in, 0);

    // room in front: one tick, and the next step only after the plan's interval
    let mut c = chase_with(Urgency::Urgent, "10");
    let wide = book(&[("141.60", "100")], &[("141.70", "50")]);
    let (req, px, _, _) = alo(&c.on_book(&wide, 1_000));
    assert_eq!(px, d("141.61"));
    c.on_exec_result(
        req,
        ExecResult::Resting { oid: 501 },
        Timing::default(),
        1_010,
    );
    // somebody joins in front of us at 141.62
    let outbid = book(
        &[("141.62", "30"), ("141.61", "10"), ("141.60", "100")],
        &[("141.70", "50")],
    );
    match c.on_book(&outbid, 1_500).as_slice() {
        [] => {}
        [ExecCmd::Modify { req_id, px, .. }] => {
            assert_eq!(
                *px,
                d("141.62"),
                "it joins the new touch: the next step waits"
            );
            c.on_exec_result(
                *req_id,
                ExecResult::Resting { oid: 502 },
                Timing::default(),
                1_510,
            );
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(
        c.snapshot().stats.steps_in,
        1,
        "no second step within the interval"
    );
    let cmds = c.on_book(&outbid, 4_000);
    assert!(
        matches!(cmds.as_slice(), [ExecCmd::Modify { px, .. }] if *px == d("141.63")),
        "a step in front of the new touch: {cmds:?}"
    );
    assert_eq!(c.snapshot().stats.steps_in, 2);
}

#[test]
fn normal_that_joins_steps_in_front_once_a_fill_within_30_s_looks_unlikely() {
    use crate::queue_model::FLOW_WARMUP_MS;
    let mut cfg = ChaseConfig::new("xyz:NVDA", true, d("10"));
    cfg.urgency = Urgency::Normal.plan().joining();
    cfg.shield.enabled = false;
    let mut c = MakerChase::new(7, cfg, spec(), 0);
    let (_, px) = rested(&mut c);
    assert_eq!(
        px,
        d("141.64"),
        "it starts at the touch, like a passive order"
    );
    // nothing is known about the tape yet: no forecast, no step
    assert!(c.on_tick(1_500).is_empty());
    assert_eq!(c.snapshot().stats.steps_in, 0);
    // the tape has been read for a while and nothing trades at the bid: 1,000 ahead of a 10 lot
    // order with no sellers is not a fill within 30 s
    let quiet = book(
        &[("141.64", "1000"), ("141.63", "200")],
        &[("141.66", "50"), ("141.67", "300")],
    );
    let mut cmds = Vec::new();
    let mut now = 1_500;
    while cmds.is_empty() && now < 1_000 + FLOW_WARMUP_MS + 10_000 {
        now += 500;
        cmds = c.on_book(&quiet, now);
    }
    assert!(
        matches!(cmds.as_slice(), [ExecCmd::Modify { px, .. }] if *px == d("141.65")),
        "one tick in front of the touch, inside the spread: {cmds:?}"
    );
    assert!(
        now >= 1_000 + FLOW_WARMUP_MS,
        "not before the tape is read: {now}"
    );
    assert_eq!(c.snapshot().stats.steps_in, 1);
    assert!(c.taking().is_none(), "a step is not a take");
}

#[test]
fn the_shield_retreats_whatever_the_urgency() {
    for urgency in [Urgency::Passive, Urgency::Normal, Urgency::Urgent] {
        let mut cfg = ChaseConfig::new("xyz:NVDA", true, d("10"));
        cfg.urgency = urgency.plan();
        cfg.min_requote_ms = 200;
        cfg.shield = ShieldConfig {
            cooldown_ms: 1_000,
            verdict_after_ms: 3_000,
            ..ShieldConfig::default()
        };
        let mut c = MakerChase::new(7, cfg, spec(), 0);
        let deep = book(
            &[("141.64", "400"), ("141.63", "300"), ("141.62", "300")],
            &[("141.66", "200"), ("141.67", "200")],
        );
        let (req, _, _, _) = alo(&c.on_book(&deep, 1_000));
        c.on_exec_result(
            req,
            ExecResult::Resting { oid: 501 },
            Timing::default(),
            1_010,
        );
        assert!(c.on_book(&deep, 1_100).is_empty());
        // the bids under the order vanish: 1000 -> 150
        let thin = book(
            &[("141.64", "60"), ("141.63", "50"), ("141.62", "40")],
            &[("141.66", "200"), ("141.67", "200")],
        );
        let cmds = c.on_book(&thin, 1_400);
        assert!(
            matches!(cmds.as_slice(), [ExecCmd::Modify { px, .. }] if *px == d("141.62")),
            "{urgency:?}: two ticks back, no step in front meanwhile: {cmds:?}"
        );
        let snap = c.snapshot();
        assert_eq!(snap.shield.stats.retreats, 1, "{urgency:?}");
        assert!(c.taking().is_none(), "{urgency:?}");
    }
}

/// Normal keeps the price of the exchange's Chase order: a tick inside the best price while the
/// spread has room, at it when the spread is one tick, and again inside the new best price when
/// that moves - not a tick further in front of itself.
#[test]
fn normal_rests_a_tick_inside_the_spread_and_follows_the_best_price() {
    let mut c = chase_with(Urgency::Normal, "10");
    let (req, px, _, _) = alo(&c.on_book(&default_book(), 1_000));
    assert_eq!(px, d("141.65"), "inside a spread of two ticks");
    let placed = ExecResult::Resting { oid: 501 };
    c.on_exec_result(req, placed, Timing::default(), 1_010);
    // the book shows the order at the top of its side: that is us, nothing moves
    let with_us = book(
        &[("141.65", "10"), ("141.64", "100")],
        &[("141.66", "50"), ("141.67", "300")],
    );
    assert!(c.on_book(&with_us, 3_000).is_empty());
    // the market goes up: a tick inside again
    let up = book(&[("141.70", "100")], &[("141.74", "50")]);
    let cmds = c.on_book(&up, 8_000);
    assert!(
        matches!(cmds.as_slice(), [ExecCmd::Modify { px, .. }] if *px == d("141.71")),
        "{cmds:?}"
    );

    // a spread of one tick has no room: the best price itself
    let mut c = chase_with(Urgency::Normal, "10");
    let tight = book(&[("141.65", "100")], &[("141.66", "50")]);
    assert_eq!(alo(&c.on_book(&tight, 1_000)).1, d("141.65"));

    // a sell is the mirror of it
    let mut cfg = ChaseConfig::new("xyz:NVDA", false, d("10"));
    cfg.urgency = Urgency::Normal.plan();
    cfg.shield.enabled = false;
    let wide = book(&[("141.60", "100")], &[("141.66", "50")]);
    let mut c = MakerChase::new(7, cfg, spec(), 0);
    assert_eq!(alo(&c.on_book(&wide, 1_000)).1, d("141.65"));
}

/// What goes before the Chase price: the option to join the best price, and an offset of the
/// order's own.
#[test]
fn joining_the_best_price_and_an_offset_go_before_the_chase_price() {
    let first_px = |plan: UrgencyPlan, offset: i32| {
        let mut cfg = ChaseConfig::new("xyz:NVDA", true, d("10"));
        cfg.urgency = plan;
        cfg.offset_ticks = offset;
        cfg.shield.enabled = false;
        let mut c = MakerChase::new(7, cfg, spec(), 0);
        alo(&c.on_book(&default_book(), 1_000)).1
    };
    let normal = Urgency::Normal.plan();
    assert_eq!(first_px(normal, 0), d("141.65"));
    assert_eq!(first_px(normal.joining(), 0), d("141.64"));
    assert_eq!(first_px(normal, 1), d("141.63"), "a tick deeper, as asked");
    assert_eq!(first_px(Urgency::Passive.plan(), 0), d("141.64"));
}
