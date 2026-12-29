// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A second reading of the exchange stop: orders whose fate is told late or wrong.

use super::*;
use std::str::FromStr;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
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
    let cfg = BracketConfig {
        stop_pct: Some(2.0),
        ..BracketConfig::default()
    };
    Bracket::new(7, spec, true, cfg)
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

/// The exchange said that it has no such order, another stop was placed, and then the first one rests after all (it was
/// on its way). The order stream says so at once: one of the two goes.
#[test]
fn a_stop_that_lands_after_the_exchange_denied_it_is_taken_off() {
    let mut bracket = bracket();
    let (first_req, first) = placed(&bracket.on_task_fill(true, d("1"), d("100"), 0));
    bracket.on_exec_result(
        first_req,
        ExecResult::transport("timeout"),
        Timing::default(),
        10,
    );
    let (second_req, second) = placed(&bracket.on_order_final(first, false, 1_000));
    bracket.on_exec_result(
        second_req,
        ExecResult::Resting { oid: 2 },
        Timing::default(),
        1_100,
    );
    let mut gone = canceled(&bracket.on_order_open(first, 3_000));
    for at in [4_000, 6_000, 12_000] {
        gone.extend(canceled(&bracket.on_tick(at)));
    }
    assert_eq!(
        gone.len(),
        1,
        "{first:?} and {second:?} rest, taken off: {gone:?}"
    );
}

/// The stop at another price: the client id of the order that takes the place of the one that rests.
fn moved(bracket: &mut Bracket, stop_px: f64, now_ms: u64) -> Cloid {
    let cfg = BracketConfig {
        stop_px: Some(stop_px),
        ..BracketConfig::default()
    };
    let (req, cloid) = placed(&bracket.set_config(cfg, now_ms));
    bracket.on_exec_result(
        req,
        ExecResult::Resting { oid: now_ms },
        Timing::default(),
        now_ms,
    );
    cloid
}

/// A stop moved in one session, taken over by the next one and moved there again: whichever of its orders still rest,
/// the newest is known, by the count inside one session and by the exchange's time across two.
#[test]
fn the_orders_of_one_stop_are_known_over_restarts() {
    let mut session = bracket();
    let (req, first) = placed(&session.on_task_fill(true, d("1"), d("100"), 0));
    session.on_exec_result(req, ExecResult::Resting { oid: 1 }, Timing::default(), 10);
    let second = moved(&mut session, 97.0, 20);
    let legs = [AdoptedLeg {
        tpsl: Tpsl::Sl,
        cloid: second,
        trigger_px: d("97"),
        sz: d("1"),
    }];
    let spec = session.spec.clone();
    let (mut next, _) = Bracket::adopt(12, spec, true, &legs, d("1"), 100.0, 30);
    let third = moved(&mut next, 96.0, 40);
    let of = |stops: &[(Cloid, u64)]| {
        let mut moves = unfinished_moves(stops);
        assert!(moves.len() <= 1, "{moves:?}");
        moves.pop()
    };
    assert_eq!(
        of(&[(first, 10), (second, 20)]),
        Some((second, vec![first]))
    );
    assert_eq!(
        of(&[(third, 40), (second, 20)]),
        Some((third, vec![second]))
    );
    assert_eq!(of(&[(first, 10), (third, 40)]), Some((third, vec![first])));
    let (newest, mut replaced) = of(&[(second, 20), (third, 40), (first, 10)]).unwrap();
    replaced.sort_by_key(|cloid| *cloid != first);
    assert_eq!((newest, replaced), (third, vec![first, second]));
    // the order placed first landed last: the count of its session is right, the time is not
    assert_eq!(
        of(&[(first, 25), (second, 20)]),
        Some((second, vec![first]))
    );
    // across two sessions the time is all there is: with the same one nothing says which is newer
    assert_eq!(of(&[(second, 40), (third, 40)]), None);
}

/// Stops that are not one another's are never named, however close their times: of two tasks, of two sessions, and
/// those of versions before 1.3.1 with nothing but the engine and the count in the client id.
#[test]
fn stops_that_are_not_one_stop_are_left_alone() {
    let order = |engine: u32, number: u64| make_cloid(engine, LEG_SL, number);
    let two = [(order(7, 1), 10), (order(8, 1), 11)];
    assert_eq!(unfinished_moves(&two), []);
    let moved_later = [(order(7, 5), 10), (order(8, 2), 20)];
    assert_eq!(unfinished_moves(&moved_later), []);
    // the orders of one stop of one session of an older version: by the count, as before
    let old = [(order(7, 1), 10), (order(7, 2), 10), (order(8, 9), 10)];
    assert_eq!(unfinished_moves(&old), [(order(7, 2), vec![order(7, 1)])]);
}

/// A stop is moved, the exchange denies the new order, and it lands while the next one is on its way, which then never
/// arrives. The one that landed is the stop asked for: the one before the move goes, not only when the next one rests.
#[test]
fn a_late_stop_takes_the_place_of_the_one_before_the_move() {
    let mut bracket = bracket();
    let (req, before) = placed(&bracket.on_task_fill(true, d("1"), d("100"), 0));
    bracket.on_exec_result(req, ExecResult::Resting { oid: 1 }, Timing::default(), 10);
    let cfg = BracketConfig {
        stop_px: Some(97.0),
        ..BracketConfig::default()
    };
    let (req, late) = placed(&bracket.set_config(cfg, 1_000));
    bracket.on_exec_result(
        req,
        ExecResult::transport("timeout"),
        Timing::default(),
        1_100,
    );
    let (req, next) = placed(&bracket.on_order_final(late, false, 2_000));
    let mut gone = canceled(&bracket.on_order_open(late, 3_000));
    bracket.on_exec_result(
        req,
        ExecResult::transport("timeout"),
        Timing::default(),
        3_100,
    );
    gone.extend(canceled(&bracket.on_order_final(next, false, 4_000)));
    for at in [5_000, 8_000, 20_000] {
        gone.extend(canceled(&bracket.on_tick(at)));
    }
    assert_eq!(gone, [before], "{late:?} rests as well");
}

/// A stop moved to 99: the cancel of the one before gets no answer, and the new one fires on 0.6 of 1. The client id of
/// the one before, and the request of the stop placed next.
fn moved_and_fired(bracket: &mut Bracket) -> (Cloid, u64) {
    let rests = |oid| ExecResult::Resting { oid };
    let (req, before) = placed(&bracket.on_task_fill(true, d("1"), d("100"), 0));
    bracket.on_exec_result(req, rests(1), Timing::default(), 10);
    let cfg = BracketConfig {
        stop_px: Some(99.0),
        ..BracketConfig::default()
    };
    let (req, moved) = placed(&bracket.set_config(cfg, 1_000));
    let cancel = match &bracket.on_exec_result(req, rests(2), Timing::default(), 1_100)[..] {
        [ExecCmd::CancelByCloid { req_id, cloid, .. }] if *cloid == before => *req_id,
        other => panic!("one cancel, not {other:?}"),
    };
    let fill = Fill {
        coin: "xyz:NVDA".into(),
        oid: 2,
        cloid: Some(moved),
        tid: 1,
        px: d("99"),
        sz: d("0.6"),
        is_buy: false,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: 1_200,
    };
    let mut sent = bracket.on_trigger_fill(&fill, 1_200);
    bracket.on_leg_ended(moved, 1_250);
    let lost = ExecResult::transport("timeout");
    sent.extend(bracket.on_exec_result(cancel, lost, Timing::default(), 1_300));
    for at in [3_000, 4_600, 6_200] {
        sent.extend(bracket.on_tick(at));
    }
    assert_eq!(canceled(&sent), [], "nothing else is known to rest");
    (before, placed(&sent).0)
}

/// The replaced stop may be the only one the rest of the position has: its cancel is sent again once another one rests.
#[test]
fn a_lost_cancel_is_not_sent_again_while_no_other_stop_rests() {
    let mut bracket = bracket();
    let (before, next) = moved_and_fired(&mut bracket);
    let refused = ExecResult::rejected("Invalid TP/SL price.");
    let mut gone = canceled(&bracket.on_exec_result(next, refused, Timing::default(), 6_300));
    for at in [8_000, 12_000, 20_000] {
        gone.extend(canceled(&bracket.on_tick(at)));
    }
    assert_eq!(gone, [], "the next one was refused");
    let cfg = BracketConfig {
        stop_px: Some(98.5),
        ..BracketConfig::default()
    };
    let (req, _) = placed(&bracket.set_config(cfg, 21_000));
    let rests = ExecResult::Resting { oid: 4 };
    gone.extend(canceled(&bracket.on_exec_result(
        req,
        rests,
        Timing::default(),
        21_100,
    )));
    for at in [21_300, 21_500, 25_000] {
        gone.extend(canceled(&bracket.on_tick(at)));
    }
    assert_eq!(gone, [before]);
}

/// The stop taken off by the person: the one whose cancel was held back goes too.
#[test]
fn a_held_back_cancel_goes_when_no_stop_is_wanted() {
    let mut bracket = bracket();
    let (before, next) = moved_and_fired(&mut bracket);
    let refused = ExecResult::rejected("Invalid TP/SL price.");
    bracket.on_exec_result(next, refused, Timing::default(), 6_300);
    let mut gone = canceled(&bracket.disarm(7_000));
    for at in [7_200, 7_400, 9_000] {
        gone.extend(canceled(&bracket.on_tick(at)));
    }
    assert_eq!(gone, [before]);
}

/// The orders of a stop the exchange has, by client id, each with its size and price.
#[derive(Default)]
struct Book(Vec<(Cloid, Decimal, Decimal)>);

impl Book {
    /// The commands arrive and are answered. Never without a stop, once there was one.
    fn take(&mut self, bracket: &mut Bracket, cmds: Vec<ExecCmd>, now_ms: u64) {
        let mut waiting = std::collections::VecDeque::from(cmds);
        while let Some(cmd) = waiting.pop_front() {
            let (req_id, result) = match &cmd {
                ExecCmd::PlaceTrigger {
                    req_id,
                    cloid,
                    sz,
                    trigger_px,
                    ..
                } => {
                    self.0.push((*cloid, *sz, *trigger_px));
                    (*req_id, ExecResult::Resting { oid: now_ms })
                }
                ExecCmd::CancelByCloid { req_id, cloid, .. } => {
                    let before = self.0.len();
                    self.0.retain(|o| o.0 != *cloid);
                    assert!(!self.0.is_empty(), "the last stop is taken off: {cmd:?}");
                    let never = "Order was never placed, already canceled, or filled.";
                    let gone = self.0.len() < before;
                    let word = || ExecResult::rejected(never);
                    (*req_id, if gone { ExecResult::Canceled } else { word() })
                }
                other => panic!("{other:?}"),
            };
            waiting.extend(bracket.on_exec_result(req_id, result, Timing::default(), now_ms));
        }
    }

    /// The stop's own clock runs for some seconds.
    fn wait(&mut self, bracket: &mut Bracket, from_ms: u64) {
        for now_ms in (from_ms..from_ms + 8_000).step_by(100) {
            let cmds = bracket.on_tick(now_ms);
            self.take(bracket, cmds, now_ms);
        }
    }

    /// (size, price) of all that rests.
    fn stops(&self) -> Vec<(Decimal, Decimal)> {
        self.0.iter().map(|o| (o.1, o.2)).collect()
    }
}

fn stop_px(px: f64) -> BracketConfig {
    BracketConfig {
        stop_px: Some(px),
        ..BracketConfig::default()
    }
}

/// Part of the position is closed while the move of the stop has no answer yet: with an answer, with a lost one, and with
/// a refusal. A stop on all that is left rests all the time, one in the end, and at the price the exchange took last.
#[test]
fn a_part_closed_between_a_move_and_its_answer_leaves_one_right_stop() {
    for case in ["rests", "lands late", "refused"] {
        let (mut bracket, mut book) = (bracket(), Book::default());
        let cmds = bracket.on_task_fill(true, d("1"), d("100"), 0);
        book.take(&mut bracket, cmds, 10);
        let (req, next) = placed(&bracket.set_config(stop_px(97.0), 1_000));
        let cmds = bracket.on_task_fill(false, d("0.4"), d("100"), 1_050);
        book.take(&mut bracket, cmds, 1_060);
        let answer = match case {
            "rests" => ExecResult::Resting { oid: 3 },
            "refused" => ExecResult::rejected("Invalid TP/SL price."),
            _ => ExecResult::transport("timeout"),
        };
        if case == "rests" {
            book.0.push((next, d("1"), d("97")));
        }
        let cmds = bracket.on_exec_result(req, answer, Timing::default(), 1_100);
        book.take(&mut bracket, cmds, 1_110);
        if case == "lands late" {
            let cmds = bracket.on_order_final(next, false, 2_000);
            book.take(&mut bracket, cmds, 2_010);
            book.0.push((next, d("1"), d("97")));
            let cmds = bracket.on_order_open(next, 3_000);
            book.take(&mut bracket, cmds, 3_010);
        }
        book.wait(&mut bracket, 3_100);
        assert_eq!(book.stops(), [(d("0.6"), d("97"))], "{case}");
    }
}

/// The position is closed, or turned round by the account, and an order of its stop lands after that: it protects
/// nothing, and is taken off.
#[test]
fn a_stop_that_lands_after_its_position_is_gone_is_taken_off() {
    let mut bracket = bracket();
    let (req, late) = placed(&bracket.on_task_fill(true, d("1"), d("100"), 0));
    let lost = ExecResult::transport("timeout");
    bracket.on_exec_result(req, lost, Timing::default(), 10);
    let (req, _) = placed(&bracket.on_order_final(late, false, 1_000));
    bracket.on_exec_result(
        req,
        ExecResult::rejected("refused"),
        Timing::default(),
        1_100,
    );
    let mut sent = bracket.on_task_fill(false, d("1"), d("100"), 2_000);
    assert_eq!(canceled(&sent), []);
    assert!(bracket.claims(&late), "still its own");
    sent.extend(bracket.on_order_open(late, 3_000));
    assert_eq!(canceled(&sent), [late]);
}

/// The two orders of one stop that an earlier session was moving from 98 to 97, and what the next one makes of it: both
/// rest, a read names the order `first` alone.
fn half_named(first: usize, sizes: [&str; 2], held: &str) -> (Bracket, Book, [AdoptedLeg; 2]) {
    let mut session = bracket();
    let (req, old) = placed(&session.on_task_fill(true, d("1"), d("100"), 0));
    session.on_exec_result(req, ExecResult::Resting { oid: 1 }, Timing::default(), 10);
    let new = moved(&mut session, 97.0, 20);
    let leg = |cloid: Cloid, px: &str, sz: &str| AdoptedLeg {
        tpsl: Tpsl::Sl,
        cloid,
        trigger_px: d(px),
        sz: d(sz),
    };
    let both = [leg(old, "98", sizes[0]), leg(new, "97", sizes[1])];
    let mut book = Book(both.iter().map(|l| (l.cloid, l.sz, l.trigger_px)).collect());
    let legs = [both[first]];
    let spec = session.spec.clone();
    let (mut next, cmds) = Bracket::adopt(12, spec, true, &legs, d(held), 100.0, 30);
    next.set_adopted_from(both[first], [10, 20][first]);
    book.take(&mut next, cmds, 40);
    (next, book, both)
}

/// A later read names the other order of the move, the newer one or the older: the stop goes by the newer one, and one
/// order is left.
#[test]
fn the_other_order_of_a_move_named_later_joins_the_stop() {
    for (first, sizes, held, left) in [
        (0, ["1", "1"], "1", "1"),
        (1, ["1", "1"], "1", "1"),
        // the last session was resizing it as well
        (0, ["1", "0.6"], "0.6", "0.6"),
        (1, ["1", "0.6"], "0.6", "0.6"),
        (0, ["0.6", "1"], "1", "1"),
        (1, ["0.6", "1"], "1", "1"),
        // a stop on a part
        (0, ["0.6", "0.6"], "1", "0.6"),
        (1, ["0.6", "0.6"], "1", "0.6"),
    ] {
        let case = format!("{first} named first, sizes {sizes:?} of {held}");
        let (mut stop, mut book, both) = half_named(first, sizes, held);
        let other = 1 - first;
        let placed_ms = [10, 20][other];
        let cmds = stop.adopt_another(&both[other], placed_ms, d(held), 100.0, false, 5_000);
        let cmds = cmds.unwrap_or_else(|| panic!("not its own: {case}"));
        book.take(&mut stop, cmds, 5_010);
        book.wait(&mut stop, 5_100);
        assert_eq!(book.stops(), [(d(left), d("97"))], "{case}");
        assert_eq!(stop.config().stop_px, Some(97.0), "{case}");
        // and it is moved as any other
        let cmds = stop.set_config(stop_px(96.0), 20_000);
        book.take(&mut stop, cmds, 20_010);
        book.wait(&mut stop, 20_100);
        assert_eq!(book.stops(), [(d(left), d("96"))], "{case}");
    }
}

/// The cancel of the last session got through: the second read names the newer order alone, the one the stop was adopted
/// from is gone. The newer one stays, and nothing is left without a stop.
#[test]
fn the_newer_order_named_later_stays_when_the_older_one_is_gone() {
    let (mut stop, mut book, both) = half_named(0, ["1", "1"], "1");
    book.0.retain(|o| o.0 != both[0].cloid);
    let cmds = stop.adopt_another(&both[1], 20, d("1"), 100.0, false, 5_000);
    book.take(&mut stop, cmds.unwrap(), 5_010);
    book.wait(&mut stop, 5_100);
    assert_eq!(book.0, [(both[1].cloid, d("1"), d("97"))]);
}

/// The person set the stop before the second read, at another price or where he saw it: his price stays, whichever order
/// that read names.
#[test]
fn a_stop_set_since_keeps_its_price_when_the_other_order_is_named() {
    for (first, px) in [(0, 96.0), (1, 96.0), (0, 98.0), (1, 97.0)] {
        let (mut stop, mut book, both) = half_named(first, ["1", "1"], "1");
        let cmds = stop.set_config(stop_px(px), 1_000);
        book.take(&mut stop, cmds, 1_010);
        let other = 1 - first;
        let cmds = stop.adopt_another(&both[other], [10, 20][other], d("1"), 100.0, false, 5_000);
        book.take(&mut stop, cmds.unwrap(), 5_010);
        book.wait(&mut stop, 5_100);
        assert_eq!(book.stops(), [(d("1"), Decimal::from(px as u32))]);
        assert_eq!(stop.config().stop_px, Some(px));
    }
}

/// The last session was making the stop larger, the first read names the smaller order alone, and the person sets the
/// price before the second read: the price is his, the size is that of the newer order.
#[test]
fn a_stop_set_since_takes_the_size_of_the_newer_order() {
    let (mut stop, mut book, both) = half_named(0, ["0.6", "1"], "1");
    let cmds = stop.set_config(stop_px(96.0), 1_000);
    book.take(&mut stop, cmds, 1_010);
    let cmds = stop.adopt_another(&both[1], 20, d("1"), 100.0, false, 5_000);
    book.take(&mut stop, cmds.unwrap(), 5_010);
    book.wait(&mut stop, 5_100);
    assert_eq!(book.stops(), [(d("1"), d("96"))]);
}

/// The fill of all of a trigger order.
fn closed_by(leg: &AdoptedLeg) -> Fill {
    Fill {
        coin: "xyz:NVDA".into(),
        oid: 3,
        cloid: Some(leg.cloid),
        tid: 1,
        px: leg.trigger_px,
        sz: leg.sz,
        is_buy: false,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: 1_000,
    }
}

/// The order a stop on a part was adopted from fires and closes its size, and then a read names the other one. The older
/// one has nothing left to close and goes; the newer one, of a stop that was being made larger, stays for what is left.
#[test]
fn a_part_that_is_closed_does_not_keep_the_other_order() {
    let (mut stop, _, both) = half_named(1, ["0.6", "0.6"], "2");
    stop.on_trigger_fill(&closed_by(&both[1]), 1_000);
    let cmds = stop.adopt_another(&both[0], 10, d("1.4"), 100.0, false, 5_000);
    assert_eq!(canceled(&cmds.unwrap()), [both[0].cloid]);

    let (mut stop, mut book, both) = half_named(0, ["0.6", "1.8"], "2");
    book.0.retain(|o| o.0 != both[0].cloid);
    stop.on_trigger_fill(&closed_by(&both[0]), 1_000);
    let cmds = stop.adopt_another(&both[1], 20, d("1.4"), 100.0, false, 5_000);
    book.take(&mut stop, cmds.unwrap(), 5_010);
    book.wait(&mut stop, 5_100);
    assert_eq!(book.stops(), [(d("1.2"), d("97"))]);
}

/// A take-profit closed some of the part a stop is on before the second read names the newer order: what is closed stays
/// closed, also when that order happens to be as large as all that is left of the position.
#[test]
fn what_was_closed_of_a_part_stays_closed_when_the_newer_order_is_named() {
    let (first, mut book, both) = half_named(0, ["0.6", "1.8"], "2");
    let take_profit = AdoptedLeg {
        tpsl: Tpsl::Tp,
        cloid: make_cloid(7, LEG_TP, 9),
        trigger_px: d("110"),
        sz: d("0.2"),
    };
    let legs = [both[0], take_profit];
    let (mut stop, cmds) = Bracket::adopt(13, first.spec.clone(), true, &legs, d("2"), 100.0, 30);
    stop.set_adopted_from(both[0], 10);
    book.take(&mut stop, cmds, 40);
    let cmds = stop.on_trigger_fill(&closed_by(&take_profit), 1_000);
    book.take(&mut stop, cmds, 1_010);
    let cmds = stop.adopt_another(&both[1], 20, d("1.8"), 100.0, false, 5_000);
    book.take(&mut stop, cmds.unwrap(), 5_010);
    book.wait(&mut stop, 5_100);
    assert_eq!(book.stops(), [(d("1.6"), d("97"))]);
    assert!(!stop.follows_account());
}

/// An order of another stop, one that nothing tells to be newer or older than the first, and one that comes after the
/// person took the stop off: none is taken for this stop's.
#[test]
fn an_order_that_is_not_known_to_be_its_own_does_not_join_a_stop() {
    let (mut stop, _, both) = half_named(0, ["1", "1"], "1");
    let of_another = AdoptedLeg {
        cloid: make_cloid(8, LEG_SL, 2),
        ..both[1]
    };
    let claimed = stop.claimed_cloids();
    let joined = stop.adopt_another(&of_another, 20, d("1"), 100.0, false, 5_000);
    assert!(joined.is_none(), "{joined:?}");
    assert_eq!(stop.claimed_cloids(), claimed);
    let (mut untold, _) =
        Bracket::adopt(13, stop.spec.clone(), true, &both[..1], d("1"), 100.0, 30);
    let joined = untold.adopt_another(&both[1], 20, d("1"), 100.0, false, 5_000);
    assert!(joined.is_none(), "{joined:?}");
    stop.disarm(6_000);
    let joined = stop.adopt_another(&both[1], 20, d("1"), 100.0, false, 7_000);
    assert!(joined.is_none(), "{joined:?}");
}
