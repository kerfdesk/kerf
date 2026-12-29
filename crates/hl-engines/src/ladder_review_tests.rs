// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Second reading of the ladder: a take-profit placed twice, late fills, and the person's cancel.

use super::*;

impl Ladder {
    /// Which take-profit an order is, for the laws fuzzer: by its present client id or an
    /// earlier one.
    pub(crate) fn tp_index(&self, cloid: &Cloid) -> Option<usize> {
        self.tps
            .iter()
            .position(|t| t.cloid == *cloid || t.retired.contains(cloid))
    }
}

fn say(ladder: &mut Ladder, req: u64, result: ExecResult, at: u64) -> Vec<ExecCmd> {
    ladder.on_exec_result(req, result, Timing::default(), at)
}

/// Every command of the ticks from `from` to `to`, 50 ms apart.
fn ticks(ladder: &mut Ladder, from: u64, to: u64) -> Vec<ExecCmd> {
    (from..=to)
        .step_by(50)
        .flat_map(|t| ladder.on_tick(t))
        .collect()
}

fn places(cmds: &[ExecCmd]) -> usize {
    cmds.iter()
        .filter(|c| matches!(c, ExecCmd::Place { .. } | ExecCmd::PlaceBatch { .. }))
        .count()
}

/// `replaced_tp` with the new take-profit (3.33) at rest as order 70.
fn resting_again() -> (Ladder, Cloid, Cloid) {
    let (mut ladder, old, req, new) = replaced_tp();
    say(&mut ladder, req, ExecResult::Resting { oid: 70 }, 2_010);
    (ladder, old, new)
}

/// The person takes the take-profit off, the exchange is busy, and a late fill of the earlier one
/// comes before the retry. The take-profit must not come back.
#[test]
fn a_take_profit_the_person_took_off_stays_off_after_a_late_fill() {
    let (mut ladder, old, _) = resting_again();
    let (req, _) = cancels(&ladder.cancel_order(70, None, 2_050));
    say(
        &mut ladder,
        req,
        ExecResult::Batch(vec![rate_limited()]),
        2_080,
    );
    let cmds = ladder.on_fill(&fill(old, 2, "100.2", "1", false), 2_100);
    if let [ExecCmd::CancelByCloid { req_id, .. }] = cmds.as_slice() {
        say(&mut ladder, *req_id, ExecResult::Canceled, 2_200);
    }
    let sent = ticks(&mut ladder, 2_250, 12_000);
    assert_eq!(places(&sent), 0, "the person took it off: {sent:?}");
}

/// The answer to the person's cancel comes after the smaller take-profit was sent: it speaks of
/// the earlier order. The one that rests now must stay known to the ladder.
#[test]
fn a_late_cancel_answer_does_not_orphan_the_next_take_profit() {
    let (mut ladder, old, _) = resting_again();
    let (req, _) = cancels(&ladder.cancel_order(70, None, 2_050));
    let cmds = ladder.on_fill(&fill(old, 2, "100.2", "1", false), 2_100);
    if let [ExecCmd::CancelByCloid { req_id, .. }] = cmds.as_slice() {
        say(&mut ladder, *req_id, ExecResult::Canceled, 2_200);
    }
    let sent = ticks(&mut ladder, 2_250, 5_000);
    if places(&sent) == 0 {
        // it stays off: nothing to lose sight of
        say(&mut ladder, req, ExecResult::Batch(vec![missing()]), 5_010);
        assert!(ladder.is_terminal(), "{:?}", ladder.snapshot().tps);
        return;
    }
    let (next, .., fresh) = single_place(&sent);
    say(&mut ladder, req, ExecResult::Batch(vec![missing()]), 5_010);
    say(&mut ladder, next, ExecResult::Resting { oid: 71 }, 5_020);
    assert!(
        ladder.claimed_cloids().contains(&fresh),
        "order 71 rests and the ladder calls it {:?}",
        ladder.snapshot().tps
    );
    let (_, list) = cancels(&ladder.cancel_all(5_100));
    assert_eq!(list, [(110_005, 71)]);
}

/// CANCEL ALL while the oversized take-profit is being cleared: nothing is sent after it.
#[test]
fn cancel_all_during_the_clear_sends_no_smaller_one() {
    let (mut ladder, old, _) = resting_again();
    let (clear, _) = cleared(&ladder.on_fill(&fill(old, 2, "100.2", "1", false), 2_100));
    ladder.cancel_all(2_150);
    say(&mut ladder, clear, ExecResult::Canceled, 2_200);
    let sent = ticks(&mut ladder, 2_250, 12_000);
    assert_eq!(places(&sent), 0, "{sent:?}");
    assert!(ladder.is_terminal(), "{:?}", ladder.snapshot().tps);
}

/// The same with the clear refused by the rate limit: it is repeated until the order is gone.
#[test]
fn cancel_all_repeats_a_refused_clear() {
    let (mut ladder, old, new) = resting_again();
    let (clear, _) = cleared(&ladder.on_fill(&fill(old, 2, "100.2", "1", false), 2_100));
    say(&mut ladder, clear, rate_limited(), 2_120);
    ladder.cancel_all(2_150);
    assert!(!ladder.is_terminal(), "the order may rest");
    let sent = ticks(&mut ladder, 2_200, 6_000);
    let (again, cloid) = cleared(&sent);
    assert_eq!(cloid, new);
    say(&mut ladder, again, ExecResult::Canceled, 6_050);
    let sent = ticks(&mut ladder, 6_100, 12_000);
    assert_eq!(places(&sent), 0, "{sent:?}");
    assert!(ladder.is_terminal());
}

/// Fills of the old and of the new take-profit, the new one's while it is being cleared: the next
/// is for what is left of the level and no more.
#[test]
fn fills_of_both_take_profits_leave_the_right_rest() {
    let (mut ladder, old, new) = resting_again();
    let (clear, _) = cleared(&ladder.on_fill(&fill(old, 2, "100.2", "1", false), 2_100));
    let cmds = ladder.on_fill(&fill(new, 3, "100.2", "0.5", false), 2_150);
    assert_eq!(places(&cmds), 0, "{cmds:?}");
    say(&mut ladder, clear, ExecResult::Canceled, 2_200);
    let (_, is_buy, _, sz, _, reduce_only, _) = single_place(&ticks(&mut ladder, 2_250, 6_000));
    assert_eq!((is_buy, sz, reduce_only), (false, d("1.83"), true));
}

/// The new take-profit filled whole while it was being cleared, on top of a part of the old one:
/// nothing is sent any more and the ladder ends.
#[test]
fn a_take_profit_filled_during_its_clear_ends_the_ladder() {
    let (mut ladder, old, new) = resting_again();
    let (clear, _) = cleared(&ladder.on_fill(&fill(old, 2, "100.2", "1", false), 2_100));
    say(&mut ladder, clear, missing(), 2_150);
    ladder.on_fill(&fill(new, 3, "100.2", "2.33", false), 2_200);
    let sent = ticks(&mut ladder, 2_250, 12_000);
    assert_eq!(places(&sent), 0, "{sent:?}");
    assert!(ladder.is_terminal(), "{:?}", ladder.snapshot().tps);
}

/// The person's cancel reaches the ladder in the moment its oversized take-profit is being
/// cleared: the smaller one must not be sent after it.
#[test]
fn a_take_profit_canceled_during_its_clear_is_not_sent_again() {
    let (mut ladder, old, _) = resting_again();
    let (clear, _) = cleared(&ladder.on_fill(&fill(old, 2, "100.2", "1", false), 2_100));
    ladder.cancel_order(70, None, 2_120);
    say(&mut ladder, clear, ExecResult::Canceled, 2_200);
    let sent = ticks(&mut ladder, 2_250, 12_000);
    assert_eq!(places(&sent), 0, "the person took it off: {sent:?}");
}

/// Two levels filled whole, each with its take-profit at rest: 3.33 as order 70 and 3.33 as
/// order 71. The first answer was lost and order 70 is its second, so the earlier one may still
/// fill late.
fn two_take_profits() -> (Ladder, Cloid, Vec<BatchOrder>) {
    let (mut ladder, req, orders) = start(with_tp(30.0));
    resting_all(&mut ladder, req, 3);
    let (tp, .., old) =
        single_place(&ladder.on_fill(&fill(orders[0].cloid, 1, "99.9", "3.33", true), 4));
    let (clear, _) = cleared(&say(&mut ladder, tp, ExecResult::transport("reset"), 5));
    say(&mut ladder, clear, missing(), 6);
    let (again, ..) = single_place(&ticks(&mut ladder, 50, 2_000));
    say(&mut ladder, again, ExecResult::Resting { oid: 70 }, 2_010);
    let (second, ..) =
        single_place(&ladder.on_fill(&fill(orders[1].cloid, 2, "99.8", "3.34", true), 2_020));
    say(&mut ladder, second, ExecResult::Resting { oid: 71 }, 2_030);
    (ladder, old, orders)
}

fn states(ladder: &Ladder) -> Vec<OrderState> {
    ladder.snapshot().tps.iter().map(|t| t.state).collect()
}

/// The person takes off one take-profit of two. The other rests on, and an oversized one is still
/// replaced by what is left.
#[test]
fn the_other_take_profit_lives_on() {
    let (mut ladder, old, _) = two_take_profits();
    let (req, list) = cancels(&ladder.cancel_order(71, None, 2_100));
    assert_eq!(list, [(110_005, 71)]);
    say(
        &mut ladder,
        req,
        ExecResult::Batch(vec![ExecResult::Canceled]),
        2_150,
    );
    assert_eq!(states(&ladder), [OrderState::Resting, OrderState::Canceled]);
    let (clear, _) = cleared(&ladder.on_fill(&fill(old, 3, "100.2", "1", false), 2_200));
    say(&mut ladder, clear, ExecResult::Canceled, 2_250);
    let (.., sz, _, reduce_only, _) = single_place(&ticks(&mut ladder, 2_300, 12_000));
    assert_eq!((sz, reduce_only), (d("2.33"), true));
}

/// `x`, then CANCEL ALL: one cancel for the take-profit in flight, the rest goes off, and nothing
/// is sent afterwards, whatever the first answer says.
#[test]
fn cancel_all_after_a_single_cancel_takes_the_rest() {
    let (mut ladder, old, _) = two_take_profits();
    let (first, _) = cancels(&ladder.cancel_order(70, None, 2_100));
    let (all, list) = cancels(&ladder.cancel_all(2_110));
    assert_eq!(list, [(110_005, 13), (110_005, 71)]);
    say(
        &mut ladder,
        first,
        ExecResult::Batch(vec![rate_limited()]),
        2_120,
    );
    say(
        &mut ladder,
        all,
        ExecResult::Batch(vec![ExecResult::Canceled; 2]),
        2_130,
    );
    assert!(ladder
        .on_fill(&fill(old, 3, "100.2", "1", false), 2_140)
        .is_empty());
    let (again, list) = cancels(&ticks(&mut ladder, 2_150, 12_000));
    assert_eq!(list, [(110_005, 70)], "the refused one is repeated");
    say(
        &mut ladder,
        again,
        ExecResult::Batch(vec![missing()]),
        12_010,
    );
    assert_eq!(places(&ticks(&mut ladder, 12_050, 30_000)), 0);
    assert!(ladder.is_terminal(), "{:?}", ladder.snapshot().tps);
}

/// The `x` is about the take-profit, not about the level: a part that fills later gets its own,
/// and only for itself.
#[test]
fn a_new_part_of_the_level_gets_its_own_take_profit() {
    let (mut ladder, req, orders) = start(with_tp(30.0));
    resting_all(&mut ladder, req, 3);
    let (tp, ..) = single_place(&ladder.on_fill(&fill(orders[0].cloid, 1, "99.9", "2", true), 4));
    say(&mut ladder, tp, ExecResult::Resting { oid: 70 }, 5);
    let (req, _) = cancels(&ladder.cancel_order(70, None, 100));
    say(
        &mut ladder,
        req,
        ExecResult::Batch(vec![ExecResult::Canceled]),
        120,
    );
    let (.., sz, _, _, _) =
        single_place(&ladder.on_fill(&fill(orders[0].cloid, 2, "99.9", "1.33", true), 200));
    assert_eq!(sz, d("1.33"), "not the 2 the person left without one");
}

/// The take-profit fills in the moment the person takes it off: the cancel finds nothing, the
/// fill is counted, the level is closed once.
#[test]
fn a_take_profit_that_filled_under_the_cancel_ends_filled() {
    for fill_first in [true, false] {
        let (mut ladder, _, new) = resting_again();
        let (req, _) = cancels(&ladder.cancel_order(70, None, 2_050));
        let filled = fill(new, 2, "100.2", "3.33", false);
        if fill_first {
            assert!(ladder.on_fill(&filled, 2_060).is_empty());
        }
        say(&mut ladder, req, ExecResult::Batch(vec![missing()]), 2_070);
        if !fill_first {
            assert!(ladder.on_fill(&filled, 2_080).is_empty());
        }
        assert!(ticks(&mut ladder, 2_100, 12_000).is_empty());
        assert_eq!(states(&ladder), [OrderState::Filled]);
        assert!(ladder.is_terminal());
    }
}

/// The `x` comes while the smaller take-profit is on its way: whatever the exchange says about it,
/// it does not stay on the book and no other follows.
#[test]
fn a_take_profit_on_its_way_is_taken_off_when_it_arrives() {
    let crossed = "Post only order would have immediately matched, bbo was 100.2@100.21.";
    for answer in [
        ExecResult::Resting { oid: 71 },
        ExecResult::rejected(crossed),
        rate_limited(),
        ExecResult::transport("reset"),
    ] {
        let (mut ladder, old, _) = resting_again();
        let (clear, _) = cleared(&ladder.on_fill(&fill(old, 2, "100.2", "1", false), 2_100));
        say(&mut ladder, clear, ExecResult::Canceled, 2_200);
        let (next, ..) = single_place(&ticks(&mut ladder, 2_250, 5_000));
        assert!(ladder.cancel_order(70, None, 5_010).is_empty());
        let mut sent = say(&mut ladder, next, answer.clone(), 5_020);
        match answer {
            ExecResult::Resting { .. } => {
                let (req, list) = cancels(&sent);
                assert_eq!(list, [(110_005, 71)]);
                say(
                    &mut ladder,
                    req,
                    ExecResult::Batch(vec![ExecResult::Canceled]),
                    5_050,
                );
                sent.clear();
            }
            _ if answer.is_transport() => {
                let (req, _) = cleared(&sent);
                say(&mut ladder, req, ExecResult::Canceled, 5_050);
            }
            _ => {}
        }
        sent.extend(ticks(&mut ladder, 5_100, 20_000));
        assert_eq!(places(&sent), 0, "{answer:?}: {sent:?}");
        assert_eq!(states(&ladder), [OrderState::Canceled], "{answer:?}");
        assert!(ladder.is_terminal(), "{answer:?}");
    }
}

/// The answer to a take-profit is lost, the order rests and the page shows it, but the ladder has
/// no order id for it. The desk names the client id: it stays off too.
#[test]
fn a_take_profit_without_an_answer_is_found_by_its_client_id() {
    let (mut ladder, req, orders) = start(with_tp(30.0));
    resting_all(&mut ladder, req, 3);
    let (tp, .., cloid) =
        single_place(&ladder.on_fill(&fill(orders[0].cloid, 1, "99.9", "3.33", true), 4));
    let (clear, _) = cleared(&say(&mut ladder, tp, ExecResult::transport("reset"), 5));
    assert!(
        ladder.cancel_order(70, Some(cloid), 10).is_empty(),
        "the desk cancels it itself"
    );
    say(&mut ladder, clear, missing(), 20);
    let sent = ticks(&mut ladder, 50, 12_000);
    assert_eq!(places(&sent), 0, "{sent:?}");
}

/// The answer to the grid says that its first level filled at once. The grid is pulled before the
/// fill comes from the socket. The exchange already named the size and the price: the ladder may
/// not call its entries settled with nothing filled, because the desk spreads the rest anew.
#[test]
#[ignore = "red: a level the answer called filled is settled as canceled with nothing filled"]
fn a_level_filled_in_the_answer_is_not_settled_as_empty() {
    let mut cfg = with_tp(30.0);
    cfg.tif = Tif::Gtc;
    let (mut ladder, req, orders) = start(cfg);
    let mut answer: Vec<ExecResult> = (1..orders.len() as u64)
        .map(|i| ExecResult::Resting { oid: 11 + i })
        .collect();
    answer.insert(
        0,
        ExecResult::Filled {
            oid: 11,
            total_sz: orders[0].sz,
            avg_px: orders[0].px,
        },
    );
    say(&mut ladder, req, ExecResult::Batch(answer), 1);
    let (cancel, list) = cancels(&ladder.pull(2));
    let gone = list
        .iter()
        .map(|(_, oid)| match oid {
            11 => missing(),
            _ => ExecResult::Canceled,
        })
        .collect();
    say(&mut ladder, cancel, ExecResult::Batch(gone), 3);
    assert!(
        !ladder.entries_settled() || ladder.filled_usd() > 0.0,
        "settled with ${} filled, the exchange said {} at {}",
        ladder.filled_usd(),
        orders[0].sz,
        orders[0].px
    );
}

/// The answer to a take-profit is lost, the cancel by client id finds no order (it had filled),
/// and its fill is late. Every take-profit that is sent fills whole: together they must not close
/// more than the level bought, the rest of the position belongs to somebody else.
#[test]
#[ignore = "red: a second take-profit goes out 1.5 s after 'no such order', both fill"]
fn a_filled_take_profit_with_a_late_fill_is_not_closed_twice() {
    let (mut ladder, req, orders) = start(with_tp(30.0));
    resting_all(&mut ladder, req, 3);
    let bought = fill(orders[0].cloid, 1, "99.9", "3.33", true);
    let (tp_req, _, _, first, _, _, old) = single_place(&ladder.on_fill(&bought, 4));
    let (clear, _) = cleared(&say(&mut ladder, tp_req, ExecResult::transport("reset"), 5));
    say(&mut ladder, clear, missing(), 6);
    let mut sold = first;
    for t in (50..5_000).step_by(50) {
        for cmd in ladder.on_tick(t) {
            if let ExecCmd::Place {
                req_id, sz, cloid, ..
            } = cmd
            {
                say(&mut ladder, req_id, ExecResult::Resting { oid: 70 }, t + 5);
                ladder.on_fill(&fill(cloid, 2, "100.2", &sz.to_string(), false), t + 10);
                sold += sz;
            }
        }
    }
    ladder.on_fill(&fill(old, 3, "100.2", &first.to_string(), false), 5_000);
    assert!(
        sold <= bought.sz,
        "the level bought {}, its take-profits sold {sold}",
        bought.sz
    );
}

/// Both take-profits stand at one price and the person clears that price while the exchange is
/// busy: each cancel is repeated until its order is gone, and none comes back.
#[test]
fn two_take_profits_taken_off_together_both_go() {
    let (mut ladder, old, _) = two_take_profits();
    let (first, _) = cancels(&ladder.cancel_order(70, None, 2_100));
    let (second, _) = cancels(&ladder.cancel_order(71, None, 2_100));
    for req in [first, second] {
        let busy = ExecResult::Batch(vec![rate_limited()]);
        assert!(say(&mut ladder, req, busy, 2_120).is_empty());
    }
    let (again, list) = cancels(&ticks(&mut ladder, 2_150, 12_000));
    assert_eq!(list, [(110_005, 70), (110_005, 71)]);
    let late = ladder.on_fill(&fill(old, 3, "100.2", "1", false), 12_010);
    assert!(late.is_empty(), "{late:?}");
    let gone = ExecResult::Batch(vec![ExecResult::Canceled; 2]);
    assert!(say(&mut ladder, again, gone, 12_020).is_empty());
    assert!(ticks(&mut ladder, 12_050, 30_000).is_empty());
    assert_eq!(states(&ladder), [OrderState::Canceled; 2]);
}

/// The placement got no answer, the person takes the order off, and both the direct cancel of the
/// desk and the ladder's own are refused for a while: the ladder goes on until it is gone.
#[test]
fn a_take_profit_in_doubt_is_cleared_until_it_is_gone() {
    let (mut ladder, req, orders) = start(with_tp(30.0));
    resting_all(&mut ladder, req, 3);
    let (tp, .., cloid) =
        single_place(&ladder.on_fill(&fill(orders[0].cloid, 1, "99.9", "3.33", true), 4));
    let (mut clear, _) = cleared(&say(&mut ladder, tp, ExecResult::transport("reset"), 5));
    assert!(ladder.cancel_order(70, Some(cloid), 10).is_empty());
    let mut at = 20;
    for refusal in [
        rate_limited(),
        ExecResult::transport("reset"),
        rate_limited(),
    ] {
        assert!(say(&mut ladder, clear, refusal, at).is_empty());
        let (next, named) = cleared(&ticks(&mut ladder, at + 10, at + 9_000));
        assert_eq!(named, cloid);
        (clear, at) = (next, at + 9_010);
    }
    say(&mut ladder, clear, ExecResult::Canceled, at);
    assert!(ticks(&mut ladder, at + 10, at + 20_000).is_empty());
    assert_eq!(states(&ladder), [OrderState::Canceled]);
}

/// A part of the take-profit filled, the person takes the rest off, the cancel is refused and more
/// fills meanwhile: the last rest goes, the fills are counted, nothing new is sent.
#[test]
fn a_partly_filled_take_profit_goes_with_its_rest() {
    let (mut ladder, _, new) = resting_again();
    assert!(ladder
        .on_fill(&fill(new, 2, "100.2", "1", false), 2_040)
        .is_empty());
    let (req, _) = cancels(&ladder.cancel_order(70, None, 2_050));
    assert!(ladder
        .on_fill(&fill(new, 3, "100.2", "1", false), 2_060)
        .is_empty());
    let busy = ExecResult::Batch(vec![rate_limited()]);
    say(&mut ladder, req, busy, 2_070);
    let (again, list) = cancels(&ticks(&mut ladder, 2_100, 12_000));
    assert_eq!(list, [(110_005, 70)]);
    say(
        &mut ladder,
        again,
        ExecResult::Batch(vec![missing()]),
        12_010,
    );
    assert!(ladder
        .on_fill(&fill(new, 4, "100.2", "1.33", false), 12_020)
        .is_empty());
    assert!(ticks(&mut ladder, 12_050, 30_000).is_empty());
    assert_eq!(states(&ladder), [OrderState::Filled]);
    assert!(ladder.is_terminal());
}

/// PULL LADDER, a level the person cancels and a level a re-sync finds gone are no word about
/// take-profits: what filled of each level gets one, and a refused one is sent again.
#[test]
fn only_an_x_on_the_take_profit_leaves_a_part_without_one() {
    for way in 0..3 {
        let (mut ladder, req, orders) = start(with_tp(30.0));
        resting_all(&mut ladder, req, 3);
        let part = ladder.on_fill(&fill(orders[0].cloid, 1, "99.9", "0.05", true), 4);
        assert_eq!(places(&part), 0, "under the least order: it waits");
        let sent = match way {
            0 | 1 => {
                let asked = if way == 0 {
                    ladder.pull(10)
                } else {
                    ladder.cancel_order(11, Some(orders[0].cloid), 10)
                };
                let (req, list) = cancels(&asked);
                let gone = ExecResult::Batch(vec![ExecResult::Canceled; list.len()]);
                say(&mut ladder, req, gone, 20)
            }
            _ => ladder.on_order_gone(orders[0].cloid, 20),
        };
        let (tp, .., sz, _, _, _) = single_place(&sent);
        assert_eq!(sz, d("0.05"), "way {way}");
        say(&mut ladder, tp, rate_limited(), 30);
        let again = ticks(&mut ladder, 50, 12_000);
        assert_eq!(places(&again), 1, "way {way}: {again:?}");
    }
}
