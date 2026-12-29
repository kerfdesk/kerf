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

fn cfg(stop_pct: Option<f64>, stop_px: Option<f64>, tp_pct: Option<f64>) -> BracketConfig {
    BracketConfig {
        stop_pct,
        stop_px,
        tp_pct,
        tp_px: None,
        tp_ladder: Vec::new(),
    }
}

struct Trigger {
    req_id: u64,
    is_buy: bool,
    trigger_px: Decimal,
    limit_px: Decimal,
    sz: Decimal,
    tpsl: Tpsl,
    cloid: Cloid,
}

fn triggers(cmds: &[ExecCmd]) -> Vec<Trigger> {
    cmds.iter()
        .map(|cmd| match cmd {
            ExecCmd::PlaceTrigger {
                req_id,
                is_buy,
                trigger_px,
                limit_px,
                sz,
                tpsl,
                cloid,
                asset,
                coin,
                reduce_only,
            } => {
                assert_eq!((coin.as_str(), *asset), ("xyz:NVDA", 110_002));
                assert!(*reduce_only, "a stop and its take-profits only reduce");
                Trigger {
                    req_id: *req_id,
                    is_buy: *is_buy,
                    trigger_px: *trigger_px,
                    limit_px: *limit_px,
                    sz: *sz,
                    tpsl: *tpsl,
                    cloid: *cloid,
                }
            }
            other => panic!("expected a trigger order, got {other:?}"),
        })
        .collect()
}

fn cancels(cmds: &[ExecCmd]) -> Vec<(u64, Cloid)> {
    cmds.iter()
        .map(|cmd| match cmd {
            ExecCmd::CancelByCloid { req_id, cloid, .. } => (*req_id, *cloid),
            other => panic!("expected a cancel by cloid, got {other:?}"),
        })
        .collect()
}

fn ack(bracket: &mut Bracket, req_id: u64) -> Vec<ExecCmd> {
    bracket.on_exec_result(
        req_id,
        ExecResult::Resting { oid: 900 + req_id },
        Timing::default(),
        0,
    )
}

fn trigger_fill(cloid: Cloid, sz: &str, px: &str, is_buy: bool) -> Fill {
    Fill {
        coin: "xyz:NVDA".into(),
        oid: 1,
        cloid: Some(cloid),
        tid: 1,
        px: d(px),
        sz: d(sz),
        is_buy,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: 0,
    }
}

/// Spot has no exchange stops: a bracket on a spot market places nothing and says why, once.
#[test]
fn no_exchange_stop_on_spot() {
    let spot = MarketSpec {
        coin: "@107".into(),
        asset_id: 10_107,
        spot: true,
        ..spec()
    };
    let mut bracket = Bracket::new(7, spot.clone(), true, cfg(Some(2.0), None, None));
    assert!(bracket
        .on_task_fill(true, d("1.5"), d("60.5"), 0)
        .is_empty());
    assert!(bracket
        .on_task_fill(true, d("0.5"), d("60.6"), 100)
        .is_empty());
    assert!(bracket.on_tick(5_000).is_empty());
    let snapshot = bracket.snapshot();
    assert_eq!(snapshot.status, "rejected");
    let said = snapshot
        .events
        .iter()
        .filter(|e| e.text == "an exchange stop is not available on a spot market (@107)")
        .count();
    assert_eq!(said, 1);
    let (stop, placed) =
        Bracket::for_position(8, spot, true, cfg(Some(2.0), None, None), d("3"), 60.5, 0);
    assert!(placed.is_empty() && !stop.sl_armed());
}

#[test]
fn first_fill_arms_a_reduce_only_stop() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    assert_eq!(bracket.snapshot().status, "waiting");
    let placed = triggers(&bracket.on_task_fill(true, d("1.5"), d("128.00"), 0));
    assert_eq!(placed.len(), 1);
    let sl = &placed[0];
    assert!(
        !sl.is_buy && sl.tpsl == Tpsl::Sl,
        "a long is protected by a sell stop"
    );
    assert_eq!(sl.sz, d("1.5"));
    assert_eq!(sl.trigger_px, d("125.44"), "128.00 - 2%");
    assert_eq!(
        sl.limit_px,
        d("112.89"),
        "the market order may fill down to 10% below the trigger"
    );
    assert_eq!(parse_cloid(&sl.cloid), Some((7, LEG_SL, 1)));
    assert_eq!(bracket.snapshot().status, "arming");
    assert!(ack(&mut bracket, sl.req_id).is_empty());
    let snapshot = bracket.snapshot();
    assert_eq!(snapshot.status, "armed");
    assert!(bracket.sl_armed() && bracket.is_active());
    assert_eq!(bracket.armed_trigger(Tpsl::Sl), Some(d("125.44")));
    assert_eq!(snapshot.sl.unwrap().sz, "1.5");
}

#[test]
fn fill_burst_resizes_new_before_old() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let first = triggers(&bracket.on_task_fill(true, d("1.5"), d("128.00"), 0)).remove(0);
    ack(&mut bracket, first.req_id);
    assert!(
        bracket
            .on_task_fill(true, d("0.5"), d("127.00"), 100)
            .is_empty(),
        "debounced"
    );
    assert!(bracket
        .on_task_fill(true, d("1"), d("126.00"), 300)
        .is_empty());
    // a second after the first of them, not after the last
    assert!(bracket.on_tick(1_099).is_empty());
    let resized = triggers(&bracket.on_tick(1_100)).remove(0);
    // 3 shares at an average of 127.1667: the stop moves with the average entry.
    assert_eq!((resized.sz, resized.trigger_px), (d("3"), d("124.62")));
    assert_ne!(resized.cloid, first.cloid);
    assert_eq!(
        bracket.snapshot().status,
        "resizing",
        "the old stop still protects while the new one is placed"
    );
    let cancel = cancels(&ack(&mut bracket, resized.req_id));
    assert_eq!(cancel.len(), 1);
    assert_eq!(
        cancel[0].1, first.cloid,
        "only now is the old stop canceled"
    );
    bracket.on_exec_result(cancel[0].0, ExecResult::Canceled, Timing::default(), 1_400);
    assert_eq!(bracket.snapshot().status, "armed");
    assert_eq!(bracket.snapshot().sl.unwrap().sz, "3");
}

#[test]
fn take_profit_fill_cancels_the_stop() {
    let mut bracket = Bracket::new(9, spec(), true, cfg(Some(2.0), None, Some(3.0)));
    let placed = triggers(&bracket.on_task_fill(true, d("1.5"), d("128.00"), 0));
    assert_eq!(placed.len(), 2);
    let (sl, tp) = (&placed[0], &placed[1]);
    assert_eq!(
        (tp.tpsl, tp.is_buy, tp.trigger_px),
        (Tpsl::Tp, false, d("131.84")),
        "128.00 + 3%"
    );
    assert_eq!(parse_cloid(&tp.cloid), Some((9, LEG_TP, 2)));
    ack(&mut bracket, sl.req_id);
    ack(&mut bracket, tp.req_id);
    assert_eq!(bracket.armed_trigger(Tpsl::Tp), Some(d("131.84")));
    // The exchange triggered the take-profit: the position is gone, the stop must go too.
    let cancel =
        cancels(&bracket.on_trigger_fill(&trigger_fill(tp.cloid, "1.5", "131.90", false), 10));
    assert_eq!(cancel.len(), 1);
    assert_eq!(cancel[0].1, sl.cloid);
    bracket.on_exec_result(cancel[0].0, ExecResult::Canceled, Timing::default(), 20);
    assert_eq!(bracket.snapshot().status, "flat");
    assert!(!bracket.is_active());
}

#[test]
fn a_flat_account_cancels_every_leg() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(1.0), None, Some(1.0)));
    let placed = triggers(&bracket.on_task_fill(true, d("2"), d("100"), 0));
    for leg in &placed {
        ack(&mut bracket, leg.req_id);
    }
    let cancel = cancels(&bracket.on_account_flat(50));
    assert_eq!(cancel.len(), 2);
    for (req, _) in cancel {
        bracket.on_exec_result(
            req,
            ExecResult::rejected("Order was never placed, already canceled, or filled."),
            Timing::default(),
            60,
        );
    }
    assert!(!bracket.is_active());
    assert!(bracket.on_account_flat(70).is_empty(), "nothing left to do");
}

#[test]
fn a_fixed_stop_price_and_input_checks() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(None, Some(120.0), None));
    let sl = triggers(&bracket.on_task_fill(true, d("1"), d("128"), 0)).remove(0);
    assert_eq!(
        sl.trigger_px,
        d("120"),
        "a fixed stop does not move with the entry"
    );
    assert!(
        cfg(None, Some(130.0), None).validate(true, 128.0).is_err(),
        "a long's stop above the price would fire at once"
    );
    assert!(
        cfg(None, Some(120.0), None).validate(false, 128.0).is_err(),
        "a short's stop below the price"
    );
    assert!(cfg(None, None, None).validate(true, 128.0).is_err());
    assert!(cfg(Some(60.0), None, None).validate(true, 128.0).is_err());
    assert!(cfg(Some(2.0), None, Some(-1.0))
        .validate(true, 128.0)
        .is_err());
    assert!(cfg(Some(2.0), None, Some(3.0))
        .validate(true, 128.0)
        .is_ok());
    assert!(cfg(None, Some(130.0), None).validate(false, 128.0).is_ok());
}

#[test]
fn take_profits_of_the_task_shrink_the_stop() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let first = triggers(&bracket.on_task_fill(true, d("2"), d("100"), 0)).remove(0);
    assert_eq!(first.trigger_px, d("98"));
    ack(&mut bracket, first.req_id);
    // A ladder's take-profit sold 0.5: 1.5 left at the same average entry.
    assert!(bracket
        .on_task_fill(false, d("0.5"), d("101"), 10)
        .is_empty());
    let smaller = triggers(&bracket.on_tick(1_010)).remove(0);
    assert_eq!((smaller.sz, smaller.trigger_px), (d("1.5"), d("98")));
    // The rest sold too: nothing left to protect, cancel at once.
    ack(&mut bracket, smaller.req_id);
    let cancel = cancels(&bracket.on_task_fill(false, d("2"), d("101"), 2_000));
    assert!(cancel.iter().any(|(_, c)| *c == smaller.cloid));
}

#[test]
fn a_rejected_replacement_keeps_the_old_stop() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let first = triggers(&bracket.on_task_fill(true, d("1"), d("100"), 0)).remove(0);
    ack(&mut bracket, first.req_id);
    bracket.on_task_fill(true, d("1"), d("100"), 10);
    let replacement = triggers(&bracket.on_tick(2_000)).remove(0);
    let out = bracket.on_exec_result(
        replacement.req_id,
        ExecResult::rejected("Insufficient margin to place order."),
        Timing::default(),
        2_100,
    );
    assert!(out.is_empty(), "the old stop is not canceled");
    assert!(bracket.sl_armed());
    assert_eq!(bracket.armed_trigger(Tpsl::Sl), Some(d("98")));
}

#[test]
fn racing_cancel_is_repeated() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let sl = triggers(&bracket.on_task_fill(true, d("1"), d("100"), 0)).remove(0);
    let cancel = cancels(&bracket.on_account_flat(5)).remove(0);
    // The cancel reached the exchange before the order did.
    let missing = ExecResult::rejected("Order was never placed, already canceled, or filled.");
    assert!(bracket
        .on_exec_result(cancel.0, missing, Timing::default(), 6)
        .is_empty());
    // The placement is acknowledged afterwards: cancel it again.
    let again = cancels(&ack(&mut bracket, sl.req_id));
    assert_eq!(again.len(), 1);
    assert_eq!(again[0].1, sl.cloid);
    bracket.on_exec_result(again[0].0, ExecResult::Canceled, Timing::default(), 8);
    assert!(!bracket.is_active());
}

#[test]
fn stop_removed_by_hand_stays_off() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let sl = triggers(&bracket.on_task_fill(true, d("1"), d("100"), 0)).remove(0);
    ack(&mut bracket, sl.req_id);
    let cancel = cancels(&bracket.disarm(10)).remove(0);
    bracket.on_exec_result(cancel.0, ExecResult::Canceled, Timing::default(), 20);
    assert!(
        bracket.on_task_fill(true, d("1"), d("100"), 30).is_empty(),
        "more fills do not bring it back"
    );
    assert!(bracket.on_tick(5_000).is_empty());
    assert_eq!(bracket.snapshot().status, "disarmed");
    assert!(!bracket.is_active(), "a disarmed stop blocks nothing");
}

#[test]
fn short_gets_a_buy_stop_above() {
    let mut bracket = Bracket::new(3, spec(), false, cfg(Some(1.0), None, None));
    assert!(
        bracket.on_task_fill(true, d("1"), d("50"), 0).is_empty(),
        "a buy only reduces a short that does not exist yet"
    );
    let sl = triggers(&bracket.on_task_fill(false, d("2"), d("50.00"), 0)).remove(0);
    assert!(sl.is_buy);
    assert_eq!(sl.trigger_px, d("50.5"));
    assert_eq!(sl.limit_px, d("55.55"), "10% above the trigger, rounded up");
}

#[test]
fn set_sl_follows_the_account() {
    // Long 2 at 100 held already; Set SL 5% from the positions table.
    let (mut bracket, cmds) = Bracket::for_position(
        40,
        spec(),
        true,
        cfg(Some(5.0), None, None),
        d("2"),
        100.0,
        0,
    );
    let sl = triggers(&cmds).remove(0);
    assert!(bracket.follows_account() && bracket.snapshot().position_stop);
    assert_eq!(
        (sl.is_buy, sl.sz, sl.trigger_px, sl.tpsl),
        (false, d("2"), d("95"), Tpsl::Sl)
    );
    assert_eq!(parse_cloid(&sl.cloid), Some((40, LEG_SL, 1)));
    ack(&mut bracket, sl.req_id);
    assert_eq!(bracket.snapshot().status, "armed");

    // The same snapshot again changes nothing.
    assert!(bracket.on_account_position(d("2"), 100.0, 500).is_empty());
    // Half closed with the 50% button: the stop shrinks after the burst settles.
    assert!(
        bracket.on_account_position(d("1"), 100.0, 1_000).is_empty(),
        "debounced"
    );
    let resized = triggers(&bracket.on_tick(2_000)).remove(0);
    assert_eq!((resized.sz, resized.trigger_px), (d("1"), d("95")));
    let cancel = cancels(&ack(&mut bracket, resized.req_id));
    assert_eq!(
        cancel[0].1, sl.cloid,
        "the old stop goes once the new one rests"
    );

    // Closed (or flipped) elsewhere: nothing is left to protect.
    let gone = cancels(&bracket.on_account_position(d("-0.5"), 100.0, 3_000));
    assert_eq!(gone[0].1, resized.cloid);
    assert_eq!(bracket.position(), Decimal::ZERO);
}

#[test]
fn set_sl_again_moves_the_stop() {
    let (mut bracket, cmds) = Bracket::for_position(
        41,
        spec(),
        false,
        cfg(Some(2.0), None, None),
        d("3"),
        50.0,
        0,
    );
    let first = triggers(&cmds).remove(0);
    assert_eq!(
        (first.is_buy, first.trigger_px),
        (true, d("51")),
        "a short's stop is a buy above the entry"
    );
    ack(&mut bracket, first.req_id);
    let moved = triggers(&bracket.set_config(cfg(None, Some(52.5), Some(4.0)), 100));
    assert_eq!(moved.len(), 2, "new stop level plus the take-profit");
    assert_eq!(
        (moved[0].tpsl, moved[0].trigger_px, moved[0].sz),
        (Tpsl::Sl, d("52.5"), d("3"))
    );
    assert_eq!((moved[1].tpsl, moved[1].trigger_px), (Tpsl::Tp, d("48")));

    // A task's stop never grows with size the task did not build...
    let mut task = Bracket::new(42, spec(), true, cfg(Some(2.0), None, None));
    assert!(task.on_account_position(d("5"), 100.0, 0).is_empty());
    assert_eq!(task.position(), Decimal::ZERO);
    let sl = triggers(&task.on_task_fill(true, d("2"), d("100"), 10)).remove(0);
    ack(&mut task, sl.req_id);
    assert!(
        task.on_account_position(d("6"), 90.0, 20).is_empty(),
        "more size elsewhere: unchanged"
    );
    assert!(task.on_tick(5_000).is_empty());
    // ...but shrinks when part of the position is closed by hand, at its own average entry.
    assert!(
        task.on_account_position(d("0.5"), 90.0, 6_000).is_empty(),
        "debounced"
    );
    let shrunk = triggers(&task.on_tick(7_000)).remove(0);
    assert_eq!((shrunk.sz, shrunk.trigger_px), (d("0.5"), d("98")));
    assert_eq!(task.snapshot().position, "0.5");
    assert_eq!(
        task.position(),
        d("2"),
        "the task's own position is unchanged"
    );
}

#[test]
fn take_profit_is_not_counted_twice() {
    let mut ladder = Bracket::new(43, spec(), true, cfg(Some(2.0), None, None));
    let sl = triggers(&ladder.on_task_fill(true, d("2"), d("100"), 0)).remove(0);
    ack(&mut ladder, sl.req_id);
    // The take-profit of 0.5 filled on the exchange: the snapshot shows it before the fill does.
    assert!(ladder.on_account_position(d("1.5"), 100.0, 100).is_empty());
    let resized = triggers(&ladder.on_tick(1_100)).remove(0);
    assert_eq!(resized.sz, d("1.5"));
    ack(&mut ladder, resized.req_id);
    // Then the fill arrives: still 1.5, nothing more to send.
    assert!(ladder
        .on_task_fill(false, d("0.5"), d("101"), 1_200)
        .is_empty());
    assert!(ladder.on_tick(2_300).is_empty(), "no second shrink");
    assert_eq!(ladder.snapshot().position, "1.5");
    // A new entry fill lifts the cap until the next snapshot.
    assert!(ladder.on_task_fill(true, d("1"), d("99"), 2_400).is_empty());
    let grown = triggers(&ladder.on_tick(3_400)).remove(0);
    assert_eq!(grown.sz, d("2.5"));
}

#[test]
fn immediate_position_stop_is_refused() {
    let stop = cfg(Some(5.0), None, None);
    // Long from 100, now 94: 5% below the entry is 95, above the price.
    assert!(stop
        .validate_for_position(true, 100.0, 94.0)
        .unwrap_err()
        .contains("not below the price"));
    assert!(stop.validate_for_position(true, 100.0, 99.0).is_ok());
    // Short from 100, now 106: the stop at 105 is below the price.
    assert!(stop
        .validate_for_position(false, 100.0, 106.0)
        .unwrap_err()
        .contains("not above the price"));
    assert_eq!(stop.stop_for(false, 100.0), Some(105.0));
    assert!(
        cfg(None, Some(101.0), None)
            .validate_for_position(true, 100.0, 100.5)
            .is_err(),
        "a fixed stop above a long's price"
    );
}

fn no_answer() -> ExecResult {
    ExecResult::transport("timeout")
}

/// The answer to a stop's placement is lost. It may rest, and it may be the only one: it is not
/// taken off, the exchange is asked about it, and with no word another one goes out beside it. The
/// first one goes when the second rests, so there is one stop in the end and never none.
#[test]
fn a_stop_with_a_lost_answer_stays_until_another_rests() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let first = triggers(&bracket.on_task_fill(true, d("1"), d("100"), 0)).remove(0);
    let sent = bracket.on_exec_result(first.req_id, no_answer(), Timing::default(), 10);
    assert!(sent.is_empty(), "nothing is taken off: {sent:?}");
    assert_eq!(bracket.unknown_orders(), vec![first.cloid]);
    assert!(bracket.claimed_cloids().contains(&first.cloid));
    assert!(
        !bracket.sl_armed(),
        "not confirmed, so not called protected"
    );
    assert!(bracket.on_tick(1_000).is_empty(), "the word may still come");
    let again = triggers(&bracket.on_tick(2_000)).remove(0);
    assert_ne!(again.cloid, first.cloid);
    assert_eq!((again.sz, again.trigger_px), (d("1"), d("98")));
    let gone = cancels(&ack(&mut bracket, again.req_id));
    assert_eq!(
        gone.iter().map(|c| c.1).collect::<Vec<_>>(),
        vec![first.cloid],
        "taken off once the other one rests"
    );
    bracket.on_exec_result(
        gone[0].0,
        ExecResult::rejected("Order was never placed, already canceled, or filled."),
        Timing::default(),
        2_100,
    );
    assert_eq!(bracket.claimed_cloids(), vec![again.cloid]);
}

/// The exchange knows the stop by its client id: it is kept as it is, and the stop it replaces goes.
#[test]
fn a_stop_with_a_lost_answer_is_recognized_by_its_client_id() {
    let (mut bracket, sent) = Bracket::for_position(
        7,
        spec(),
        true,
        cfg(Some(2.0), None, None),
        d("1"),
        100.0,
        0,
    );
    let old = triggers(&sent).remove(0);
    ack(&mut bracket, old.req_id);
    bracket.on_position_by_fill(d("2"), d("100"), 100, 100);
    let grown = triggers(&bracket.on_tick(1_200)).remove(0);
    assert_eq!(grown.sz, d("2"));
    assert!(bracket
        .on_exec_result(grown.req_id, no_answer(), Timing::default(), 1_300)
        .is_empty());
    let gone = cancels(&bracket.on_order_open(grown.cloid, 1_400));
    assert_eq!(
        gone.iter().map(|c| c.1).collect::<Vec<_>>(),
        vec![old.cloid]
    );
    bracket.on_exec_result(gone[0].0, ExecResult::Canceled, Timing::default(), 1_500);
    assert_eq!(bracket.resting_cloids(), vec![grown.cloid]);
    assert!(bracket.unknown_orders().is_empty());
    // the same word again, and a tick later: nothing is left to do
    assert!(bracket.on_order_open(grown.cloid, 1_600).is_empty());
    assert!(bracket.on_tick(10_000).is_empty());
}

/// The exchange never had it: it is placed again at once, and the stop before it stays until then.
#[test]
fn a_stop_that_never_arrived_is_placed_again() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let first = triggers(&bracket.on_task_fill(true, d("1"), d("100"), 0)).remove(0);
    bracket.on_exec_result(first.req_id, no_answer(), Timing::default(), 10);
    let again = triggers(&bracket.on_order_final(first.cloid, false, 700));
    assert_eq!(again.len(), 1);
    assert!(
        cancels(&ack(&mut bracket, again[0].req_id)).is_empty(),
        "nothing of the first one is left to take off"
    );
    assert_eq!(bracket.claimed_cloids(), vec![again[0].cloid]);
}

/// The position closes while a stop's answer is lost: that stop is taken off by its client id, it
/// must not wait for the next position.
#[test]
fn a_stop_with_a_lost_answer_goes_with_the_position() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let first = triggers(&bracket.on_task_fill(true, d("1"), d("100"), 0)).remove(0);
    bracket.on_exec_result(first.req_id, no_answer(), Timing::default(), 10);
    let gone = cancels(&bracket.on_account_flat(100));
    assert_eq!(
        gone.iter().map(|c| c.1).collect::<Vec<_>>(),
        vec![first.cloid]
    );
}

fn rate_limited() -> ExecResult {
    ExecResult::Rejected {
        kind: RejectKind::RateLimited,
        message: "HTTP 429: rate limited".into(),
    }
}

/// The user widens the stop 98 -> 95 and the cancel of the old stop is rate-limited: it has to be
/// sent again, or two stops stay on Hyperliquid and the tighter old one closes the position.
#[test]
fn refused_old_stop_cancel_is_retried() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let old = triggers(&bracket.on_task_fill(true, d("1"), d("100"), 0)).remove(0);
    ack(&mut bracket, old.req_id);
    let new = triggers(&bracket.set_config(cfg(Some(5.0), None, None), 100)).remove(0);
    assert_eq!(new.trigger_px, d("95"));
    let cancel = cancels(&ack(&mut bracket, new.req_id)).remove(0);
    assert_eq!(cancel.1, old.cloid);
    assert!(bracket
        .on_exec_result(cancel.0, rate_limited(), Timing::default(), 120)
        .is_empty());
    assert!(
        bracket.claimed_cloids().contains(&old.cloid),
        "it still rests: still ours"
    );
    let again = cancels(&bracket.on_tick(1_700)).remove(0);
    assert_eq!(again.1, old.cloid, "the old stop is canceled again");
    bracket.on_exec_result(again.0, ExecResult::Canceled, Timing::default(), 1_710);
    assert_eq!(
        bracket.resting_cloids(),
        vec![new.cloid],
        "one stop left: the new one"
    );
    assert_eq!(bracket.snapshot().status, "armed");
}

/// Two stops rest after a lost answer, and the cancel of the first is rate-limited: it is sent again,
/// two do not stay.
#[test]
fn a_refused_cancel_after_a_lost_answer_is_retried() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let first = triggers(&bracket.on_task_fill(true, d("1"), d("100"), 0)).remove(0);
    bracket.on_exec_result(first.req_id, no_answer(), Timing::default(), 10);
    let second = triggers(&bracket.on_tick(1_600)).remove(0);
    let gone = cancels(&ack(&mut bracket, second.req_id)).remove(0);
    bracket.on_exec_result(gone.0, rate_limited(), Timing::default(), 1_700);
    assert!(bracket.sl_armed(), "the second one rests");
    let again = cancels(&bracket.on_tick(3_300)).remove(0);
    assert_eq!(again.1, first.cloid);
    bracket.on_exec_result(again.0, ExecResult::Canceled, Timing::default(), 3_400);
    assert_eq!(bracket.claimed_cloids(), vec![second.cloid]);
}

/// An outage: every placement times out. At most two unknown stops of a kind are out at a time, so
/// legs and requests per retry stay bounded, and once the network is back one stop protects the
/// position.
#[test]
fn outage_does_not_stack_stops() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let mut pending = bracket.on_task_fill(true, d("1"), d("100"), 0);
    let (mut t, mut clears) = (0u64, 0);
    for _ in 0..40 {
        while let Some(cmd) = pending.pop() {
            t += 1;
            pending.extend(bracket.on_exec_result(
                cmd.req_id(),
                ExecResult::transport("operation timed out"),
                Timing::default(),
                t,
            ));
        }
        t += RETRY_MS + 1;
        pending = bracket.on_tick(t);
        clears = pending
            .iter()
            .filter(|c| matches!(c, ExecCmd::CancelByCloid { .. }))
            .count();
    }
    assert!(
        bracket.legs.len() <= MAX_CLEARING + 1,
        "{} legs",
        bracket.legs.len()
    );
    assert!(clears <= MAX_CLEARING, "{clears} clears in one retry");
    // The network is back: the exchange never had them, and one stop is placed and rests.
    for cloid in bracket.unknown_orders() {
        pending.extend(bracket.on_order_final(cloid, false, t));
    }
    for _ in 0..3 {
        while let Some(cmd) = pending.pop() {
            t += 1;
            let answer = match &cmd {
                ExecCmd::PlaceTrigger { .. } => ExecResult::Resting {
                    oid: 900 + cmd.req_id(),
                },
                _ => ExecResult::rejected("Order was never placed, already canceled, or filled."),
            };
            pending.extend(bracket.on_exec_result(cmd.req_id(), answer, Timing::default(), t));
        }
        t += RETRY_MS + 1;
        pending = bracket.on_tick(t);
    }
    assert!(bracket.sl_armed());
    assert_eq!(
        (
            bracket.resting_cloids().len(),
            bracket.claimed_cloids().len()
        ),
        (1, 1)
    );
}

/// A cancel that overtook its own placement is answered "never placed" after the placement ack
/// (which already sent a second cancel): the leg stays claimed until that second cancel decides.
#[test]
fn late_missing_answer_keeps_a_resting_leg() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let sl = triggers(&bracket.on_task_fill(true, d("1"), d("100"), 0)).remove(0);
    let first_cancel = cancels(&bracket.on_account_flat(5)).remove(0);
    let second_cancel = cancels(&ack(&mut bracket, sl.req_id)).remove(0);
    let missing = ExecResult::rejected("Order was never placed, already canceled, or filled.");
    bracket.on_exec_result(first_cancel.0, missing, Timing::default(), 12);
    assert!(
        bracket.claimed_cloids().contains(&sl.cloid),
        "it rests until the second cancel lands"
    );
    bracket.on_exec_result(second_cancel.0, ExecResult::Canceled, Timing::default(), 20);
    assert!(!bracket.is_active());
}

/// A short's take-profit 100 % or more below the entry is a price of zero or less: refused by
/// `validate`, and never sent by the engine.
#[test]
fn short_take_profit_of_100_percent_is_refused() {
    assert!(cfg(Some(2.0), None, Some(150.0))
        .validate(false, 100.0)
        .is_err());
    assert!(cfg(Some(2.0), None, Some(100.0))
        .validate(false, 100.0)
        .is_err());
    assert!(cfg(Some(2.0), None, Some(99.0))
        .validate(false, 100.0)
        .is_ok());
    assert!(
        cfg(Some(2.0), None, Some(150.0))
            .validate(true, 100.0)
            .is_ok(),
        "a long's take-profit may be far above"
    );
    let mut short = Bracket::new(7, spec(), false, cfg(Some(2.0), None, Some(150.0)));
    let placed = triggers(&short.on_task_fill(false, d("1"), d("100"), 0));
    assert_eq!(placed.len(), 1, "only the stop");
    assert_eq!(placed[0].tpsl, Tpsl::Sl);
}

#[test]
fn missing_stop_at_resync_is_replaced() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let sl = triggers(&bracket.on_task_fill(true, d("1.5"), d("128.00"), 0)).remove(0);
    ack(&mut bracket, sl.req_id);
    assert_eq!(bracket.resting_cloids(), vec![sl.cloid]);
    let again = triggers(&bracket.on_order_gone(sl.cloid, 5_000)).remove(0);
    assert_eq!((again.sz, again.trigger_px), (d("1.5"), d("125.44")));
    assert_ne!(again.cloid, sl.cloid);
}

#[test]
fn leg_record_stays_short() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let mut now = 0;
    let mut placed = triggers(&bracket.on_task_fill(true, d("1"), d("100"), now)).remove(0);
    ack(&mut bracket, placed.req_id);
    for _ in 0..200 {
        now += 2_000;
        assert!(bracket.on_task_fill(true, d("1"), d("100"), now).is_empty());
        now += 1_000;
        placed = triggers(&bracket.on_tick(now)).remove(0);
        let old = cancels(&ack(&mut bracket, placed.req_id)).remove(0);
        bracket.on_exec_result(old.0, ExecResult::Canceled, Timing::default(), now + 10);
    }
    assert_eq!(bracket.snapshot().sl.unwrap().sz, "201");
    assert!(bracket.legs.len() <= MAX_LEGS, "{}", bracket.legs.len());
}

/// Stops whose price lands right at a power of ten ($9.999 / $10.000, $99.999 / $100.00,
/// $999.99 / $1000.0), long or short, trigger on the exchange's grid within one tick of the
/// requested distance, with the market order's bound on the closing side.
#[test]
fn power_of_ten_stops_stay_on_grid() {
    // (szDecimals, long?, entry, stop %, expected trigger)
    for (szd, is_long, entry, pct, expected) in [
        (3, true, "10.204", 2.0, "10"),     // 9.99992 -> 10.000
        (2, true, "10.204", 2.0, "9.9999"), // the finer grid below 10 with a 0.01 lot
        (3, true, "102.04", 2.0, "99.999"), // 99.9992
        (3, true, "1020.4", 2.0, "999.99"), // 999.992
        (3, false, "9.804", 2.0, "10"),     // 10.00008 -> 10.000
        (3, false, "98.04", 2.0, "100"),    // 100.0008 -> 100.00
    ] {
        let market = MarketSpec {
            sz_decimals: szd,
            ..spec()
        };
        let mut bracket = Bracket::new(7, market, is_long, cfg(Some(pct), None, None));
        let placed = triggers(&bracket.on_task_fill(is_long, d("2"), d(entry), 0));
        let sl = placed
            .first()
            .unwrap_or_else(|| panic!("no stop for {entry}"));
        assert_eq!(
            sl.trigger_px,
            d(expected),
            "entry {entry}, {pct}% (szd {szd})"
        );
        assert!(
            px::is_valid_px(sl.trigger_px, szd) && px::is_valid_px(sl.limit_px, szd),
            "{} / {}",
            sl.trigger_px,
            sl.limit_px
        );
        let raw = to_f64(d(entry))
            * if is_long {
                1.0 - pct / 100.0
            } else {
                1.0 + pct / 100.0
            };
        let tick = to_f64(px::tick_at(sl.trigger_px, szd));
        assert!(
            (to_f64(sl.trigger_px) - raw).abs() <= tick,
            "{} is more than a tick from {raw}",
            sl.trigger_px
        );
        assert!(
            if is_long {
                sl.limit_px < sl.trigger_px
            } else {
                sl.limit_px > sl.trigger_px
            },
            "the market order's bound is on the closing side"
        );
        assert_eq!(sl.is_buy, !is_long);
    }
}

/// What became of the newest stop placement is told apart from the stop that still rests, and
/// a refused move can be taken back: the old stop is the one that is managed again.
#[test]
fn refused_move_is_seen_and_taken_back() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let first = triggers(&bracket.on_task_fill(true, d("2"), d("128.00"), 0));
    assert!(bracket.stop_in_flight() && bracket.refused_stop(125.44).is_none());
    ack(&mut bracket, first[0].req_id);
    assert!(!bracket.stop_in_flight());
    // the stop is moved up to 127.00; the exchange refuses the new trigger
    let before = bracket.config();
    let moved = triggers(&bracket.set_config(cfg(None, Some(127.0), None), 1_000));
    assert_eq!(moved[0].trigger_px, d("127.00"));
    assert!(bracket.refused_stop(127.0).is_none(), "still in flight");
    let refused = ExecResult::rejected("Invalid TP/SL price. asset=110002");
    assert!(bracket
        .on_exec_result(moved[0].req_id, refused, Timing::default(), 1_050)
        .is_empty());
    assert!(bracket
        .refused_stop(127.0)
        .is_some_and(|why| why.contains("Invalid TP/SL price")));
    assert!(
        bracket.refused_stop(126.0).is_none(),
        "another price was not refused"
    );
    assert_eq!(
        bracket.armed_trigger(Tpsl::Sl),
        Some(d("125.44")),
        "the old stop rests"
    );
    // taken back: nothing is sent, and a resize works the old level again
    assert!(bracket.restore_config(before.clone(), 1_100).is_empty());
    assert!(bracket
        .on_task_fill(true, d("1"), d("128.00"), 2_000)
        .is_empty());
    let resized = triggers(&bracket.on_tick(3_100));
    assert_eq!(
        (resized[0].trigger_px, resized[0].sz),
        (d("125.44"), d("3"))
    );

    // a lost answer is no refusal: the stop may rest, and the exchange is asked about it
    let mut bracket = Bracket::new(8, spec(), true, cfg(Some(2.0), None, None));
    let first = triggers(&bracket.on_task_fill(true, d("2"), d("128.00"), 0));
    ack(&mut bracket, first[0].req_id);
    let moved = triggers(&bracket.set_config(cfg(None, Some(127.0), None), 1_000));
    let sent = bracket.on_exec_result(
        moved[0].req_id,
        ExecResult::transport("operation timed out"),
        Timing::default(),
        1_050,
    );
    assert!(sent.is_empty(), "{sent:?}");
    assert!(bracket.refused_stop(127.0).is_none() && bracket.stop_in_flight());
    assert_eq!(
        bracket.armed_trigger(Tpsl::Sl),
        Some(d("125.44")),
        "the old stop rests until the exchange has said that the new one does"
    );
    let gone = cancels(&bracket.on_order_open(moved[0].cloid, 1_200));
    assert_eq!(
        gone.iter().map(|c| c.1).collect::<Vec<_>>(),
        vec![first[0].cloid]
    );
}

/// The stop the move was to replace is gone when the move is refused: taking the move back
/// places the old level again at once, so the position is not left without a stop.
#[test]
fn move_back_replaces_missing_stop() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let first = triggers(&bracket.on_task_fill(true, d("2"), d("128.00"), 0));
    ack(&mut bracket, first[0].req_id);
    let before = bracket.config();
    let moved = triggers(&bracket.set_config(cfg(None, Some(127.0), None), 1_000));
    // the resting stop disappears from the exchange (canceled from another client) ...
    let again = triggers(&bracket.on_order_gone(first[0].cloid, 1_020));
    assert!(
        again.is_empty(),
        "one placement at a time: {} sent",
        again.len()
    );
    // ... and the replacement is refused
    let refused = ExecResult::rejected("Invalid TP/SL price. asset=110002");
    bracket.on_exec_result(moved[0].req_id, refused, Timing::default(), 1_050);
    assert_eq!(bracket.armed_trigger(Tpsl::Sl), None);
    let back = triggers(&bracket.restore_config(before, 1_060));
    assert_eq!(
        (back.len(), back[0].trigger_px, back[0].sz),
        (1, d("125.44"), d("2"))
    );
}

/// The stop-loss and take-profit an earlier session (tag 0x5a, its stop #3) left for a long of
/// `size`, as the exchange lists them.
fn earlier_legs(size: &str) -> [AdoptedLeg; 2] {
    [
        AdoptedLeg {
            tpsl: Tpsl::Sl,
            cloid: crate::make_cloid_tagged(3, LEG_SL, 4, 0x5a),
            trigger_px: d("125.44"),
            sz: d(size),
        },
        AdoptedLeg {
            tpsl: Tpsl::Tp,
            cloid: crate::make_cloid_tagged(3, LEG_TP, 5, 0x5a),
            trigger_px: d("131.84"),
            sz: d(size),
        },
    ]
}

/// Adopted legs are armed at their own levels under their old client ids: nothing is sent while
/// they fit the position, and one that closes a part of the position does not grow.
#[test]
fn adopted_legs_rest_untouched() {
    let legs = earlier_legs("5");
    let (bracket, sent) = Bracket::adopt(12, spec(), true, &legs, d("5"), 128.0, 0);
    assert!(sent.is_empty(), "{sent:?}");
    let snapshot = bracket.snapshot();
    assert_eq!(
        (
            snapshot.status,
            snapshot.adopted,
            snapshot.position_stop,
            snapshot.position.as_str()
        ),
        ("armed", true, true, "5")
    );
    assert_eq!(bracket.resting_cloids(), vec![legs[0].cloid, legs[1].cloid]);
    assert_eq!(
        bracket.trigger_of(legs[1].cloid),
        Some((Tpsl::Tp, d("131.84")))
    );
    assert!(
        bracket.owns(legs[0].cloid)
            && bracket.adopted()
            && bracket.is_active()
            && bracket.sl_armed()
    );
    assert_eq!(
        bracket.config(),
        BracketConfig {
            stop_px: Some(125.44),
            tp_px: Some(131.84),
            ..BracketConfig::default()
        }
    );
    let (mut bigger, sent) = Bracket::adopt(13, spec(), true, &legs, d("8"), 128.0, 0);
    assert!(sent.is_empty() && bigger.on_tick(5_000).is_empty());
    assert_eq!(bigger.snapshot().position, "5", "it keeps the size it had");
    bigger.on_position_by_fill(d("10"), d("128"), 6_000, 6_000);
    assert!(
        bigger.on_tick(9_000).is_empty(),
        "a stop on a part of the position stays on that part"
    );
}

/// A stop of an earlier session that closed all of the position goes on closing all of it: what is
/// added is covered from the fill on, whatever a read of the account from before it says.
#[test]
fn an_adopted_stop_of_the_whole_position_grows_with_it() {
    let legs = earlier_legs("5");
    let (mut bracket, sent) = Bracket::adopt(12, spec(), true, &legs[..1], d("5"), 128.0, 0);
    assert!(sent.is_empty(), "{sent:?}");
    assert!(bracket
        .on_position_by_fill(d("8"), d("130"), 2_000, 2_100)
        .is_empty());
    // the read that was under way when the fill came, and the fill once more
    bracket.on_account_position_at(d("5"), 128.0, Some(1_900), 2_200);
    bracket.on_position_by_fill(d("8"), d("130"), 2_000, 2_300);
    let grown = triggers(&bracket.on_tick(3_200));
    assert_eq!(
        grown
            .iter()
            .map(|t| (t.sz, t.trigger_px))
            .collect::<Vec<_>>(),
        vec![(d("8"), d("125.44"))]
    );
    assert_eq!(
        cancels(&ack(&mut bracket, grown[0].req_id))
            .iter()
            .map(|c| c.1)
            .collect::<Vec<_>>(),
        vec![legs[0].cloid]
    );
}

/// (the random walk, seed 0x787277404c164ed5) Size is added by hand and the stop fires in the same
/// moment; its fill comes first. It closes all the stop knew of, and says that a part is left: that part
/// gets a stop at the same level. What is opened later is not this stop's.
#[test]
fn what_the_stop_left_of_an_add_it_had_not_heard_of_is_covered() {
    let (mut bracket, sent) = Bracket::for_position(
        7,
        spec(),
        true,
        cfg(Some(2.0), None, None),
        d("5"),
        128.0,
        0,
    );
    let first = triggers(&sent).remove(0);
    ack(&mut bracket, first.req_id);
    let mut fired = trigger_fill(first.cloid, "5", "125.40", false);
    fired.time_ms = 2_000;
    let rest = triggers(&bracket.on_trigger_fill_leaving(&fired, Some(d("3")), 2_100));
    assert_eq!(
        rest.iter()
            .map(|t| (t.sz, t.trigger_px))
            .collect::<Vec<_>>(),
        vec![(d("3"), first.trigger_px)]
    );
    assert!(bracket
        .on_position_by_fill(d("3"), d("125.40"), 2_000, 2_100)
        .is_empty());
    ack(&mut bracket, rest[0].req_id);
    let mut fired = trigger_fill(rest[0].cloid, "3", "125.40", false);
    fired.time_ms = 3_000;
    fired.tid += 1;
    bracket.on_trigger_fill_leaving(&fired, Some(d("0")), 3_100);
    assert!(bracket
        .on_position_by_fill(d("4"), d("126"), 9_000, 9_100)
        .is_empty());
}

/// Fills that keep coming do not put the resize off: it goes out a second after the first of them.
#[test]
fn a_stream_of_fills_does_not_put_the_resize_off() {
    let (mut bracket, sent) = Bracket::for_position(
        7,
        spec(),
        true,
        cfg(Some(2.0), None, None),
        d("1"),
        100.0,
        0,
    );
    let first = triggers(&sent).remove(0);
    ack(&mut bracket, first.req_id);
    let mut sent = Vec::new();
    for i in 0..8u64 {
        let at = 1_000 + i * 200;
        let size = d("2") + Decimal::from(i);
        sent.extend(bracket.on_position_by_fill(size, d("100"), at, at));
        sent.extend(bracket.on_tick(at));
    }
    assert_eq!(triggers(&sent).len(), 1, "{sent:?}");
}

/// Moving an adopted stop places the new trigger first, under a client id of this stop, and
/// cancels the old order by its old client id once the new one rests.
#[test]
fn adopted_stop_moves_new_leg_first() {
    let legs = earlier_legs("5");
    let (mut bracket, _) = Bracket::adopt(12, spec(), true, &legs[..1], d("5"), 128.0, 0);
    let moved = triggers(&bracket.set_config(cfg(None, Some(126.5), None), 1_000));
    assert_eq!(moved.len(), 1);
    assert_eq!(
        (moved[0].trigger_px, moved[0].sz, moved[0].is_buy),
        (d("126.5"), d("5"), false)
    );
    // (the high half of the number says whose place the order takes)
    let id = parse_cloid(&moved[0].cloid).map(|(engine, leg, number)| (engine, leg, number as u32));
    assert_eq!(id, Some((12, LEG_SL, 1)), "a client id of this stop");
    assert_eq!(
        bracket.armed_trigger(Tpsl::Sl),
        Some(d("125.44")),
        "the old order protects until the new one rests"
    );
    let cancel = cancels(&ack(&mut bracket, moved[0].req_id));
    assert_eq!(
        cancel.iter().map(|c| c.1).collect::<Vec<_>>(),
        vec![legs[0].cloid]
    );
    bracket.on_exec_result(cancel[0].0, ExecResult::Canceled, Timing::default(), 1_100);
    assert_eq!(bracket.resting_cloids(), vec![moved[0].cloid]);
}

/// (the random walk, seed 111) The session before drew the same tag and its stop had the same number, so the first order
/// of the stop that takes over had the client id of the leg it replaces. The answer went to the old leg: the new one
/// was "placing" for ever, and the old stop-loss stayed on the exchange beside it, at the level the person had left.
#[test]
fn an_adopted_stop_never_gives_its_order_the_client_id_of_the_leg_it_takes_over() {
    for seq in [1, 2, 7] {
        let old = AdoptedLeg {
            tpsl: Tpsl::Sl,
            cloid: make_cloid(12, LEG_SL, seq),
            trigger_px: d("125.44"),
            sz: d("5"),
        };
        let (mut bracket, _) = Bracket::adopt(12, spec(), true, &[old], d("5"), 128.0, 0);
        let moved = triggers(&bracket.set_config(cfg(None, Some(126.5), None), 1_000));
        assert_eq!(moved.len(), 1);
        println!(
            "PPV_REACHED old leg {:?}, its replacement {:?}",
            old.cloid, moved[0].cloid
        );
        assert_ne!(moved[0].cloid, old.cloid, "seq {seq}");
        let cancel = cancels(&ack(&mut bracket, moved[0].req_id));
        assert_eq!(
            cancel.iter().map(|c| c.1).collect::<Vec<_>>(),
            vec![old.cloid],
            "the old stop goes once the new one rests"
        );
        bracket.on_exec_result(cancel[0].0, ExecResult::Canceled, Timing::default(), 1_100);
        assert_eq!(bracket.resting_cloids(), vec![moved[0].cloid]);
    }
}

/// An adopted stop of the whole position shrinks with it (the smaller legs placed first), grows back
/// with it, and cancels itself when the position is gone.
#[test]
fn adopted_stop_follows_a_shrinking_position() {
    let legs = earlier_legs("5");
    let (mut bracket, _) = Bracket::adopt(12, spec(), true, &legs, d("5"), 128.0, 0);
    assert!(
        bracket.on_account_position(d("3"), 128.0, 100).is_empty(),
        "after a second of quiet"
    );
    let resized = triggers(&bracket.on_tick(1_100));
    let placed: Vec<(Tpsl, Decimal, Decimal)> = resized
        .iter()
        .map(|t| (t.tpsl, t.sz, t.trigger_px))
        .collect();
    assert_eq!(
        placed,
        vec![
            (Tpsl::Sl, d("3"), d("125.44")),
            (Tpsl::Tp, d("3"), d("131.84"))
        ]
    );
    assert_eq!(
        bracket.armed_trigger(Tpsl::Sl),
        Some(d("125.44")),
        "the old legs stay until the new ones rest"
    );
    let old: Vec<Cloid> = resized
        .iter()
        .flat_map(|t| cancels(&ack(&mut bracket, t.req_id)))
        .map(|c| c.1)
        .collect();
    assert_eq!(old, vec![legs[0].cloid, legs[1].cloid]);
    // bought back to 9: the stop closes all of it again
    assert!(bracket.on_account_position(d("9"), 128.0, 2_000).is_empty());
    let regrown = triggers(&bracket.on_tick(3_100));
    assert!(
        regrown.len() == 2 && regrown.iter().all(|t| t.sz == d("9")),
        "{:?}",
        regrown.iter().map(|t| t.sz).collect::<Vec<_>>()
    );
    for t in &regrown {
        ack(&mut bracket, t.req_id);
    }
    // closed: every leg is canceled
    let resting = bracket.resting_cloids();
    let gone: Vec<Cloid> = cancels(&bracket.on_account_position(Decimal::ZERO, 0.0, 4_000))
        .into_iter()
        .map(|c| c.1)
        .collect();
    assert_eq!(gone, resting);
}

/// Closed in part while no session ran: the adopted stop is resized at once, the smaller legs first.
/// The old stop-loss fires: the take-profit is canceled.
#[test]
fn adopted_stop_resized_and_cleared() {
    let legs = earlier_legs("5");
    let (bracket, sent) = Bracket::adopt(12, spec(), true, &legs, d("2"), 128.0, 0);
    let placed = triggers(&sent);
    assert!(
        placed.len() == 2 && placed.iter().all(|t| t.sz == d("2")),
        "{:?}",
        placed.iter().map(|t| t.sz).collect::<Vec<_>>()
    );
    assert_eq!(
        bracket.resting_cloids(),
        vec![legs[0].cloid, legs[1].cloid],
        "nothing is canceled before the new legs rest"
    );

    let (mut bracket, _) = Bracket::adopt(14, spec(), true, &legs, d("5"), 128.0, 0);
    let fired = bracket.on_trigger_fill(&trigger_fill(legs[0].cloid, "5", "125.40", false), 100);
    assert_eq!(
        cancels(&fired).iter().map(|c| c.1).collect::<Vec<_>>(),
        vec![legs[1].cloid]
    );
    assert!(bracket.position().is_zero());
}

/// A take-profit adopted without a stop is armed on its own, is checked on its own, and removing
/// it cancels it by its old client id.
#[test]
fn adopted_take_profit_alone() {
    let old = crate::make_cloid_tagged(3, LEG_TP, 2, 0x5a);
    let leg = AdoptedLeg {
        tpsl: Tpsl::Tp,
        cloid: old,
        trigger_px: d("120"),
        sz: d("2"),
    };
    let (mut bracket, sent) = Bracket::adopt(12, spec(), false, &[leg], d("-2"), 128.0, 0);
    assert!(sent.is_empty(), "{sent:?}");
    assert_eq!(bracket.snapshot().status, "armed");
    let tp_only = bracket.config();
    assert!(
        tp_only.validate(false, 128.0).is_err(),
        "a task's stop still needs a stop"
    );
    assert!(tp_only.validate_take_profit(false, 128.0).is_ok());
    assert!(
        BracketConfig {
            tp_px: Some(130.0),
            ..tp_only
        }
        .validate_take_profit(false, 128.0)
        .is_err(),
        "a short's take-profit above the price"
    );
    assert_eq!(
        cancels(&bracket.disarm(10))
            .iter()
            .map(|c| c.1)
            .collect::<Vec<_>>(),
        vec![old]
    );
}

/// The position closed under the stop and Hyperliquid took both legs off the book itself
/// (`reduceOnlyCanceled` on the order stream). When the account then shows the position gone,
/// nothing is canceled again: on mainnet both cancels came back "never placed, already canceled,
/// or filled", two failed rows in the execution log right after FLATTEN ALL.
#[test]
fn legs_the_exchange_removed_are_not_canceled_again() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(1.0), None, Some(1.0)));
    let placed = triggers(&bracket.on_task_fill(true, d("2"), d("100"), 0));
    assert_eq!(placed.len(), 2);
    for leg in &placed {
        ack(&mut bracket, leg.req_id);
    }
    assert_eq!(bracket.snapshot().status, "armed");
    for leg in &placed {
        bracket.on_leg_removed(leg.cloid, 40);
    }
    assert!(bracket.resting_cloids().is_empty() && !bracket.sl_armed());
    assert_eq!(
        bracket.snapshot().status,
        "flat",
        "closed under the stop, not a stop that failed"
    );
    assert!(
        bracket.on_tick(1_000).is_empty(),
        "nothing is placed before the account has spoken"
    );
    assert!(
        bracket.on_account_flat(1_200).is_empty(),
        "the legs are off the book already"
    );
    assert!(!bracket.is_active() && bracket.position().is_zero());
    assert!(bracket.on_tick(5_040).is_empty() && bracket.on_tick(9_000).is_empty());
    assert_eq!(bracket.snapshot().status, "flat");
    // a removal told twice, or of a leg that is not this stop's, changes nothing
    bracket.on_leg_removed(placed[0].cloid, 9_100);
    bracket.on_leg_removed(crate::make_cloid(99, LEG_SL, 1), 9_100);
    assert!(bracket.on_tick(20_000).is_empty());
}

/// The account was not read since the exchange took the legs off (a full minute): nothing goes back up for the position
/// from before the close, as long as the host says so; then the stop goes by the position it knows.
#[test]
fn a_removed_stop_waits_for_the_account_to_be_read() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(1.0), None, Some(1.0)));
    let placed = triggers(&bracket.on_task_fill(true, d("2"), d("100"), 0));
    for leg in &placed {
        ack(&mut bracket, leg.req_id);
    }
    bracket.await_account(60_000);
    assert_eq!(
        bracket.snapshot().status,
        "armed",
        "only a removed leg waits"
    );
    for leg in &placed {
        bracket.on_leg_removed(leg.cloid, 40);
    }
    for now in (1_000..30_000).step_by(500) {
        bracket.await_account(now + 1_000);
        assert!(bracket.on_tick(now).is_empty(), "at {now}");
    }
    assert!(bracket.on_tick(30_499).is_empty());
    assert_eq!(triggers(&bracket.on_tick(30_500)).len(), 2);
}

/// ...and a position the account still shows after that is not left without its stop: the leg the
/// exchange removed is placed again, at the same trigger and for the whole position.
#[test]
fn open_position_gets_removed_stop_back() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(1.0), None, None));
    let placed = triggers(&bracket.on_task_fill(true, d("2"), d("100"), 0));
    ack(&mut bracket, placed[0].req_id);
    bracket.on_leg_removed(placed[0].cloid, 40);
    assert!(
        bracket.on_account_position(d("2"), 100.0, 900).is_empty(),
        "the look after the removal decides"
    );
    assert!(bracket.on_tick(5_039).is_empty());
    let again = triggers(&bracket.on_tick(5_040));
    assert_eq!(again.len(), 1);
    assert!(
        again[0].tpsl == Tpsl::Sl
            && again[0].sz == d("2")
            && again[0].trigger_px == placed[0].trigger_px
    );
    assert_ne!(again[0].cloid, placed[0].cloid);
    assert_eq!(bracket.snapshot().status, "arming");
    ack(&mut bracket, again[0].req_id);
    assert!(bracket.sl_armed());
}

/// A stop that fired into a gap beyond its limit ends on the order stream with nothing filled.
/// The host is told which leg it was, once, and the stop goes back up ten seconds later: placed
/// at once, a stop the market has already passed would fire and end again at network speed.
#[test]
fn ended_stop_is_placed_again_later() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let sl = triggers(&bracket.on_task_fill(true, d("1"), d("100"), 0)).remove(0);
    ack(&mut bracket, sl.req_id);
    assert_eq!(bracket.on_leg_ended(sl.cloid, 5_000), Some(Tpsl::Sl));
    assert!(
        !bracket.sl_armed() && bracket.is_active(),
        "the position is still the stop's to protect"
    );
    assert_eq!(bracket.on_leg_ended(sl.cloid, 5_001), None, "told once");
    assert!(bracket.on_tick(5_000 + ENDED_RETRY_MS - 1).is_empty());
    let again = triggers(&bracket.on_tick(5_000 + ENDED_RETRY_MS)).remove(0);
    assert_eq!(
        (again.sz, again.trigger_px, again.tpsl),
        (sl.sz, sl.trigger_px, Tpsl::Sl)
    );
    assert_ne!(again.cloid, sl.cloid);
    // one that ends before its placement is answered is cleared when the answer comes
    assert_eq!(bracket.on_leg_ended(again.cloid, 15_100), Some(Tpsl::Sl));
    let clear = cancels(&ack(&mut bracket, again.req_id));
    assert_eq!(clear.len(), 1);
    assert_eq!(clear[0].1, again.cloid);
}

/// A leg the stop cancels itself (removed by the user, replaced by a resize) ends on the order
/// stream too: that is no news, and nothing is placed in its stead.
#[test]
fn own_cancel_is_not_an_ended_stop() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let sl = triggers(&bracket.on_task_fill(true, d("1"), d("100"), 0)).remove(0);
    ack(&mut bracket, sl.req_id);
    let cancel = cancels(&bracket.disarm(10)).remove(0);
    assert_eq!(bracket.on_leg_ended(sl.cloid, 15), None);
    bracket.on_exec_result(cancel.0, ExecResult::Canceled, Timing::default(), 20);
    assert!(bracket.on_tick(60_000).is_empty());
    assert_eq!(bracket.snapshot().status, "disarmed");
}

/// The live take-profits of a bracket as (size, trigger): what is believed to rest on the exchange.
fn resting_take_profits(bracket: &Bracket) -> Vec<(Decimal, Decimal)> {
    let mut out: Vec<(Decimal, Decimal)> = bracket
        .resting_cloids()
        .into_iter()
        .filter_map(|cloid| {
            bracket
                .trigger_of(cloid)
                .map(|(tpsl, px)| (cloid, tpsl, px))
        })
        .filter(|(_, tpsl, _)| *tpsl == Tpsl::Tp)
        .map(|(cloid, _, px)| {
            let sz = bracket
                .legs
                .iter()
                .find(|l| l.cloid == cloid)
                .map(|l| l.sz)
                .unwrap();
            (sz, px)
        })
        .collect();
    out.sort();
    out
}

/// The position shrank by hand and the exchange refused the take-profit that was to replace the
/// old one at the new size. The old one keeps resting - a reduce-only trigger closes at most what
/// is left, so the single take-profit still closes the whole position - and it is the only one:
/// never two. The refusal is in the log; the next change of the position sends the resize again
/// and the old one goes only once the new one is acknowledged.
#[test]
fn a_refused_take_profit_resize_leaves_the_old_one_alone_until_the_next_change() {
    let (mut bracket, first) = Bracket::for_position(
        7,
        spec(),
        true,
        cfg(Some(2.0), None, Some(3.0)),
        d("2"),
        100.0,
        0,
    );
    let placed = triggers(&first);
    assert_eq!(placed.len(), 2);
    for leg in &placed {
        ack(&mut bracket, leg.req_id);
    }
    assert_eq!(resting_take_profits(&bracket), vec![(d("2"), d("103"))]);

    // 0.5 closed by hand: after the burst settles both legs are replaced new first
    assert!(bracket.on_account_position(d("1.5"), 100.0, 100).is_empty());
    let resized = triggers(&bracket.on_tick(1_200));
    let (new_sl, new_tp) = match resized.as_slice() {
        [sl, tp] => (sl, tp),
        other => panic!(
            "a stop and a take-profit are resized, got {} commands",
            other.len()
        ),
    };
    assert_eq!((new_sl.tpsl, new_sl.sz), (Tpsl::Sl, d("1.5")));
    assert_eq!((new_tp.tpsl, new_tp.sz), (Tpsl::Tp, d("1.5")));
    // the stop's replacement is accepted, the take-profit's is refused
    let cancel = cancels(&ack(&mut bracket, new_sl.req_id));
    assert_eq!(cancel.len(), 1);
    bracket.on_exec_result(cancel[0].0, ExecResult::Canceled, Timing::default(), 1_250);
    let out = bracket.on_exec_result(
        new_tp.req_id,
        ExecResult::rejected("Invalid TP/SL price."),
        Timing::default(),
        1_260,
    );
    assert!(
        out.is_empty(),
        "the old take-profit is not canceled: {out:?}"
    );
    assert_eq!(
        resting_take_profits(&bracket),
        vec![(d("2"), d("103"))],
        "exactly one take-profit rests, the old one (larger than the position, harmless)"
    );
    let snapshot = bracket.snapshot();
    assert_eq!(snapshot.status, "armed");
    assert_eq!(snapshot.sl.unwrap().sz, "1.5");
    assert!(
        snapshot
            .events
            .iter()
            .any(|e| e.kind == "error" && e.text.contains("rejected: Invalid TP/SL price.")),
        "the refusal is raised: {:?}",
        snapshot.events
    );
    // nothing is sent on its own meanwhile, however long it takes
    for at in (2_000..30_000).step_by(1_000) {
        assert!(bracket.on_tick(at).is_empty());
        assert!(bracket.on_account_position(d("1.5"), 100.0, at).is_empty());
    }

    // the next change of the position replaces it
    assert!(bracket
        .on_account_position(d("1.2"), 100.0, 31_000)
        .is_empty());
    let again = triggers(&bracket.on_tick(32_100));
    let (sl, tp) = match again.as_slice() {
        [sl, tp] => (sl, tp),
        other => panic!(
            "a stop and a take-profit are resized, got {} commands",
            other.len()
        ),
    };
    assert_eq!(
        (sl.tpsl, sl.sz, tp.tpsl, tp.sz),
        (Tpsl::Sl, d("1.2"), Tpsl::Tp, d("1.2"))
    );
    let cancel_sl = cancels(&ack(&mut bracket, sl.req_id));
    bracket.on_exec_result(
        cancel_sl[0].0,
        ExecResult::Canceled,
        Timing::default(),
        32_150,
    );
    let cancel_tp = cancels(&ack(&mut bracket, tp.req_id));
    assert_eq!(cancel_tp.len(), 1, "the old take-profit goes now");
    bracket.on_exec_result(
        cancel_tp[0].0,
        ExecResult::Canceled,
        Timing::default(),
        32_160,
    );
    assert_eq!(resting_take_profits(&bracket), vec![(d("1.2"), d("103"))]);
}

/// The take-profit that replaces the old one is acknowledged, but the answer to the cancel of the
/// old one is lost (the socket dropped): the cancel is sent again by client id until it is
/// answered, so the two take-profits rest side by side only for a moment.
#[test]
fn a_lost_cancel_of_the_replaced_take_profit_is_sent_again() {
    let (mut bracket, first) = Bracket::for_position(
        7,
        spec(),
        true,
        cfg(Some(2.0), None, Some(3.0)),
        d("2"),
        100.0,
        0,
    );
    for leg in &triggers(&first) {
        ack(&mut bracket, leg.req_id);
    }
    assert!(bracket.on_account_position(d("1.5"), 100.0, 100).is_empty());
    let resized = triggers(&bracket.on_tick(1_200));
    let old_tp = bracket
        .resting_cloids()
        .into_iter()
        .find(|c| {
            bracket
                .trigger_of(*c)
                .is_some_and(|(tpsl, _)| tpsl == Tpsl::Tp)
        })
        .unwrap();
    let new_tp = resized.iter().find(|t| t.tpsl == Tpsl::Tp).unwrap();
    let cancel = cancels(&ack(&mut bracket, new_tp.req_id)).remove(0);
    assert_eq!(cancel.1, old_tp);
    // the answer never comes: the connection dropped
    assert!(bracket
        .on_exec_result(
            cancel.0,
            ExecResult::transport("connection lost"),
            Timing::default(),
            1_300
        )
        .is_empty());
    assert!(
        bracket.claimed_cloids().contains(&old_tp),
        "it may still rest: still ours"
    );
    let again = cancels(&bracket.on_tick(2_900))
        .into_iter()
        .find(|(_, cloid)| *cloid == old_tp)
        .expect("the old take-profit is canceled again");
    // it had in fact been canceled the first time
    bracket.on_exec_result(
        again.0,
        ExecResult::rejected("Order was never placed, already canceled, or filled."),
        Timing::default(),
        2_950,
    );
    assert!(bracket.on_tick(10_000).is_empty());
    assert_eq!(resting_take_profits(&bracket), vec![(d("1.5"), d("103"))]);
}

fn never_placed() -> ExecResult {
    ExecResult::rejected("Order was never placed, already canceled, or filled.")
}

/// Fuzzer seed 0x2fb926614bbf9db8 (`fuzz_bracket_faults`, FUZZ_SCALE=1000): the position closes
/// while a stop's placement is in flight, so it is canceled by client id. The cancel reaches the
/// exchange first ("never placed"), the order lands after it, and its answer is lost. The
/// placement's answer comes first and the cancel's after it: believed, "never placed" ends a leg
/// that rests, and nothing ever cancels it - a reduce-only stop the desk no longer owns, which
/// would close a later position at a price its owner never chose. The cancel goes out again.
#[test]
fn a_cancel_that_overtook_a_placement_whose_answer_was_lost_is_sent_again() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let sl = triggers(&bracket.on_task_fill(true, d("1"), d("100"), 0)).remove(0);
    let cancel = cancels(&bracket.on_account_flat(5)).remove(0);
    assert_eq!(cancel.1, sl.cloid);
    bracket.on_exec_result(
        sl.req_id,
        ExecResult::transport("connection reset"),
        Timing::default(),
        10,
    );
    assert!(bracket
        .on_exec_result(cancel.0, never_placed(), Timing::default(), 20)
        .is_empty());
    assert!(
        bracket.claimed_cloids().contains(&sl.cloid),
        "it may rest: still ours"
    );
    let again = cancels(&bracket.on_tick(1_600)).remove(0);
    assert_eq!(
        again.1, sl.cloid,
        "canceled again, after the placement's answer"
    );
    bracket.on_exec_result(again.0, ExecResult::Canceled, Timing::default(), 1_650);
    assert!(!bracket.is_active());
    // had it never landed, the second cancel's "never placed" ends it for good
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, None));
    let sl = triggers(&bracket.on_task_fill(true, d("1"), d("100"), 0)).remove(0);
    let cancel = cancels(&bracket.on_account_flat(5)).remove(0);
    bracket.on_exec_result(
        sl.req_id,
        ExecResult::transport("connection reset"),
        Timing::default(),
        10,
    );
    bracket.on_exec_result(cancel.0, never_placed(), Timing::default(), 20);
    let again = cancels(&bracket.on_tick(1_600)).remove(0);
    bracket.on_exec_result(again.0, never_placed(), Timing::default(), 1_650);
    assert!(!bracket.is_active() && bracket.claimed_cloids().is_empty());
}

/// Fuzzer seed 0x1c23f74e2fb15321 (`fuzz_bracket_faults`, FUZZ_SCALE=1000): a take-profit is
/// dropped by the user while its placement is in flight. The first cancel overtakes the
/// placement ("never placed"), the placement lands and is acknowledged, and the second cancel,
/// sent for that, gets no answer. The first cancel's answer comes last: it was true when it was
/// given, and says nothing about the order that landed after it. It must not end the leg; the
/// second cancel is sent again.
#[test]
fn a_late_never_placed_answer_does_not_end_a_leg_whose_second_cancel_is_unanswered() {
    let mut bracket = Bracket::new(7, spec(), true, cfg(Some(2.0), None, Some(3.0)));
    let placed = triggers(&bracket.on_task_fill(true, d("1"), d("100"), 0));
    let (sl, tp) = (&placed[0], &placed[1]);
    ack(&mut bracket, sl.req_id);
    let first = cancels(&bracket.set_config(cfg(Some(2.0), None, None), 100)).remove(0);
    assert_eq!(first.1, tp.cloid);
    // the placement landed after that cancel and is acknowledged: canceled again
    let second = cancels(&ack(&mut bracket, tp.req_id)).remove(0);
    assert_eq!(second.1, tp.cloid);
    // the second gets no answer; the first one's comes now
    bracket.on_exec_result(
        second.0,
        ExecResult::transport("timeout waiting for the exchange"),
        Timing::default(),
        300,
    );
    assert!(bracket
        .on_exec_result(first.0, never_placed(), Timing::default(), 400)
        .is_empty());
    assert!(
        bracket.claimed_cloids().contains(&tp.cloid),
        "it rests: still ours"
    );
    let again = cancels(&bracket.on_tick(2_000))
        .into_iter()
        .find(|(_, cloid)| *cloid == tp.cloid)
        .expect("the take-profit is canceled again");
    bracket.on_exec_result(again.0, ExecResult::Canceled, Timing::default(), 2_050);
    assert!(!bracket.claimed_cloids().contains(&tp.cloid));
    assert_eq!(bracket.resting_cloids(), vec![sl.cloid]);
}
