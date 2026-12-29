// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A fourth reading of the exchange stop. Eleven reports about the stop of 1.3.0, each told as the story it is about
//! (the numbers are the reports'), and what the third reading closed, told on the short side, with other sizes and in
//! another order. A test that is `ignore`d with "red:" shows what is not closed.

use super::*;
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

fn spec(sz_decimals: u32) -> MarketSpec {
    MarketSpec {
        coin: "xyz:NVDA".into(),
        asset_id: 110_002,
        sz_decimals,
        taker_fee: 0.00009,
        maker_fee: 0.00003,
        spot: false,
    }
}

fn refused(kind: RejectKind, message: &str) -> ExecResult {
    ExecResult::Rejected {
        kind,
        message: message.into(),
    }
}

/// `size` on the side of the position.
fn signed(is_long: bool, size: &str) -> Decimal {
    if is_long {
        d(size)
    } else {
        -d(size)
    }
}

/// The exchange as far as a stop sees it: the trigger orders that rest, oldest first.
#[derive(Default)]
struct Venue {
    rests: Vec<(Cloid, Decimal, Decimal)>,
    oids: u64,
}

impl Venue {
    /// What the exchange makes of one command: its request, and its answer.
    fn does(&mut self, cmd: ExecCmd) -> (u64, ExecResult) {
        match cmd {
            ExecCmd::PlaceTrigger {
                req_id,
                cloid,
                trigger_px,
                sz,
                ..
            } => {
                self.rests.push((cloid, trigger_px, sz));
                self.oids += 1;
                (req_id, ExecResult::Resting { oid: self.oids })
            }
            ExecCmd::CancelByCloid { req_id, cloid, .. } => {
                let before = self.rests.len();
                self.rests.retain(|order| order.0 != cloid);
                if self.rests.len() < before {
                    (req_id, ExecResult::Canceled)
                } else {
                    let text = "Order was never placed, already canceled, or filled.";
                    (req_id, ExecResult::rejected(text))
                }
            }
            other => panic!("a stop does not send {other:?}"),
        }
    }

    /// Every command is done and answered at once, and so is what the answers bring.
    fn take(&mut self, stop: &mut Bracket, cmds: Vec<ExecCmd>, now_ms: u64) {
        let mut queue = VecDeque::from(cmds);
        while let Some(cmd) = queue.pop_front() {
            let (req, answer) = self.does(cmd);
            queue.extend(stop.on_exec_result(req, answer, Timing::default(), now_ms));
        }
    }

    /// The desk's ticks from `from_ms` to `to_ms`, ten a second.
    fn run(&mut self, stop: &mut Bracket, from_ms: u64, to_ms: u64) {
        for now_ms in (from_ms..to_ms).step_by(100) {
            let sent = stop.on_tick(now_ms);
            self.take(stop, sent, now_ms);
        }
    }

    /// (price, size) of what rests.
    fn stops(&self) -> Vec<(Decimal, Decimal)> {
        self.rests.iter().map(|order| (order.1, order.2)).collect()
    }
}

/// The level of a stop in these tests: 98 for a long and 102 for a short, the entry at 100.
fn level(is_long: bool) -> f64 {
    if is_long {
        98.0
    } else {
        102.0
    }
}

/// A stop on the whole of a position, resting.
fn whole(is_long: bool, size: &str, venue: &mut Venue) -> Bracket {
    let cfg = at(level(is_long));
    let (mut stop, sent) = Bracket::for_position(7, spec(3), is_long, cfg, d(size), 100.0, 0);
    venue.take(&mut stop, sent, 10);
    assert!(stop.sl_armed());
    stop
}

/// The stop of a task that bought or sold `size` at 100, resting.
fn of_a_task(is_long: bool, size: &str, venue: &mut Venue) -> Bracket {
    let mut stop = Bracket::new(7, spec(3), is_long, at(level(is_long)));
    let sent = stop.on_task_fill(is_long, d(size), d("100"), 0);
    venue.take(&mut stop, sent, 10);
    assert!(stop.sl_armed());
    stop
}

/// The one trigger order among the commands: its request and its id.
fn placed(cmds: &[ExecCmd]) -> (u64, Cloid) {
    let mut orders = cmds.iter().filter_map(|cmd| match cmd {
        ExecCmd::PlaceTrigger { req_id, cloid, .. } => Some((*req_id, *cloid)),
        _ => None,
    });
    let order = orders
        .next()
        .unwrap_or_else(|| panic!("no order: {cmds:?}"));
    assert_eq!(orders.next(), None, "{cmds:?}");
    order
}

fn orders_in(cmds: &[ExecCmd]) -> usize {
    let order = |cmd: &&ExecCmd| matches!(cmd, ExecCmd::PlaceTrigger { .. });
    cmds.iter().filter(order).count()
}

fn fired(cloid: Cloid, tid: u64, sz: &str, is_buy: bool) -> Fill {
    Fill {
        coin: "xyz:NVDA".into(),
        oid: 1,
        cloid: Some(cloid),
        tid,
        px: d("98"),
        sz: d(sz),
        is_buy,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: 0,
    }
}

// ---- the eleven reports ----

/// Report 1. The exchange takes the stop off as if the position were closed, and a read made after that shows it open
/// with the same size. From that read on the position is known to be open without a stop.
#[test]
#[ignore = "red: the stop says flat for four seconds after the position was read open, and only then goes out"]
fn r01_a_position_read_open_after_its_stop_was_taken_off_gets_it_back_at_once() {
    let mut venue = Venue::default();
    let mut stop = whole(true, "1", &mut venue);
    let (taken, ..) = venue.rests.remove(0);
    stop.on_leg_removed(taken, 1_000);
    let mut sent = stop.on_account_position_at(d("1"), 100.0, Some(2_000), 2_000);
    let said = stop.snapshot().status.to_string();
    let mut back = 2_000;
    while sent.is_empty() && back < 60_000 {
        back += 100;
        sent = stop.on_tick(back);
    }
    assert!(
        back < 3_000 && said != "flat",
        "the long is read open at 2.0 s, its stop says {said:?} and goes out at {} s",
        back as f64 / 1_000.0
    );
}

/// Report 1, the end of it: the stop comes back by itself, one of it, for all of the position.
#[test]
fn r01_a_stop_taken_off_an_open_position_comes_back_by_itself() {
    for is_long in [true, false] {
        let mut venue = Venue::default();
        let mut stop = whole(is_long, "1", &mut venue);
        let (taken, ..) = venue.rests.remove(0);
        stop.on_leg_removed(taken, 1_000);
        let sent = stop.on_account_position_at(signed(is_long, "1"), 100.0, Some(2_000), 2_000);
        venue.take(&mut stop, sent, 2_000);
        venue.run(&mut stop, 2_000, 6_200);
        let sizes: Vec<Decimal> = venue.stops().iter().map(|s| s.1).collect();
        assert_eq!(sizes, [d("1")], "long {is_long}");
        assert_eq!(stop.snapshot().status, "armed");
    }
}

/// Report 2. The position grows from 1 to 10 and the exchange refuses the larger order once, for a reason that passes.
/// The old one, for 1, stays. In the minute after that the larger one goes out again, or the stop says that it is short.
#[test]
#[ignore = "red: 1 of 10 stays covered, the stop says armed and names no refusal"]
fn r02_a_larger_stop_refused_once_is_sent_again_or_told() {
    let mut venue = Venue::default();
    let mut stop = whole(true, "1", &mut venue);
    let mut sent = stop.on_account_position(d("10"), 100.0, 1_000);
    for now_ms in (1_000..3_000).step_by(100) {
        sent.extend(stop.on_tick(now_ms));
    }
    let (req, _) = placed(&sent);
    let answer = refused(RejectKind::Other, "Invalid TP/SL price. asset=110002");
    let sent = stop.on_exec_result(req, answer, Timing::default(), 3_000);
    venue.take(&mut stop, sent, 3_000);
    venue.run(&mut stop, 3_000, 63_000);
    let covered = venue.stops()[0].1;
    let said = stop.snapshot().status.to_string();
    assert!(
        covered == d("10") || stop.refused_now().is_some() || said != "armed",
        "{covered} of 10 is covered a minute later, the stop says {said:?} and names no refusal"
    );
}

/// Report 2, the other refusals: a limit, a lost connection. The larger one goes out again by itself.
#[test]
fn r02_a_larger_stop_that_met_a_limit_goes_out_again() {
    for kind in [RejectKind::RateLimited, RejectKind::Transport] {
        let mut venue = Venue::default();
        let mut stop = whole(false, "1", &mut venue);
        let mut sent = stop.on_account_position(d("-10"), 100.0, 1_000);
        for now_ms in (1_000..3_000).step_by(100) {
            sent.extend(stop.on_tick(now_ms));
        }
        let (req, cloid) = placed(&sent);
        let sent = stop.on_exec_result(req, refused(kind, "later"), Timing::default(), 3_000);
        venue.take(&mut stop, sent, 3_000);
        let sent = stop.on_order_final(cloid, false, 3_200);
        venue.take(&mut stop, sent, 3_200);
        venue.run(&mut stop, 3_200, 8_000);
        assert_eq!(venue.stops(), [(d("102"), d("10"))], "{kind:?}");
    }
}

/// Report 3. A task's stop shrank with a part closed by hand, the part was bought back, and Cover all is pressed before
/// anything told the stop of the buy.
#[test]
#[ignore = "red: covers 0.5 of 1 until the next read of the account, and says armed"]
fn r03_cover_all_after_a_part_was_closed_and_bought_back_covers_all() {
    let mut venue = Venue::default();
    let mut stop = of_a_task(true, "1", &mut venue);
    let sent = stop.on_account_position(d("0.5"), 100.0, 1_000);
    venue.take(&mut stop, sent, 1_000);
    venue.run(&mut stop, 1_000, 3_000);
    assert_eq!(venue.stops(), [(d("98"), d("0.5"))]);
    let sent = stop.cover_whole_position(d("1"), 100.0, 3_000);
    venue.take(&mut stop, sent, 3_000);
    venue.run(&mut stop, 3_000, 5_000);
    let sent = stop.on_account_position(d("1"), 100.0, 5_000);
    venue.take(&mut stop, sent, 5_000);
    venue.run(&mut stop, 5_000, 65_000);
    let seen = stop.snapshot();
    assert_eq!(
        venue.stops(),
        [(d("98"), d("1"))],
        "a minute later the stop says it is {:?} on {}, position stop: {}",
        seen.status,
        seen.position,
        seen.position_stop
    );
}

/// Report 3 in the order a desk has it on Live: the fill reaches the stop before the press.
#[test]
fn r03_the_same_when_the_stop_was_told_of_the_buy_first() {
    for is_long in [true, false] {
        let mut venue = Venue::default();
        let mut stop = of_a_task(is_long, "1", &mut venue);
        let half = signed(is_long, "0.5");
        let one = signed(is_long, "1");
        let sent = stop.on_account_position_at(half, 100.0, Some(1_000), 1_000);
        venue.take(&mut stop, sent, 1_000);
        venue.run(&mut stop, 1_000, 3_000);
        let sent = stop.on_position_by_fill(one, d("100"), 3_000, 3_000);
        venue.take(&mut stop, sent, 3_000);
        let sent = stop.cover_whole_position(one, 100.0, 3_050);
        venue.take(&mut stop, sent, 3_050);
        venue.run(&mut stop, 3_100, 5_000);
        let sizes: Vec<Decimal> = venue.stops().iter().map(|s| s.1).collect();
        assert_eq!(sizes, [d("1")], "long {is_long}");
    }
}

/// Report 4. The account is read closed (or turned over) as of 2.0 s, and then an answer comes that is from 1.5 s and
/// still shows the long. No stop is placed for a position that is known to be closed.
#[test]
#[ignore = "red: a state older than the one that showed the close places the stop again"]
fn r04_an_older_read_places_no_stop_on_a_closed_position() {
    for (after, entry) in [("0", 0.0), ("-1", 100.0)] {
        let mut venue = Venue::default();
        let mut stop = whole(true, "1", &mut venue);
        let sent = stop.on_account_position_at(d("1"), 100.0, Some(1_000), 1_000);
        venue.take(&mut stop, sent, 1_000);
        let sent = stop.on_account_position_at(d(after), entry, Some(2_000), 2_100);
        venue.take(&mut stop, sent, 2_100);
        assert_eq!(venue.stops(), []);
        let sent = stop.on_account_position_at(d("1"), 100.0, Some(1_500), 2_200);
        venue.take(&mut stop, sent, 2_200);
        venue.run(&mut stop, 2_200, 5_000);
        assert_eq!(
            venue.stops(),
            [],
            "the position is {after} by the read of 2.0 s"
        );
    }
}

/// Report 5. A stop on 10 fires and is filled in two parts, 3 and 7. The second part is on its way when the first comes.
#[test]
#[ignore = "red: a second stop goes out for the rest between two fills of the first"]
fn r05_the_first_part_of_a_fired_stop_brings_no_second_stop() {
    let mut venue = Venue::default();
    let mut stop = whole(true, "10", &mut venue);
    let (cloid, ..) = venue.rests.remove(0);
    let sent = stop.on_trigger_fill(&fired(cloid, 1, "3", false), 1_000);
    assert_eq!(orders_in(&sent), 0, "sent between the fills: {sent:?}");
}

/// Report 5, the end of it: once the second part is heard, the stop that went out between the two is taken off, also
/// when its own answer comes only after that.
#[test]
fn r05_the_stop_between_two_parts_of_a_fill_is_taken_off() {
    for answer_late in [false, true] {
        for is_long in [true, false] {
            let mut venue = Venue::default();
            let mut stop = whole(is_long, "10", &mut venue);
            let (cloid, ..) = venue.rests.remove(0);
            let sent = stop.on_trigger_fill(&fired(cloid, 1, "3", !is_long), 1_000);
            let mut late = Vec::new();
            if answer_late {
                late = sent.into_iter().map(|cmd| venue.does(cmd)).collect();
            } else {
                venue.take(&mut stop, sent, 1_050);
            }
            let sent = stop.on_trigger_fill(&fired(cloid, 2, "7", !is_long), 1_060);
            venue.take(&mut stop, sent, 1_060);
            for (req, answer) in late {
                let sent = stop.on_exec_result(req, answer, Timing::default(), 1_200);
                venue.take(&mut stop, sent, 1_200);
            }
            venue.run(&mut stop, 1_200, 4_000);
            let left = venue.stops();
            assert_eq!(left, [], "long {is_long}, answer late {answer_late}");
            assert!(!stop.is_active(), "{:?}", stop.snapshot().status);
        }
    }
}

/// Report 6. The answer to the first stop is lost, it rests, and for a while no cancel gets through. By decision a new
/// one goes out before the first is cleared (a moment without a stop is worse than two). As soon as a cancel gets
/// through, one is left, and the position was never without one.
#[test]
fn r06_a_stop_with_a_lost_answer_leaves_one_in_the_end_and_never_none() {
    for is_long in [true, false] {
        let mut venue = Venue::default();
        let mut stop = Bracket::new(7, spec(3), is_long, at(level(is_long)));
        let sent = stop.on_task_fill(is_long, d("1"), d("100"), 0);
        let (req, _) = placed(&sent);
        for cmd in sent {
            venue.does(cmd);
        }
        let lost = ExecResult::transport("timed out");
        assert!(stop
            .on_exec_result(req, lost, Timing::default(), 50)
            .is_empty());
        let mut most = 0;
        for now_ms in (100..20_000).step_by(100) {
            let mut queue = stop.on_tick(now_ms);
            while let Some(cmd) = queue.pop() {
                let cancel = matches!(cmd, ExecCmd::CancelByCloid { .. });
                let (req, answer) = if cancel && now_ms < 8_000 {
                    let limited = refused(RejectKind::RateLimited, "too many requests");
                    (cmd.req_id(), limited)
                } else {
                    venue.does(cmd)
                };
                queue.extend(stop.on_exec_result(req, answer, Timing::default(), now_ms));
            }
            most = most.max(venue.stops().len());
            assert!(!venue.stops().is_empty(), "none at {now_ms} ms");
        }
        assert_eq!(venue.stops().len(), 1, "long {is_long}, most {most}");
        assert!(most <= 2, "{most} at once");
    }
}

/// Report 7. A price step of 0.1, the price at 99.97. A stop that passes the check is on its own side of that price also
/// as the exchange gets it.
#[test]
#[ignore = "red: 99.96 below a price of 99.97 is sent as 100"]
fn r07_rounding_does_not_carry_a_stop_past_the_price() {
    for (is_long, price, asked) in [(true, 99.97, 99.96), (false, 100.03, 100.04)] {
        let cfg = at(asked);
        cfg.validate_for_position(is_long, price, price).unwrap();
        let (_, sent) = Bracket::for_position(7, spec(5), is_long, cfg, d("1"), price, 0);
        let [ExecCmd::PlaceTrigger { trigger_px, .. }] = sent[..] else {
            panic!("{sent:?}")
        };
        let right = if is_long {
            to_f64(trigger_px) < price
        } else {
            to_f64(trigger_px) > price
        };
        assert!(
            right,
            "long {is_long}: asked {asked}, the price is {price}, sent {trigger_px}"
        );
    }
}

/// A stop at 98 for 1 that was moved to 97: the new one rests, and the cancel of the old one is on its way. The request
/// of that cancel, and the id of the new order.
fn moved_and_not_cleared(venue: &mut Venue) -> (Bracket, u64, Cloid) {
    let mut stop = whole(true, "1", venue);
    let sent = stop.set_config(at(97.0), 500);
    let (_, new) = placed(&sent);
    let mut clearing = Vec::new();
    for cmd in sent {
        let (req, answer) = venue.does(cmd);
        clearing.extend(stop.on_exec_result(req, answer, Timing::default(), 550));
    }
    let [ExecCmd::CancelByCloid { req_id, .. }] = clearing[..] else {
        panic!("{clearing:?}")
    };
    (stop, req_id, new)
}

/// Report 8. FLATTEN ALL: the exchange takes the stop off, the host waits up to 30 s for a read of the account, and the
/// cancel of another order of the stop is refused meanwhile.
#[test]
#[ignore = "red: a refused cancel makes a wait until 31 s end at 2.6 s"]
fn r08_a_refused_cancel_does_not_end_the_wait_for_the_account() {
    let mut venue = Venue::default();
    let (mut stop, cancel, new) = moved_and_not_cleared(&mut venue);
    stop.on_leg_removed(new, 1_000);
    stop.await_account(31_000);
    let limited = refused(RejectKind::RateLimited, "too many requests");
    let mut sent = stop.on_exec_result(cancel, limited, Timing::default(), 1_100);
    let mut now_ms = 1_100;
    while orders_in(&sent) == 0 && now_ms < 31_000 {
        now_ms += 100;
        sent = stop.on_tick(now_ms);
    }
    assert!(
        now_ms >= 31_000,
        "the account is waited for until 31 s, and a stop goes out at {now_ms} ms"
    );
}

/// Report 8, the other wait: a stop that fired and closed nothing goes back up after 10 s, not sooner.
#[test]
#[ignore = "red: a refused cancel makes a wait of 10 s end after 1.6 s"]
fn r08_a_refused_cancel_does_not_shorten_the_wait_after_a_stop_that_ended() {
    let mut venue = Venue::default();
    let (mut stop, cancel, new) = moved_and_not_cleared(&mut venue);
    assert_eq!(stop.on_leg_ended(new, 1_000), Some(Tpsl::Sl));
    let limited = refused(RejectKind::RateLimited, "too many requests");
    let mut sent = stop.on_exec_result(cancel, limited, Timing::default(), 1_100);
    let mut now_ms = 1_100;
    while orders_in(&sent) == 0 && now_ms < 20_000 {
        now_ms += 100;
        sent = stop.on_tick(now_ms);
    }
    assert!(
        now_ms >= 11_000,
        "it ended at 1000 ms, and goes out again at {now_ms} ms"
    );
}

/// Report 9. A task bought 10, 6 of it was closed by hand, and then another 10 is opened on the same market. The stop of
/// the task goes on closing the 4 that are left of it.
#[test]
#[ignore = "red: a stop cut to 4 grows to 10 with what was bought later by hand"]
fn r09_a_part_stop_does_not_grow_with_a_later_position() {
    let mut venue = Venue::default();
    let mut stop = of_a_task(true, "10", &mut venue);
    for (at_ms, held) in [(1_000, "4"), (5_000, "14")] {
        let sent = stop.on_account_position_at(d(held), 100.0, Some(at_ms), at_ms);
        venue.take(&mut stop, sent, at_ms);
        venue.run(&mut stop, at_ms, at_ms + 3_000);
    }
    assert_eq!(venue.stops(), [(d("98"), d("4"))]);
}

/// Report 10. A price or a level that is not a number passes no check.
#[test]
#[ignore = "red: the check takes NaN and infinity"]
fn r10_levels_that_are_not_numbers_are_refused() {
    let nan = at(98.0).validate_for_position(true, 100.0, f64::NAN);
    let far = at(f64::INFINITY).validate_for_position(false, 100.0, 100.0);
    let fee = breakeven_stop(true, 100.0, 101.0, f64::NAN, 0.0, 5).map(|_| ());
    assert!(
        nan.is_err() && far.is_err() && fee.is_err(),
        "price NaN: {nan:?}, stop infinity: {far:?}, fee NaN: {fee:?}"
    );
}

/// Report 10, how such a number would get in: every request is JSON, which has none.
#[test]
fn r10_no_request_can_carry_such_a_number() {
    for text in [
        r#"{"stop_px":NaN}"#,
        r#"{"stop_px":Infinity}"#,
        r#"{"stop_px":1e999}"#,
        r#"{"stop_px":"NaN"}"#,
    ] {
        let read = serde_json::from_str::<BracketConfig>(text);
        assert!(read.is_err(), "{text}: {read:?}");
    }
    let made = serde_json::to_value(at(f64::NAN)).unwrap();
    assert_eq!(made["stop_px"], serde_json::Value::Null);
}

// ---- beside the reports ----

/// The position grows by a fill, and right after that the take-profit ends without closing anything. The stop is made
/// larger a second after the fill, as always; the ten seconds are for the take-profit.
#[test]
#[ignore = "red: the larger stop waits 10 s for a take-profit that ended"]
fn a_take_profit_that_ended_does_not_hold_back_the_larger_stop() {
    let mut venue = Venue::default();
    let cfg = BracketConfig {
        tp_px: Some(110.0),
        ..at(98.0)
    };
    let (mut stop, sent) = Bracket::for_position(7, spec(3), true, cfg, d("1"), 100.0, 0);
    venue.take(&mut stop, sent, 10);
    let (tp, ..) = *venue.rests.iter().find(|o| o.1 == d("110")).unwrap();
    let sent = stop.on_position_by_fill(d("3"), d("100"), 1_000, 1_000);
    venue.take(&mut stop, sent, 1_000);
    venue.rests.retain(|o| o.0 != tp);
    assert_eq!(stop.on_leg_ended(tp, 1_200), Some(Tpsl::Tp));
    let mut now_ms = 1_200;
    while !venue.stops().contains(&(d("98"), d("3"))) && now_ms < 60_000 {
        now_ms += 100;
        venue.run(&mut stop, now_ms, now_ms + 1);
    }
    assert!(
        now_ms <= 3_000,
        "3 is held since 1000 ms, and the stop is for 3 from {now_ms} ms on"
    );
}

/// What the third reading closed, on a short: moved from 102 to 110 and back while the answers are lost, and the order at
/// 110 lands late. The one at 102 is what was asked for, and it stays.
#[test]
fn a_late_stop_of_a_short_does_not_take_off_the_right_one() {
    let mut venue = Venue::default();
    let mut stop = whole(false, "1", &mut venue);
    let sent = stop.set_config(at(110.0), 1_000);
    let (req, far) = placed(&sent);
    let lost = ExecResult::transport("timed out");
    let sent = stop.on_exec_result(req, lost, Timing::default(), 1_100);
    venue.take(&mut stop, sent, 1_100);
    let sent = stop.set_config(at(102.0), 1_200);
    venue.take(&mut stop, sent, 1_200);
    let sent = stop.on_order_final(far, false, 3_000);
    venue.take(&mut stop, sent, 3_000);
    // it is there after all
    venue.rests.push((far, d("110"), d("1")));
    let sent = stop.on_order_open(far, 3_500);
    venue.take(&mut stop, sent, 3_500);
    let at_once = venue.stops();
    assert!(at_once.contains(&(d("102"), d("1"))), "{at_once:?}");
    venue.run(&mut stop, 3_500, 9_000);
    assert_eq!(venue.stops(), [(d("102"), d("1"))]);
}

/// A late order for more than is held now, at the price asked for: the position was made smaller since. It goes, and one
/// for what is held stays.
#[test]
fn a_late_stop_for_more_than_is_held_does_not_stay() {
    for is_long in [true, false] {
        let mut venue = Venue::default();
        let mut stop = whole(is_long, "1", &mut venue);
        let three = signed(is_long, "3");
        let mut sent = stop.on_account_position_at(three, 100.0, Some(1_000), 1_000);
        for now_ms in (1_000..2_500).step_by(100) {
            sent.extend(stop.on_tick(now_ms));
        }
        let (req, late) = placed(&sent);
        let lost = ExecResult::transport("timed out");
        let sent = stop.on_exec_result(req, lost, Timing::default(), 2_500);
        venue.take(&mut stop, sent, 2_500);
        let sent = stop.on_order_final(late, false, 3_000);
        venue.take(&mut stop, sent, 3_000);
        let one = signed(is_long, "1");
        let sent = stop.on_account_position_at(one, 100.0, Some(3_100), 3_100);
        venue.take(&mut stop, sent, 3_100);
        venue.run(&mut stop, 3_100, 6_000);
        let px = venue.stops()[0].0;
        venue.rests.push((late, px, d("3")));
        let sent = stop.on_order_open(late, 6_000);
        venue.take(&mut stop, sent, 6_000);
        assert!(!venue.stops().is_empty());
        venue.run(&mut stop, 6_000, 12_000);
        assert_eq!(venue.stops(), [(px, d("1"))], "long {is_long}");
    }
}

/// Two orders of one stop rest while the position is turned over by a fill. Both go, and none is placed.
#[test]
fn a_reversal_with_two_orders_resting_leaves_none() {
    let mut venue = Venue::default();
    let mut stop = whole(true, "1", &mut venue);
    let sent = stop.set_config(at(97.0), 500);
    // the new one rests, and its answer is on its way while the short is opened
    let late: Vec<_> = sent.into_iter().map(|cmd| venue.does(cmd)).collect();
    assert_eq!(venue.stops().len(), 2);
    let sent = stop.on_position_by_fill(d("-2"), d("97.5"), 2_000, 2_000);
    venue.take(&mut stop, sent, 2_000);
    for (req, answer) in late {
        let sent = stop.on_exec_result(req, answer, Timing::default(), 2_100);
        venue.take(&mut stop, sent, 2_100);
    }
    venue.run(&mut stop, 2_100, 9_000);
    assert_eq!(venue.stops(), []);
    assert!(!stop.is_active(), "{:?}", stop.snapshot().status);
}

/// A stop the person took off whose cancel is refused for a while: it stays taken off, whatever the account says.
#[test]
fn a_stop_taken_off_by_hand_does_not_come_back_with_a_fill() {
    let mut venue = Venue::default();
    let mut stop = whole(true, "1", &mut venue);
    let sent = stop.disarm(1_000);
    let [ExecCmd::CancelByCloid { req_id, .. }] = sent[..] else {
        panic!("{sent:?}")
    };
    let limited = refused(RejectKind::RateLimited, "too many requests");
    let sent = stop.on_exec_result(req_id, limited, Timing::default(), 1_100);
    venue.take(&mut stop, sent, 1_100);
    assert!(stop.is_active() && stop.is_removed());
    let sent = stop.on_position_by_fill(d("3"), d("100"), 1_200, 1_200);
    venue.take(&mut stop, sent, 1_200);
    let sent = stop.on_account_position_at(d("3"), 100.0, Some(1_300), 1_300);
    venue.take(&mut stop, sent, 1_300);
    venue.run(&mut stop, 1_300, 9_000);
    assert_eq!(venue.stops(), []);
    assert!(!stop.is_active());
}
