// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A third reading of the exchange stop: an order that lands after the exchange denied it, when the stop that stands is
//! the right one already, and whose orders are taken for one stop.

use super::*;
use std::collections::HashMap;
use std::str::FromStr;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

fn at(stop_px: f64) -> BracketConfig {
    BracketConfig {
        stop_px: Some(stop_px),
        ..BracketConfig::default()
    }
}

fn bracket() -> Bracket {
    let spec = MarketSpec {
        coin: "xyz:NVDA".into(),
        asset_id: 110_002,
        sz_decimals: 3,
        taker_fee: 0.00009,
        maker_fee: 0.00003,
        spot: false,
    };
    Bracket::new(7, spec, true, at(98.0))
}

fn placed(cmds: &[ExecCmd]) -> (u64, Cloid) {
    match cmds {
        [ExecCmd::PlaceTrigger { req_id, cloid, .. }] => (*req_id, *cloid),
        other => panic!("one trigger order, not {other:?}"),
    }
}

fn canceled(cmds: &[ExecCmd]) -> Vec<Cloid> {
    cmds.iter()
        .filter_map(|cmd| match cmd {
            ExecCmd::CancelByCloid { cloid, .. } => Some(*cloid),
            _ => None,
        })
        .collect()
}

fn lost(bracket: &mut Bracket, req: u64, now_ms: u64) {
    let sent = bracket.on_exec_result(
        req,
        ExecResult::transport("timeout"),
        Timing::default(),
        now_ms,
    );
    assert_eq!(canceled(&sent), []);
}

/// A stop at 98 for 1 that rests.
fn resting(bracket: &mut Bracket) -> Cloid {
    let (req, right) = placed(&bracket.on_task_fill(true, d("1"), d("100"), 0));
    bracket.on_exec_result(req, ExecResult::Resting { oid: 1 }, Timing::default(), 10);
    assert!(bracket.sl_armed());
    right
}

/// The answers to `late` and to the order after it, for the right stop again, are lost. The exchange denies the first of
/// the two, and then it rests after all. What is taken off for it, the desk's ticks included.
fn landed_late(bracket: &mut Bracket, req: u64, late: Cloid, now_ms: u64) -> Vec<Cloid> {
    let mut sent = Vec::new();
    for at in (now_ms..now_ms + 1_700).step_by(100) {
        sent.extend(bracket.on_tick(at));
    }
    let (again, _) = placed(&sent);
    assert_ne!(again, req);
    lost(bracket, again, now_ms + 1_800);
    let mut sent = bracket.on_order_final(late, false, now_ms + 2_300);
    assert!(canceled(&sent).is_empty(), "{sent:?}");
    sent.extend(bracket.on_order_open(late, now_ms + 2_600));
    canceled(&sent)
}

/// The stop is dragged to 90 and back to 98 while the connection loses the answers. The one at 98 rests all the time and
/// is what was asked for. The order at 90 lands late: the one at 98 is not taken off for it before another one rests at
/// 98.
#[test]
fn a_late_stop_does_not_take_off_the_one_at_the_right_price() {
    let mut bracket = bracket();
    let right = resting(&mut bracket);
    let (req, late) = placed(&bracket.set_config(at(90.0), 1_000));
    lost(&mut bracket, req, 1_100);
    assert!(bracket.set_config(at(98.0), 1_200).is_empty());
    let gone = landed_late(&mut bracket, req, late, 1_300);
    assert!(
        !gone.contains(&right),
        "the stop at 98 goes, the one at 90 is all that is known to rest"
    );
}

/// Part of the position is closed and bought back while the connection loses the answers. The late order is for the
/// smaller size: the one for the whole position is not taken off for it before another such one rests.
#[test]
fn a_late_stop_does_not_take_off_the_one_of_the_right_size() {
    let mut bracket = bracket();
    let right = resting(&mut bracket);
    let mut sent = bracket.on_task_fill(false, d("0.6"), d("100"), 1_000);
    for at in (1_000..2_500).step_by(100) {
        sent.extend(bracket.on_tick(at));
    }
    let (req, late) = placed(&sent);
    lost(&mut bracket, req, 2_600);
    assert!(bracket
        .on_task_fill(true, d("0.6"), d("100"), 2_700)
        .is_empty());
    let gone = landed_late(&mut bracket, req, late, 2_800);
    assert!(
        !gone.contains(&right),
        "the stop for 1 goes, the one for 0.4 is all that is known to rest"
    );
}

/// The exchange denied an order of the stop, the stop was moved many times after that, and then the order rests after
/// all. It is still an order of this stop, and it is taken off. Found by the fuzzer, seed 1f40a3b2f4af75c1: the record of
/// the order was dropped for newer ones, and two stops rested.
#[test]
fn a_late_stop_is_known_after_many_moves() {
    let mut bracket = bracket();
    resting(&mut bracket);
    let (req, late) = placed(&bracket.set_config(at(90.0), 1_000));
    lost(&mut bracket, req, 1_100);
    let mut sent = bracket.on_order_final(late, false, 3_200);
    for step in 1..=20_u32 {
        let now_ms = 3_200 + u64::from(step) * 100;
        let (req, _) = placed(&sent);
        let oid = u64::from(step) + 1;
        let off =
            bracket.on_exec_result(req, ExecResult::Resting { oid }, Timing::default(), now_ms);
        for cmd in &off {
            if let ExecCmd::CancelByCloid { req_id, .. } = cmd {
                bracket.on_exec_result(*req_id, ExecResult::Canceled, Timing::default(), now_ms);
            }
        }
        sent = bracket.set_config(at(90.0 + f64::from(step) / 10.0), now_ms + 50);
    }
    let gone = canceled(&bracket.on_order_open(late, 5_400));
    assert_eq!(gone, [late], "the late stop stays beside the other one");
}

/// The mark by which the orders of one stop are known is 32 bits of a hash. No two stops of the numbers a desk really
/// gives share one: every session tag with its first 400 stops, and one session with 60,000.
#[test]
fn no_two_stops_of_real_numbers_share_a_mark() {
    let desks = (1..=255_u8).flat_map(|tag| (1..=400_u32).map(move |engine| (tag, engine)));
    let one = (401..=60_000_u32).map(|engine| (1_u8, engine));
    let mut seen: HashMap<u32, (u8, u32)> = HashMap::new();
    for (tag, engine) in desks.chain(one) {
        let first = crate::make_cloid_tagged(engine, LEG_SL, 1, tag);
        if let Some(other) = seen.insert(stop_lineage(&first), (tag, engine)) {
            panic!("{other:?} and {:?} have one mark", (tag, engine));
        }
    }
}
