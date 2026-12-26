// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use crate::parse_cloid;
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

/// A 2% stop under a ladder of rungs at fixed prices.
fn laddered(rungs: &[(f64, f64)]) -> BracketConfig {
    BracketConfig {
        stop_pct: Some(2.0),
        tp_ladder: rungs
            .iter()
            .map(|(px, share)| TpRung::at_px(*px, *share))
            .collect(),
        ..BracketConfig::default()
    }
}

const THIRDS: [(f64, f64); 3] = [(105.0, 30.0), (110.0, 30.0), (115.0, 40.0)];

#[derive(Debug, Clone)]
struct Placed {
    req_id: u64,
    trigger_px: Decimal,
    sz: Decimal,
    tpsl: Tpsl,
    cloid: Cloid,
}

fn placed(cmds: &[ExecCmd]) -> Vec<Placed> {
    cmds.iter()
        .filter_map(|cmd| match cmd {
            ExecCmd::PlaceTrigger {
                req_id,
                is_buy,
                trigger_px,
                sz,
                tpsl,
                cloid,
                ..
            } => {
                assert!(!*is_buy, "a long's legs sell");
                Some(Placed {
                    req_id: *req_id,
                    trigger_px: *trigger_px,
                    sz: *sz,
                    tpsl: *tpsl,
                    cloid: *cloid,
                })
            }
            _ => None,
        })
        .collect()
}

fn canceled(cmds: &[ExecCmd]) -> Vec<(u64, Cloid)> {
    cmds.iter()
        .filter_map(|cmd| match cmd {
            ExecCmd::CancelByCloid { req_id, cloid, .. } => Some((*req_id, *cloid)),
            _ => None,
        })
        .collect()
}

fn ack(bracket: &mut Bracket, req_id: u64, now: u64) -> Vec<ExecCmd> {
    bracket.on_exec_result(
        req_id,
        ExecResult::Resting { oid: 900 + req_id },
        Timing::default(),
        now,
    )
}

fn gone(bracket: &mut Bracket, req_id: u64, now: u64) -> Vec<ExecCmd> {
    bracket.on_exec_result(req_id, ExecResult::Canceled, Timing::default(), now)
}

/// A trigger fill of its own trade (each call gets a new trade id).
fn fill(cloid: Cloid, sz: &str, px: &str) -> Fill {
    static TRADES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    Fill {
        coin: "xyz:NVDA".into(),
        oid: 1,
        cloid: Some(cloid),
        tid: TRADES.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
        px: d(px),
        sz: d(sz),
        is_buy: false,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: 0,
    }
}

/// A long of 1 from 100 with its stop and the three rungs armed: (stop, [rung 1, 2, 3]).
fn armed(rungs: &[(f64, f64)]) -> (Bracket, Placed, Vec<Placed>) {
    let (mut bracket, cmds) =
        Bracket::for_position(7, spec(), true, laddered(rungs), d("1"), 100.0, 0);
    let mut legs = placed(&cmds);
    assert_eq!(legs.len(), 1 + rungs.len());
    for leg in &legs {
        assert!(ack(&mut bracket, leg.req_id, 0).is_empty());
    }
    let stop = legs.remove(0);
    assert_eq!(stop.tpsl, Tpsl::Sl);
    (bracket, stop, legs)
}

fn states(bracket: &Bracket) -> Vec<&'static str> {
    bracket
        .snapshot()
        .tp_ladder
        .iter()
        .map(|r| r.state)
        .collect()
}

#[test]
fn every_rung_is_its_own_trigger() {
    let (bracket, stop, rungs) = armed(&THIRDS);
    assert_eq!((stop.sz, stop.trigger_px), (d("1"), d("98")));
    let levels: Vec<(Decimal, Decimal)> = rungs.iter().map(|r| (r.trigger_px, r.sz)).collect();
    assert_eq!(
        levels,
        vec![
            (d("105"), d("0.3")),
            (d("110"), d("0.3")),
            (d("115"), d("0.4"))
        ]
    );
    for (i, rung) in rungs.iter().enumerate() {
        assert_eq!(rung.tpsl, Tpsl::Tp);
        assert_eq!(
            parse_cloid(&rung.cloid).map(|c| (c.0, c.1)),
            Some((7, LEG_TP))
        );
        assert_eq!(bracket.rung_of(rung.cloid), Some(i));
    }
    assert_eq!(bracket.rung_of(stop.cloid), None);
    let snapshot = bracket.snapshot();
    assert_eq!(snapshot.status, "armed");
    assert_eq!(states(&bracket), vec!["armed"; 3]);
    assert_eq!(snapshot.tp_ladder[2].sz, "0.4");
    assert_eq!(snapshot.tp_ladder[0].trigger_px, "105.00");
}

#[test]
fn stop_shrinks_after_first_target() {
    let (mut bracket, stop, rungs) = armed(&THIRDS);
    let cmds = bracket.on_trigger_fill(&fill(rungs[0].cloid, "0.3", "105.02"), 10_000);
    // the smaller stop goes out first; the old one is canceled once it rests
    assert!(canceled(&cmds).is_empty());
    let smaller = placed(&cmds);
    assert_eq!(smaller.len(), 1, "the other rungs keep their sizes");
    assert_eq!(
        (smaller[0].tpsl, smaller[0].sz, smaller[0].trigger_px),
        (Tpsl::Sl, d("0.7"), d("98"))
    );
    let cancel = canceled(&ack(&mut bracket, smaller[0].req_id, 10_050));
    assert_eq!(cancel.len(), 1);
    assert_eq!(cancel[0].1, stop.cloid);
    assert!(gone(&mut bracket, cancel[0].0, 10_100).is_empty());
    assert_eq!(states(&bracket), vec!["done", "armed", "armed"]);
    assert!(bracket.config().tp_ladder[0].done);
    assert_eq!(bracket.snapshot().sl.unwrap().sz, "0.7");
    // nothing more to do, however long it rests
    for t in [11_000, 12_000, 60_000] {
        assert!(bracket.on_tick(t).is_empty());
    }
}

#[test]
fn last_rung_closes_the_position() {
    let (mut bracket, _, rungs) = armed(&THIRDS);
    for (rung, sz) in rungs.iter().zip(["0.3", "0.3"]) {
        for cmd in placed(&bracket.on_trigger_fill(&fill(rung.cloid, sz, "110"), 10_000)) {
            ack(&mut bracket, cmd.req_id, 10_000);
        }
    }
    bracket.on_tick(11_500);
    let cmds = bracket.on_trigger_fill(&fill(rungs[2].cloid, "0.4", "115"), 20_000);
    assert!(placed(&cmds).is_empty(), "nothing is left to protect");
    assert!(
        !canceled(&cmds).is_empty(),
        "the stop goes with the position"
    );
    assert_eq!(bracket.position(), Decimal::ZERO);
    assert_eq!(states(&bracket), vec!["done"; 3]);
}

#[test]
fn partly_filled_rung_is_not_placed_again() {
    let (mut bracket, _, rungs) = armed(&THIRDS);
    // its market order found 0.1 of 0.3 within the limit
    let cmds = bracket.on_trigger_fill(&fill(rungs[0].cloid, "0.1", "105"), 10_000);
    let stop = placed(&cmds);
    assert_eq!((stop.len(), stop[0].sz), (1, d("0.9")));
    ack(&mut bracket, stop[0].req_id, 10_010);
    assert_eq!(states(&bracket)[0], "done");
    // the rungs that are left split the 0.9 by their shares, after the burst has settled
    assert!(bracket.on_tick(10_900).is_empty());
    let cmds = bracket.on_tick(11_000);
    assert!(placed(&cmds).is_empty(), "cancel first");
    let cancels = canceled(&cmds);
    assert_eq!(cancels.len(), 2);
    let second = placed(&gone(&mut bracket, cancels[0].0, 11_050));
    assert_eq!(
        (second[0].trigger_px, second[0].sz),
        (d("110"), d("0.385")),
        "3/7 of 0.9, cut to the lot"
    );
    let third = placed(&gone(&mut bracket, cancels[1].0, 11_060));
    assert_eq!((third[0].trigger_px, third[0].sz), (d("115"), d("0.515")));
    assert_eq!(second[0].sz + third[0].sz, d("0.9"));
    // more fills of the fired order change nothing about it
    bracket.on_trigger_fill(&fill(rungs[0].cloid, "0.05", "105"), 11_100);
    assert_eq!(states(&bracket)[0], "done");
}

#[test]
fn two_rungs_in_one_burst() {
    let (mut bracket, _, rungs) = armed(&THIRDS);
    let first = placed(&bracket.on_trigger_fill(&fill(rungs[0].cloid, "0.3", "110.5"), 10_000));
    assert_eq!(first[0].sz, d("0.7"));
    // the second fill arrives while the 0.7 stop is on its way: nothing is stacked on it
    let second = bracket.on_trigger_fill(&fill(rungs[1].cloid, "0.3", "110.4"), 10_001);
    assert!(placed(&second).is_empty());
    let cancel = canceled(&ack(&mut bracket, first[0].req_id, 10_020));
    gone(&mut bracket, cancel[0].0, 10_030);
    let resized = placed(&bracket.on_tick(11_001));
    assert_eq!(
        (resized.len(), resized[0].tpsl, resized[0].sz),
        (1, Tpsl::Sl, d("0.4"))
    );
    let cancel = canceled(&ack(&mut bracket, resized[0].req_id, 11_010));
    assert_eq!(cancel[0].1, first[0].cloid);
    gone(&mut bracket, cancel[0].0, 11_020);
    assert_eq!(states(&bracket), vec!["done", "done", "armed"]);
    assert_eq!(bracket.snapshot().tp_ladder[2].sz, "0.4");
    assert!(bracket.on_tick(20_000).is_empty());
}

#[test]
fn refused_rung_waits_for_a_change() {
    let (mut bracket, cmds) =
        Bracket::for_position(7, spec(), true, laddered(&THIRDS), d("1"), 100.0, 0);
    let legs = placed(&cmds);
    for leg in [&legs[0], &legs[1], &legs[3]] {
        ack(&mut bracket, leg.req_id, 0);
    }
    let after = bracket.on_exec_result(
        legs[2].req_id,
        ExecResult::rejected("Invalid TP/SL price."),
        Timing::default(),
        5,
    );
    assert!(after.is_empty());
    assert_eq!(states(&bracket), vec!["armed", "rejected", "armed"]);
    assert!(bracket.snapshot().tp_ladder[1].message.contains("Invalid"));
    // not sent again as it is, by the clock or by a move of the stop
    assert!(bracket.on_tick(60_000).is_empty());
    let mut moved = bracket.config();
    moved.stop_px = Some(99.0);
    moved.stop_pct = None;
    let cmds = placed(&bracket.set_config(moved, 61_000));
    assert!(cmds.iter().all(|c| c.tpsl == Tpsl::Sl));
    // the user drags the rung: a new level is a new try
    let mut dragged = bracket.config();
    dragged.tp_ladder[1].px = Some(111.0);
    let retry = placed(&bracket.set_config(dragged, 62_000));
    assert_eq!(
        retry.iter().map(|c| c.trigger_px).collect::<Vec<_>>(),
        vec![d("111")]
    );
}

#[test]
fn rung_taken_off_by_the_exchange_comes_back() {
    let (mut bracket, _, rungs) = armed(&THIRDS);
    bracket.on_leg_removed(rungs[1].cloid, 10_000);
    assert!(bracket.on_tick(14_999).is_empty());
    // the account still shows the position: the rung is placed again, the others are untouched
    let back = placed(&bracket.on_tick(15_000));
    assert_eq!(back.len(), 1);
    assert_eq!((back[0].trigger_px, back[0].sz), (d("110"), d("0.3")));
    assert_eq!(bracket.rung_of(back[0].cloid), Some(1));
}

#[test]
fn rung_ended_from_outside_is_placed_again_later() {
    let (mut bracket, _, rungs) = armed(&THIRDS);
    assert_eq!(bracket.on_leg_ended(rungs[2].cloid, 10_000), Some(Tpsl::Tp));
    // a move of the stop meanwhile does not bring it back early
    let mut moved = bracket.config();
    moved.stop_px = Some(99.0);
    moved.stop_pct = None;
    let cmds = placed(&bracket.set_config(moved, 12_000));
    assert!(cmds.iter().all(|c| c.tpsl == Tpsl::Sl));
    let back: Vec<Placed> = (13..=21)
        .flat_map(|s| placed(&bracket.on_tick(s * 1_000)))
        .filter(|c| c.tpsl == Tpsl::Tp)
        .collect();
    assert_eq!(back.len(), 1);
    assert_eq!((back[0].trigger_px, back[0].sz), (d("115"), d("0.4")));
}

#[test]
fn fill_of_a_missing_rung_wins_over_placing_it_again() {
    let (mut bracket, _, rungs) = armed(&THIRDS);
    // a re-sync finds the first rung gone; its fill is still on the way
    let cmds = bracket.on_order_gone(rungs[0].cloid, 10_000);
    assert!(placed(&cmds).is_empty(), "held back for the fill");
    let cmds = bracket.on_trigger_fill(&fill(rungs[0].cloid, "0.3", "105.1"), 10_400);
    assert!(placed(&cmds).iter().all(|c| c.tpsl == Tpsl::Sl));
    for t in [15_000, 16_000, 30_000] {
        assert!(placed(&bracket.on_tick(t))
            .iter()
            .all(|c| c.tpsl == Tpsl::Sl));
    }
    assert_eq!(states(&bracket)[0], "done");
}

#[test]
fn rungs_follow_the_position_cancel_first() {
    let (mut bracket, _, _) = armed(&THIRDS);
    // bought another 1 by hand at the same price
    assert!(bracket
        .on_account_position(d("2"), 100.0, 10_000)
        .is_empty());
    let cmds = bracket.on_tick(11_000);
    let bigger = placed(&cmds);
    assert_eq!(
        (bigger.len(), bigger[0].tpsl, bigger[0].sz),
        (1, Tpsl::Sl, d("2")),
        "the stop grows new first"
    );
    let cancels = canceled(&cmds);
    assert_eq!(
        cancels.len(),
        3,
        "every rung is canceled before it is resized"
    );
    let mut resting = d("1");
    let mut sizes = Vec::new();
    for (req_id, _) in &cancels {
        resting -= match sizes.len() {
            2 => d("0.4"),
            _ => d("0.3"),
        };
        let next = placed(&gone(&mut bracket, *req_id, 11_050));
        assert_eq!(next.len(), 1);
        resting += next[0].sz;
        assert!(resting <= d("2"));
        sizes.push(next[0].sz);
    }
    assert_eq!(sizes, vec![d("0.6"), d("0.6"), d("0.8")]);
}

#[test]
fn reduced_by_hand_never_leaves_rungs_above_the_position() {
    let (mut bracket, _, _) = armed(&THIRDS);
    bracket.on_account_position(d("0.5"), 100.0, 10_000);
    let cmds = bracket.on_tick(11_000);
    let cancels = canceled(&cmds);
    assert_eq!(cancels.len(), 3);
    assert!(placed(&cmds)
        .iter()
        .all(|c| c.tpsl == Tpsl::Sl && c.sz == d("0.5")));
    // Answered out of order. The last rung's old order is gone, but 0.6 of the other two may
    // still rest: its 0.2 would make 0.8 on a position of 0.5, so it waits.
    assert!(gone(&mut bracket, cancels[2].0, 11_010).is_empty());
    let first = placed(&gone(&mut bracket, cancels[0].0, 11_020));
    assert_eq!(
        first.len(),
        1,
        "0.3 resting + 0.15 fits, the 0.2 still does not"
    );
    assert_eq!((first[0].trigger_px, first[0].sz), (d("105"), d("0.15")));
    let rest = placed(&gone(&mut bracket, cancels[1].0, 11_030));
    assert_eq!(
        rest.iter()
            .map(|r| (r.trigger_px, r.sz))
            .collect::<Vec<_>>(),
        vec![(d("110"), d("0.15")), (d("115"), d("0.2"))]
    );
    // the retry the waiting rung had scheduled finds nothing left to do
    assert!(bracket.on_tick(13_000).is_empty());
}

#[test]
fn flat_account_takes_every_leg_down() {
    let (mut bracket, stop, rungs) = armed(&THIRDS);
    let cancels = canceled(&bracket.on_account_flat(10_000));
    let mut expect: Vec<Cloid> = rungs.iter().map(|r| r.cloid).collect();
    expect.insert(0, stop.cloid);
    assert_eq!(
        cancels.iter().map(|c| c.1).collect::<Vec<_>>(),
        expect,
        "the stop and all three rungs"
    );
    for (req_id, _) in cancels {
        assert!(gone(&mut bracket, req_id, 10_050).is_empty());
    }
    assert!(!bracket.is_active());
    assert!(bracket.on_tick(60_000).is_empty());
    assert_eq!(bracket.snapshot().status, "flat");
}

#[test]
fn dragged_rung_moves_alone() {
    let (mut bracket, _, rungs) = armed(&THIRDS);
    let mut cfg = bracket.config();
    cfg.tp_ladder[1].px = Some(112.0);
    let cmds = bracket.set_config(cfg, 10_000);
    assert!(placed(&cmds).is_empty());
    let cancels = canceled(&cmds);
    assert_eq!(cancels.len(), 1);
    assert_eq!(cancels[0].1, rungs[1].cloid);
    assert_eq!(states(&bracket), vec!["armed", "moving", "armed"]);
    let moved = placed(&gone(&mut bracket, cancels[0].0, 10_040));
    assert_eq!((moved[0].trigger_px, moved[0].sz), (d("112"), d("0.3")));
    ack(&mut bracket, moved[0].req_id, 10_080);
    assert_eq!(bracket.rung_of(moved[0].cloid), Some(1));
    assert_eq!(bracket.snapshot().tp_ladder[1].trigger_px, "112.00");
}

#[test]
fn dragged_rung_that_fires_first_is_done() {
    let (mut bracket, _, rungs) = armed(&THIRDS);
    let mut cfg = bracket.config();
    cfg.tp_ladder[0].px = Some(104.0);
    let cancels = canceled(&bracket.set_config(cfg, 10_000));
    // the old order fired before the cancel reached it
    let cmds = bracket.on_trigger_fill(&fill(rungs[0].cloid, "0.3", "105"), 10_010);
    assert!(placed(&cmds).iter().all(|c| c.tpsl == Tpsl::Sl));
    let after = bracket.on_exec_result(
        cancels[0].0,
        ExecResult::rejected("Order was never placed, already canceled, or filled."),
        Timing::default(),
        10_020,
    );
    assert!(
        placed(&after).iter().all(|c| c.tpsl == Tpsl::Sl),
        "no second sale of that share at 104"
    );
    assert_eq!(states(&bracket)[0], "done");
}

#[test]
fn removed_rung_leaves_the_others() {
    let (mut bracket, _, rungs) = armed(&THIRDS);
    let cmds = bracket.drop_rung(0, 10_000);
    assert!(placed(&cmds).is_empty());
    let cancels = canceled(&cmds);
    assert_eq!(cancels.len(), 1);
    assert_eq!(cancels[0].1, rungs[0].cloid);
    assert!(gone(&mut bracket, cancels[0].0, 10_030).is_empty());
    let ladder = bracket.config().tp_ladder;
    assert_eq!(
        ladder.iter().map(|r| r.share_pct).collect::<Vec<_>>(),
        vec![30.0, 40.0],
        "its 30% stays under the stop"
    );
    assert_eq!(bracket.rung_of(rungs[1].cloid), Some(0));
    assert_eq!(bracket.rung_of(rungs[2].cloid), Some(1));
    assert_eq!(states(&bracket), vec!["armed", "armed"]);
    assert!(bracket.on_tick(20_000).is_empty());
    assert!(bracket.drop_rung(5, 20_000).is_empty());
}

#[test]
fn rung_under_ten_dollars_stays_with_the_stop() {
    // 0.5 at 100: a 10% rung is 0.05 = $5.25 at 105
    let cfg = laddered(&[(105.0, 10.0), (110.0, 90.0)]);
    let (mut bracket, cmds) = Bracket::for_position(7, spec(), true, cfg, d("0.5"), 100.0, 0);
    let legs = placed(&cmds);
    assert_eq!(
        legs.iter().map(|l| (l.tpsl, l.sz)).collect::<Vec<_>>(),
        vec![(Tpsl::Sl, d("0.5")), (Tpsl::Tp, d("0.45"))]
    );
    for leg in &legs {
        ack(&mut bracket, leg.req_id, 0);
    }
    let snapshot = bracket.snapshot();
    assert_eq!(states(&bracket), vec!["small", "armed"]);
    assert!(snapshot.tp_ladder[0]
        .message
        .contains("under the exchange's $10"));
    let said = snapshot
        .events
        .iter()
        .filter(|e| e.text.contains("rung 1 not placed"))
        .count();
    assert_eq!(said, 1);
    assert!(bracket.on_tick(30_000).is_empty());
    assert_eq!(bracket.snapshot().events.len(), snapshot.events.len());
    // the position grows: the rung is worth an order now
    bracket.on_account_position(d("2"), 100.0, 40_000);
    let cmds = bracket.on_tick(41_000);
    let first = placed(&cmds);
    assert!(first
        .iter()
        .any(|c| c.tpsl == Tpsl::Tp && c.sz == d("0.2") && c.trigger_px == d("105")));
}

#[test]
fn one_full_rung_may_be_as_small_as_the_position() {
    let cfg = laddered(&[(105.0, 100.0)]);
    let (_, cmds) = Bracket::for_position(7, spec(), true, cfg, d("0.05"), 100.0, 0);
    let legs = placed(&cmds);
    assert_eq!(legs.len(), 2);
    assert_eq!(legs[1].sz, d("0.05"));
}

#[test]
fn percent_rungs_follow_the_average_entry() {
    let cfg = BracketConfig {
        stop_pct: Some(2.0),
        tp_ladder: vec![TpRung::at_pct(5.0, 50.0), TpRung::at_pct(10.0, 50.0)],
        ..BracketConfig::default()
    };
    let mut bracket = Bracket::new(7, spec(), true, cfg);
    assert_eq!(states(&bracket), vec!["waiting", "waiting"]);
    assert_eq!(bracket.snapshot().tp_ladder[0].trigger_px, "");
    let legs = placed(&bracket.on_task_fill(true, d("1"), d("100"), 0));
    assert_eq!(
        legs.iter().map(|l| l.trigger_px).collect::<Vec<_>>(),
        vec![d("98"), d("105"), d("110")]
    );
    for leg in &legs {
        ack(&mut bracket, leg.req_id, 0);
    }
    // another fill at 104: the average is 102, every level moves with it
    assert!(bracket.on_task_fill(true, d("1"), d("104"), 100).is_empty());
    let cmds = bracket.on_tick(1_100);
    let stop = placed(&cmds);
    assert_eq!((stop[0].sz, stop[0].trigger_px), (d("2"), d("99.96")));
    let cancels = canceled(&cmds);
    assert_eq!(cancels.len(), 2);
    let first = placed(&gone(&mut bracket, cancels[0].0, 1_150));
    assert_eq!((first[0].sz, first[0].trigger_px), (d("1"), d("107.1")));
}

#[test]
fn ladder_replaces_a_single_take_profit() {
    let cfg = BracketConfig {
        stop_pct: Some(2.0),
        tp_px: Some(120.0),
        ..BracketConfig::default()
    };
    let (mut bracket, cmds) = Bracket::for_position(7, spec(), true, cfg, d("1"), 100.0, 0);
    let legs = placed(&cmds);
    for leg in &legs {
        ack(&mut bracket, leg.req_id, 0);
    }
    assert!(bracket.snapshot().tp_ladder.is_empty());
    let cmds = bracket.set_config(laddered(&THIRDS), 10_000);
    let cancels = canceled(&cmds);
    assert_eq!(cancels.len(), 1);
    assert_eq!(cancels[0].1, legs[1].cloid);
    assert!(
        placed(&cmds).is_empty(),
        "no rung next to a take-profit for the whole position"
    );
    gone(&mut bracket, cancels[0].0, 10_050);
    let rungs = placed(&bracket.on_tick(11_500));
    assert_eq!(
        rungs.iter().map(|r| r.sz).collect::<Vec<_>>(),
        vec![d("0.3"), d("0.3"), d("0.4")]
    );
    // and back: the rungs go, then the single take-profit rests alone
    for rung in &rungs {
        ack(&mut bracket, rung.req_id, 11_500);
    }
    let single = BracketConfig {
        stop_pct: Some(2.0),
        tp_px: Some(118.0),
        ..BracketConfig::default()
    };
    let cmds = bracket.set_config(single, 20_000);
    assert_eq!(canceled(&cmds).len(), 3);
}

#[test]
fn rung_gone_on_cancel_waits_for_its_fill() {
    let (mut bracket, _, rungs) = armed(&THIRDS);
    // the account shows the first rung's share sold before its fill arrives
    bracket.on_account_position(d("0.7"), 100.0, 10_000);
    let cmds = bracket.on_tick(11_000);
    let cancels = canceled(&cmds);
    assert_eq!(cancels.len(), 3, "the rungs are resized cancel first");
    let missing = ExecResult::rejected("Order was never placed, already canceled, or filled.");
    let after = bracket.on_exec_result(cancels[0].0, missing, Timing::default(), 11_050);
    assert!(
        placed(&after).is_empty(),
        "not placed again while its fill may be on the way"
    );
    for (req_id, _) in &cancels[1..] {
        gone(&mut bracket, *req_id, 11_060);
    }
    let fill = bracket.on_trigger_fill(&fill(rungs[0].cloid, "0.3", "105"), 11_400);
    assert!(placed(&fill).iter().all(|c| c.tpsl == Tpsl::Sl));
    let later: Vec<Placed> = (12..=20)
        .flat_map(|s| placed(&bracket.on_tick(s * 1_000)))
        .filter(|c| c.tpsl == Tpsl::Tp)
        .collect();
    assert_eq!(states(&bracket)[0], "done");
    assert!(
        later.iter().all(|c| bracket.rung_of(c.cloid) != Some(0)),
        "{later:?}"
    );
}

#[test]
fn take_profit_removed_mid_replacement() {
    let single = |tp: f64| BracketConfig {
        stop_pct: Some(2.0),
        tp_px: Some(tp),
        ..BracketConfig::default()
    };
    let (mut bracket, cmds) =
        Bracket::for_position(7, spec(), true, single(120.0), d("1"), 100.0, 0);
    let legs = placed(&cmds);
    for leg in &legs {
        ack(&mut bracket, leg.req_id, 0);
    }
    // dragged: the new take-profit is on its way, the old one still rests
    let moved = placed(&bracket.set_config(single(118.0), 1_000));
    assert_eq!((moved.len(), moved[0].tpsl), (1, Tpsl::Tp));
    // then replaced by a ladder before the exchange answered
    let cmds = bracket.set_config(laddered(&THIRDS), 1_100);
    let mut cancels: Vec<Cloid> = canceled(&cmds).iter().map(|c| c.1).collect();
    cancels.sort();
    let mut both = vec![legs[1].cloid, moved[0].cloid];
    both.sort();
    assert_eq!(cancels, both, "the old take-profit goes too");
    // the late answer only cancels the new one again
    let again = canceled(&ack(&mut bracket, moved[0].req_id, 1_200));
    assert_eq!(
        again.iter().map(|c| c.1).collect::<Vec<_>>(),
        vec![moved[0].cloid]
    );
    for (req_id, _) in canceled(&cmds).into_iter().chain(again) {
        gone(&mut bracket, req_id, 1_300);
    }
    let rungs = placed(&bracket.on_tick(3_000));
    assert_eq!(
        rungs.iter().map(|r| r.sz).collect::<Vec<_>>(),
        vec![d("0.3"), d("0.3"), d("0.4")]
    );
}

#[test]
fn adoption_recognises_every_rung() {
    let leg = |tpsl, seq, px: &str, sz: &str| AdoptedLeg {
        tpsl,
        cloid: crate::make_cloid_tagged(3, if tpsl == Tpsl::Sl { LEG_SL } else { LEG_TP }, seq, 9),
        trigger_px: d(px),
        sz: d(sz),
    };
    // the first of three rungs fired in the earlier session: 0.7 is left
    let legs = [
        leg(Tpsl::Tp, 4, "115", "0.4"),
        leg(Tpsl::Sl, 5, "98", "0.7"),
        leg(Tpsl::Tp, 3, "110", "0.3"),
    ];
    let (mut bracket, cmds) = Bracket::adopt(21, spec(), true, &legs, d("0.7"), 100.0, 0);
    assert!(cmds.is_empty(), "they fit the position: nothing is sent");
    let snapshot = bracket.snapshot();
    assert_eq!(snapshot.status, "armed");
    assert_eq!(states(&bracket), vec!["armed", "armed"]);
    assert_eq!(
        snapshot
            .tp_ladder
            .iter()
            .map(|r| (r.trigger_px.as_str(), r.sz.as_str()))
            .collect::<Vec<_>>(),
        vec![("110.00", "0.3"), ("115.00", "0.4")],
        "nearest first"
    );
    assert_eq!(bracket.rung_of(legs[2].cloid), Some(0));
    assert_eq!(bracket.rung_of(legs[0].cloid), Some(1));
    assert!(bracket.config().tp_px.is_none());
    assert!(bracket.on_tick(60_000).is_empty());
    // it goes on like a ladder of this session: the next rung shrinks the stop
    let cmds = bracket.on_trigger_fill(&fill(legs[2].cloid, "0.3", "110"), 61_000);
    let stop = placed(&cmds);
    assert_eq!(
        (stop.len(), stop[0].tpsl, stop[0].sz),
        (1, Tpsl::Sl, d("0.4"))
    );
    assert_eq!(states(&bracket), vec!["done", "armed"]);

    // one take-profit of the stop's size is the single take-profit it always was
    let pair = [leg(Tpsl::Sl, 1, "98", "1"), leg(Tpsl::Tp, 2, "110", "1")];
    let (single, cmds) = Bracket::adopt(22, spec(), true, &pair, d("1"), 100.0, 0);
    assert!(cmds.is_empty());
    assert_eq!(single.config().tp_px, Some(110.0));
    assert!(single.config().tp_ladder.is_empty());

    // rungs larger than what is left of the position shrink in proportion, cancel first
    let stale = [
        leg(Tpsl::Sl, 1, "98", "1"),
        leg(Tpsl::Tp, 2, "110", "0.5"),
        leg(Tpsl::Tp, 3, "115", "0.5"),
    ];
    let (_, cmds) = Bracket::adopt(23, spec(), true, &stale, d("0.6"), 100.0, 0);
    let stop = placed(&cmds);
    assert_eq!(
        (stop.len(), stop[0].tpsl, stop[0].sz),
        (1, Tpsl::Sl, d("0.6"))
    );
    assert_eq!(canceled(&cmds).len(), 2);
}

#[test]
fn rungs_alone_are_adopted_without_a_stop() {
    let leg = |seq, px: &str, sz: &str| AdoptedLeg {
        tpsl: Tpsl::Tp,
        cloid: crate::make_cloid_tagged(3, LEG_TP, seq, 9),
        trigger_px: d(px),
        sz: d(sz),
    };
    let legs = [leg(1, "110", "0.25"), leg(2, "115", "0.25")];
    let (bracket, cmds) = Bracket::adopt(21, spec(), true, &legs, d("1"), 100.0, 0);
    assert!(cmds.is_empty());
    assert_eq!(states(&bracket), vec!["armed", "armed"]);
    assert_eq!(bracket.snapshot().status, "armed");
    assert!(bracket.snapshot().sl.is_none());
}

/// What reaches a stop that follows the account, in the race between the account snapshots and
/// the fill stream (exchange times in ms).
#[derive(Debug, Clone, Copy, PartialEq)]
enum Seen {
    /// rung 1 (0.3) filled at 10 000
    Rung1,
    /// rung 2 (0.3) filled at 10 500
    Rung2,
    /// a snapshot taken at 10 200, between the two fills: 0.7 left
    Between,
    /// a snapshot taken at 9 000, before both: 1.0, arriving late
    Stale,
}

/// Answers everything the stop sends (placements rest, cancels succeed) and what it sends on
/// those answers, checking that no stop-loss it places is smaller than `floor`.
fn answer_all(bracket: &mut Bracket, mut cmds: Vec<ExecCmd>, now: u64, floor: Decimal) {
    while let Some(cmd) = cmds.pop() {
        let result = match &cmd {
            ExecCmd::PlaceTrigger { tpsl, sz, .. } => {
                assert!(
                    *tpsl != Tpsl::Sl || *sz >= floor,
                    "a stop-loss of {sz} for a position of {floor}"
                );
                ExecResult::Resting {
                    oid: 5_000 + cmd.req_id(),
                }
            }
            _ => ExecResult::Canceled,
        };
        cmds.extend(bracket.on_exec_result(cmd.req_id(), result, Timing::default(), now));
    }
}

/// Runs one order of arrival; returns the size the stop protects once everything settled.
fn race(order: &[Seen]) -> Decimal {
    let (mut bracket, _, rungs) = armed(&THIRDS);
    // Every event is handled after the exchange is at 0.4: the stop must never protect less.
    let real = d("0.4");
    let mut now = 11_000;
    for seen in order {
        now += 10;
        let cmds = match seen {
            Seen::Rung1 | Seen::Rung2 => {
                let (rung, tid, at) = match seen {
                    Seen::Rung1 => (&rungs[0], 101, 10_000),
                    _ => (&rungs[1], 102, 10_500),
                };
                let mut f = fill(rung.cloid, "0.3", "110");
                f.tid = tid;
                f.time_ms = at;
                bracket.on_trigger_fill(&f, now)
            }
            Seen::Between => bracket.on_account_position_at(d("0.7"), 100.0, Some(10_200), now),
            Seen::Stale => bracket.on_account_position_at(d("1"), 100.0, Some(9_000), now),
        };
        assert!(
            bracket.protected() >= real,
            "{order:?}: after {seen:?} the stop protects {} of {real}",
            bracket.protected()
        );
        answer_all(&mut bracket, cmds, now, real);
    }
    for t in [now + 1_500, now + 5_000, now + 20_000] {
        let cmds = bracket.on_tick(t);
        answer_all(&mut bracket, cmds, t, real);
    }
    assert_eq!(states(&bracket), vec!["done", "done", "armed"], "{order:?}");
    assert_eq!(
        bracket.snapshot().sl.map(|leg| leg.sz),
        Some(px::wire(bracket.protected())),
        "{order:?}: the resting stop-loss matches"
    );
    bracket.protected()
}

#[test]
fn a_fill_and_the_snapshot_holding_it_count_once_in_every_order() {
    use Seen::*;
    let base = [Rung1, Rung2, Between];
    let mut orders: Vec<Vec<Seen>> = Vec::new();
    for a in 0..3 {
        for b in 0..3 {
            for c in 0..3 {
                if a == b || b == c || a == c {
                    continue;
                }
                let order = vec![base[a], base[b], base[c]];
                // as it came; a fill delivered twice; a stale snapshot first or last
                orders.push(order.clone());
                orders.push([order.clone(), vec![order[0]]].concat());
                orders.push([vec![Stale], order.clone()].concat());
                orders.push([order.clone(), vec![Stale]].concat());
                orders.push([order.clone(), vec![Rung2, Stale, Rung1]].concat());
            }
        }
    }
    assert_eq!(orders.len(), 30);
    for order in &orders {
        assert_eq!(race(order), d("0.4"), "{order:?}");
    }
}

#[test]
fn a_newer_snapshot_after_the_fills_changes_nothing() {
    let (mut bracket, _, rungs) = armed(&THIRDS);
    let mut f = fill(rungs[0].cloid, "0.3", "105");
    f.time_ms = 10_000;
    // the snapshot that holds the fill comes first, then the fill, then the same snapshot again
    let cmds = bracket.on_account_position_at(d("0.7"), 100.0, Some(10_100), 10_150);
    answer_all(&mut bracket, cmds, 10_150, d("0.7"));
    let cmds = bracket.on_trigger_fill(&f, 10_200);
    answer_all(&mut bracket, cmds, 10_200, d("0.7"));
    let cmds = bracket.on_account_position_at(d("0.7"), 100.0, Some(10_100), 10_250);
    assert!(cmds.is_empty());
    let cmds = bracket.on_tick(12_000);
    answer_all(&mut bracket, cmds, 12_000, d("0.7"));
    assert_eq!(bracket.position(), d("0.7"));
    assert_eq!(bracket.snapshot().sl.unwrap().sz, "0.7");
    // the same fill again (a reconnect replays it) is not counted again
    assert!(bracket.on_trigger_fill(&f, 12_100).is_empty());
    assert_eq!(bracket.position(), d("0.7"));
}

#[test]
fn a_fill_younger_than_the_snapshot_still_shrinks_the_stop() {
    let (mut bracket, _, rungs) = armed(&THIRDS);
    let cmds = bracket.on_account_position_at(d("1"), 100.0, Some(9_000), 9_100);
    assert!(cmds.is_empty(), "the snapshot shows what the stop protects");
    let mut f = fill(rungs[0].cloid, "0.3", "105");
    f.time_ms = 10_000;
    let cmds = bracket.on_trigger_fill(&f, 10_050);
    assert_eq!(bracket.position(), d("0.7"));
    let stop = placed(&cmds);
    assert_eq!(
        (stop.len(), stop[0].tpsl, stop[0].sz),
        (1, Tpsl::Sl, d("0.7"))
    );
}
