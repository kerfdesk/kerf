// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A copied close that could not be sent is owed until the follower no longer holds what its
//! leader closed, whatever happens meanwhile; and the day's figure counts a loss once while the
//! account snapshot is behind the fills.

use super::tests::{close_on_its_way, d, desk_holding, desk_with_book, limited, main_dex, stamped};
use super::tests::{held, stream_fill};
use super::*;

const COIN: &str = "SOAK2";
const LEADER: &str = "0x00000000000000000000000000000000000000aa";

/// A LIVE desk of `position`, of which the copy opened `copied`; its fills from before are read.
fn follower(position: &str, copied: &str) -> Core {
    let mut core = desk_with_book(&[(COIN, position)]);
    core.copied_before_done();
    core.copied_fill(COIN, LEADER, d(copied), Some(Decimal::ZERO), 500);
    core.copied_save();
    core
}

/// The leader's copied close of `sz`, sent at 1 s and not answered yet.
fn closing(core: &mut Core, req_id: u64, sz: &str) -> Cloid {
    let cloid = close_on_its_way(core, req_id, COIN, sz);
    let order = core.copy_book.unsettled.get_mut(&req_id).unwrap();
    order.why.leader = Some(LEADER.into());
    core.copied_save();
    cloid
}

fn refused(kind: RejectKind, message: &str) -> ExecResult {
    ExecResult::Rejected {
        kind,
        message: message.into(),
    }
}

/// Every close on its way is refused for the rate limit, second after second.
fn refuse_all(core: &mut Core, from: u64, to: u64) {
    let mut now = from;
    while now <= to {
        core.copy_tick(now);
        let sent: Vec<u64> = core.copy_book.unsettled.keys().copied().collect();
        for id in sent {
            core.copy_order_answered(id, &limited("HTTP 429: rate limited"), now + 100);
        }
        now += 1_000;
    }
}

fn alarms(core: &Core) -> Vec<String> {
    let said = core.alerts.iter().map(|a| a.message.clone());
    said.filter(|m| m.starts_with("COPY: a close of "))
        .collect()
}

/// Sizes of the closes on their way.
fn on_way(core: &Core) -> Vec<Decimal> {
    let on_way = core.copy_book.unsettled.values();
    on_way.filter(|u| u.reduce_only).map(|u| u.sz).collect()
}

/// The leader closed and the exchange refuses the follower's close for ten minutes. The debt is
/// kept, the person is told, and the close goes when the exchange takes it again.
#[test]
fn a_close_refused_past_its_deadline_is_kept_and_sent_when_the_exchange_takes_it() {
    let mut core = follower("1", "1");
    closing(&mut core, 7, "1");
    core.copy_order_answered(7, &limited("HTTP 429: rate limited"), 2_000);
    refuse_all(&mut core, 3_000, 600_000);
    let said = alarms(&core);
    assert!(!said.is_empty(), "the person is told");
    assert_eq!(core.copy_book.debt(COIN).map(|o| o.sz), Some(d("1")));
    core.copy_tick(700_000);
    assert_eq!(on_way(&core), [d("1")], "sent again, all of it");
}

/// A refusal for any other reason (margin, a halted market, a builder of the exchange) is no end
/// of the close either.
#[test]
fn a_copied_close_refused_for_any_reason_is_still_owed() {
    for (kind, message) in [
        (RejectKind::Other, "Trading is halted."),
        (RejectKind::Blocked, "blocked"),
        (RejectKind::Margin, "Insufficient margin to place order."),
        (
            RejectKind::MinNotional,
            "Order must have minimum value of $10.",
        ),
    ] {
        let mut core = follower("1", "1");
        closing(&mut core, 7, "1");
        core.copy_order_answered(7, &refused(kind, message), 2_000);
        assert_eq!(
            core.copy_book.debt(COIN).map(|o| o.sz),
            Some(d("1")),
            "{message}"
        );
        core.copy_tick(20_000);
        assert_eq!(on_way(&core), [d("1")], "{message}");
    }
}

/// KERF is closed while a close is owed: the next start owes it still.
#[test]
fn a_close_owed_when_kerf_is_closed_is_sent_by_the_next_start() {
    let mut before = follower("1", "1");
    closing(&mut before, 7, "1");
    before.copy_order_answered(7, &limited("HTTP 429: rate limited"), 2_000);
    let mut after = desk_with_book(&[(COIN, "1")]);
    after.standing = std::mem::take(&mut before.standing);
    after.copied_restore();
    let now = now_ms();
    after.copy_tick(now);
    assert!(
        on_way(&after).is_empty(),
        "not before the trades made meanwhile are read"
    );
    after.copied_while_away(Vec::new());
    after.copied_before_done();
    after.on_ws(WsEvent::Book(super::super::synthetic_book(COIN, 24.6, now)));
    after.copy_tick(now + 1_000);
    assert_eq!(on_way(&after), [d("1")]);
}

/// The leader turns its position over while the follower may open nothing (a losing trade of its
/// person's has locked the Tilt Guard): the part that closes goes all the same.
#[tokio::test]
async fn a_turn_of_the_leader_closes_though_nothing_may_open() {
    let (mut core, mut rx, _ui) = super::super::offline_core(8);
    let guard = hl_engines::tilt::TiltConfig {
        mode: hl_engines::tilt::TiltMode::Hard,
        max_consecutive_losses: Some(1),
        ..Default::default()
    };
    core.on_api(ApiRequest::TiltConfig(guard)).unwrap();
    let mut trade = |core: &mut Core, coin: &str, px: f64, sizes: (bool, f64, f64), copied| {
        let book = super::super::synthetic_book(coin, px, now_ms());
        core.on_ws(WsEvent::Book(book));
        let (is_buy, reduce_sz, open_sz) = sizes;
        let order = CopyOrderParams {
            coin: coin.into(),
            is_buy,
            reduce_sz,
            open_sz,
            slippage_bps: 100.0,
            max_order_usd: None,
            max_position_usd: None,
            source: "test".into(),
        };
        let answer = if copied {
            let follow = FollowOrder {
                order,
                leader: LEADER.into(),
                part: if reduce_sz > 0.0 { 1.0 } else { 0.0 },
            };
            core.copy_follow(&follow, now_ms(), false)
        } else {
            core.copy_order(&order, now_ms(), false)
        };
        super::super::pump(core, &mut rx);
        answer
    };
    trade(&mut core, COIN, 24.6, (true, 0.0, 2.0), true).unwrap();
    assert_eq!(core.position_of(COIN), d("2"));
    trade(&mut core, "SOAK0", 10.0, (true, 0.0, 5.0), false).unwrap();
    trade(&mut core, "SOAK0", 9.0, (false, 5.0, 0.0), false).unwrap();
    let locked = trade(&mut core, "SOAK0", 9.0, (true, 0.0, 5.0), false);
    assert!(locked.unwrap_err().starts_with("Tilt Guard:"));
    let _ = trade(&mut core, COIN, 24.6, (false, 2.0, 2.0), true);
    assert_eq!(core.position_of(COIN), Decimal::ZERO);
}

/// The debt of `sz` that the exchange turned down once, a second after the leader closed.
fn owing(core: &mut Core, sz: &str) {
    closing(core, 7, sz);
    core.copy_order_answered(7, &limited("HTTP 429: rate limited"), 2_000);
    assert_eq!(owed(core), Some(d(sz)));
}

fn owed(core: &Core) -> Option<Decimal> {
    core.copy_book.debt(COIN).map(|owed| owed.sz)
}

/// A fill that is on the stream and in the next read of the account.
fn filled(core: &mut Core, start: &str, size: &str, at: u64, cloid: Option<Cloid>) {
    let size = d(size);
    let sz = size.abs().to_string();
    let fill = stream_fill(COIN, size.is_sign_positive(), &sz, at, cloid);
    core.incoming_start_position = Some(d(start));
    core.copy_note_fill(&fill);
    core.incoming_start_position = None;
    let after = d(start) + size;
    core.live_positions = vec![held(COIN, &after.to_string())];
    core.copy_note_state(&main_dex(), &stamped(at + 3_000), at + 3_000);
}

/// The person is told at the deadline and every ten minutes after it, not at every try; past the
/// deadline a try is made every 30 s.
#[test]
fn a_late_close_is_tried_slowly_and_said_now_and_then() {
    let mut core = follower("1", "1");
    owing(&mut core, "1");
    let mut tries = Vec::new();
    for now in (3_000..1_300_000).step_by(1_000) {
        core.copy_tick(now);
        let sent: Vec<u64> = core.copy_book.unsettled.keys().copied().collect();
        for id in sent {
            tries.push(now);
            let quiet = core.copy_order_answered(id, &limited("HTTP 429"), now + 100);
            assert_eq!(quiet, now >= 61_000, "a late one is not said try by try");
        }
    }
    let said = alarms(&core);
    assert_eq!(said.len(), 3, "{said:?}");
    let first = said.iter().any(|m| m.contains("could not be sent in 60 s"));
    assert!(first && said.iter().all(|m| m.contains("KERF goes on trying")));
    assert!(
        said.iter()
            .any(|m| m.contains("could not be sent in 21 min")),
        "{said:?}"
    );
    let late: Vec<u64> = tries.into_iter().filter(|at| *at > 61_000).collect();
    assert!(late.windows(2).all(|w| w[1] - w[0] >= 30_000), "{late:?}");
    assert!(late.len() >= 35, "{}", late.len());
}

/// The leader opened again on the same side before the close was made: only what it closed goes.
#[test]
fn a_close_owed_does_not_take_what_the_leader_opened_after_it() {
    let mut core = follower("1", "1");
    owing(&mut core, "1");
    core.copied_fill(COIN, LEADER, d("2"), Some(d("1")), 5_000);
    core.live_positions = vec![held(COIN, "3")];
    core.copied_save();
    core.copy_tick(100_000);
    assert_eq!(on_way(&core), [d("1")]);
    assert_eq!(owed(&core), None);
}

/// The copy was turned to the other side: the old close has nothing left to close.
#[test]
fn a_close_owed_ends_when_the_copy_is_on_the_other_side() {
    let mut core = follower("1", "1");
    owing(&mut core, "1");
    core.copied_fill(COIN, LEADER, d("-3"), Some(d("1")), 5_000);
    core.copied_save();
    assert_eq!(owed(&core), None);
}

/// The person closed the position by hand: nothing is owed, nothing is said, and what the leader
/// opens next stays.
#[test]
fn a_close_by_hand_ends_the_debt() {
    let mut core = follower("1", "1");
    owing(&mut core, "1");
    filled(&mut core, "1", "-1", 5_000, None);
    assert_eq!(owed(&core), None);
    core.copied_fill(COIN, LEADER, d("1"), Some(Decimal::ZERO), 9_000);
    core.live_positions = vec![held(COIN, "1")];
    core.copied_save();
    core.copy_tick(200_000);
    assert!(on_way(&core).is_empty());
    assert!(alarms(&core).is_empty());

    // and a part of it by hand: the rest is owed
    let mut core = follower("1", "1");
    owing(&mut core, "1");
    filled(&mut core, "1", "-0.4", 5_000, None);
    assert_eq!(owed(&core), Some(d("0.6")));
}

/// The person holds more on the market, before the copy or added after it: that stays.
#[test]
fn a_close_owed_leaves_what_the_person_opened() {
    let mut core = follower("5", "1");
    owing(&mut core, "1");
    filled(&mut core, "5", "2", 5_000, None);
    core.copy_tick(100_000);
    assert_eq!(on_way(&core), [d("1")]);
    let (id, cloid) = {
        let (id, u) = core.copy_book.unsettled.iter().next().unwrap();
        (*id, u.cloid)
    };
    let taken = ExecResult::Filled {
        total_sz: d("1"),
        avg_px: d("24.6"),
        oid: 1,
    };
    core.copy_order_answered(id, &taken, 100_100);
    filled(&mut core, "7", "-1", 100_100, Some(cloid));
    core.copy_tick(900_000);
    assert_eq!((on_way(&core).len(), owed(&core)), (0, None));
    assert_eq!(core.position_of(COIN), d("6"));
}

/// The leader closed a part, and the market takes the follower's late close in parts.
#[test]
fn a_late_close_taken_in_part_is_owed_for_the_rest() {
    let mut core = follower("4", "4");
    owing(&mut core, "2");
    core.copy_tick(100_000);
    assert_eq!(on_way(&core), [d("2")], "a half, as the leader closed");
    let (id, cloid) = {
        let (id, u) = core.copy_book.unsettled.iter().next().unwrap();
        (*id, u.cloid)
    };
    let taken = ExecResult::Filled {
        total_sz: d("0.5"),
        avg_px: d("24.6"),
        oid: 1,
    };
    core.copy_order_answered(id, &taken, 100_100);
    assert_eq!(owed(&core), Some(d("1.5")));
    filled(&mut core, "4", "-0.5", 100_100, Some(cloid));
    assert_eq!(owed(&core), Some(d("1.5")));
    core.copy_tick(200_000);
    assert_eq!(on_way(&core), [d("1.5")]);
}

/// Less than $10 left to close goes with the next close, as any small one does.
#[test]
fn a_small_rest_waits_for_the_next_close() {
    let mut core = follower("1", "1");
    owing(&mut core, "0.1");
    core.copy_tick(100_000);
    assert_eq!((on_way(&core).len(), owed(&core)), (0, None));
    assert_eq!(core.copied_too_small(COIN), d("0.1"));
}

/// The answer to a close was lost, and nothing says what became of it: the person is told.
#[test]
fn a_close_nobody_can_say_anything_of_is_said() {
    let mut core = follower("1", "1");
    closing(&mut core, 7, "1");
    for now in (2_000..500_000).step_by(1_000) {
        core.copy_tick(now);
    }
    let said = alarms(&core);
    assert_eq!(said.len(), 1, "{said:?}");
    assert!(said[0].contains("its answer was lost"), "{said:?}");
    assert_eq!(on_way(&core), [d("1")], "not sent twice");
}

/// KERF is closed with a close on its way: what filled of it meanwhile is not closed again, the
/// rest is.
#[test]
fn a_close_on_its_way_when_kerf_is_closed_is_made_once() {
    for (while_away, rest) in [
        (None, Some("1")),
        (Some("0.4"), Some("0.6")),
        (Some("1"), None),
    ] {
        let mut before = follower("1", "1");
        let cloid = closing(&mut before, 7, "1");
        let after_it = Decimal::ONE - while_away.map_or(Decimal::ZERO, d);
        let mut after = desk_with_book(&[(COIN, &after_it.to_string())]);
        after.standing = std::mem::take(&mut before.standing);
        let fills = while_away.map(|sz| AwayFill {
            tid: 77,
            time: 1_500,
            coin: COIN.into(),
            start: Some(Decimal::ONE),
            size: -d(sz),
            cloid: Some(cloid.to_hex()),
        });
        after.copied_while_away(fills.into_iter().collect());
        after.copied_before_done();
        assert_eq!(owed(&after), rest.map(d), "{while_away:?}");
        let now = now_ms();
        after.on_ws(WsEvent::Book(super::super::synthetic_book(COIN, 24.6, now)));
        after.copy_tick(now + 1_000);
        assert_eq!(on_way(&after), rest.map(d).into_iter().collect::<Vec<_>>());
    }
}

/// The trades made while KERF was closed cannot be read: whose the position is nobody can say, so
/// nothing is closed by itself, and the person is told what was still to be closed.
#[test]
fn a_close_owed_is_left_to_the_person_when_the_time_between_is_unknown() {
    let mut before = follower("1", "1");
    owing(&mut before, "1");
    let mut after = desk_with_book(&[(COIN, "1")]);
    after.standing = std::mem::take(&mut before.standing);
    after.copied_unread();
    after.copy_tick(now_ms() + 1_000);
    assert!(on_way(&after).is_empty());
    assert_eq!(owed(&after), None);
    let told = |a: &AlertView| a.message.contains("close it by hand");
    assert!(after.alerts.iter().any(told));
}

/// The day's figure of a LIVE desk whose snapshot of the account shows `position` with `upnl`.
struct Day(Core);

impl Day {
    fn new(position: &str, upnl: f64) -> Day {
        let mut day = Day(desk_holding(&[]));
        day.read(position, upnl, 1);
        day
    }

    /// A read of the account, stamped `at` by the exchange.
    fn read(&mut self, position: &str, upnl: f64, at: u64) {
        self.0.live_positions = vec![PositionView {
            upnl: Some(upnl),
            ..held(COIN, position)
        }];
        self.0.copy_note_state(&main_dex(), &stamped(at), at);
    }

    /// A fill of `size` (negative: a sale) at `at`, from the position `start`.
    fn fill(&mut self, start: &str, size: &str, at: u64, realized: f64) {
        let size = d(size);
        let buy = size.is_sign_positive();
        let mut fill = stream_fill(COIN, buy, &size.abs().to_string(), at, None);
        fill.tid = at * 10 + start.trim_start_matches('-').parse::<u64>().unwrap();
        self.0.incoming_start_position = Some(d(start));
        self.0.day_ledger_fill(&fill, Some(realized), at);
        self.0.copy_note_fill(&fill);
    }

    fn total(&mut self) -> f64 {
        let total = self.0.day_pnl_view(9_000)["total_usd"].as_f64().unwrap();
        (total * 1e6).round() / 1e6
    }
}

/// A closing fill is in the day's figure the moment it is on the stream; the snapshot shows the
/// position, and its loss, for up to a few seconds more. The loss is counted once.
#[test]
fn a_loss_closed_before_the_next_account_read_is_counted_once() {
    let mut day = Day::new("4", -40.0);
    assert_eq!(day.total(), -40.0);
    day.fill("4", "-1", 5_000, -10.0);
    assert_eq!(day.total(), -40.0, "a quarter closed: 10 made, 30 open");
    day.fill("3", "-3", 6_000, -30.0);
    assert_eq!(day.total(), -40.0, "all closed");
    day.0.live_positions.clear();
    day.0.copy_note_state(&main_dex(), &stamped(7_000), 7_000);
    assert_eq!(day.total(), -40.0, "and so when the account is read");
}

/// What is left open keeps counting, as its loss grows and whatever the account does next: the
/// limit is not late.
#[test]
fn the_loss_of_what_is_left_open_goes_on_counting() {
    // a read between two fills has the first of them
    let mut day = Day::new("4", -40.0);
    day.fill("4", "-1", 5_000, -10.0);
    day.read("3", -45.0, 5_500);
    assert_eq!(day.total(), -55.0);
    day.fill("3", "-1", 6_000, -15.0);
    assert_eq!(day.total(), -55.0);
    // a node that is behind shows the position of before both, with the loss of now
    day.read("4", -60.0, 6_100);
    assert_eq!(day.total(), -55.0, "25 made, half of 60 open");
    day.read("2", -30.0, 6_200);
    assert_eq!(day.total(), -55.0);

    // added to after a close: what was open before the close is not back
    let mut day = Day::new("4", -40.0);
    day.fill("4", "-2", 5_000, -20.0);
    day.fill("2", "2", 5_100, 0.0);
    assert_eq!(day.total(), -40.0);

    // turned over: all of the old loss is made
    let mut day = Day::new("4", -40.0);
    day.fill("4", "-6", 5_000, -40.0);
    assert_eq!(day.total(), -40.0);

    // an addition closes nothing
    let mut day = Day::new("-4", -40.0);
    day.fill("-4", "-2", 5_000, 0.0);
    assert_eq!(day.total(), -40.0);
}

/// The fills of one order carry one time and may come in any order.
#[test]
fn the_fills_of_one_millisecond_count_once_in_any_order() {
    let fills = [("4", "-1", -10.0), ("3", "-1", -10.0), ("2", "-1", -10.0)];
    for order in [[0, 1, 2], [1, 0, 2], [2, 1, 0]] {
        let mut day = Day::new("4", -40.0);
        for at in order {
            let (start, size, realized) = fills[at];
            day.fill(start, size, 5_000, realized);
        }
        assert_eq!(day.total(), -40.0, "{order:?}");
    }
}

/// A copied open gets no answer, and its leader closes meanwhile. The exchange says that it did not
/// fill, from a node that is behind; then its fill comes. It is closed as its leader was.
#[test]
fn an_open_that_fills_after_the_word_that_it_did_not_is_closed_with_its_leader() {
    let mut core = desk_with_book(&[]);
    core.copied_before_done();
    let cloid = opening(&mut core, 7, true, "1");
    let why = core.copy_book.unsettled[&7].why.clone();
    core.owe_into(COIN, false, d("1"), &why, None);
    core.copy_order_answered(7, &refused(RejectKind::Transport, "no answer"), 2_000);
    assert_eq!(core.copy_book.debt(COIN).map(|o| o.sz), Some(d("1")));
    core.copy_word(&cloid, Decimal::ZERO);
    assert!(core.copy_book.owed.is_empty(), "nothing is held to close");
    for (tid, start) in [(1, "0"), (2, "0.4")] {
        core.incoming_start_position = Some(d(start));
        let sz = if tid == 1 { "0.4" } else { "0.6" };
        let mut fill = stream_fill(COIN, true, sz, 3_000, Some(cloid));
        fill.tid = tid;
        core.copy_note_fill(&fill);
    }
    assert_eq!(core.copied_szi(COIN), d("1"));
    assert_eq!(core.copy_book.debt(COIN).map(|o| o.sz), Some(d("1")));
}

/// The leader closes its position in two parts, each under $10 here. The first one is owed when the
/// second comes: they are made as one, and nothing of the copy stays.
#[test]
fn two_small_closes_of_the_whole_copy_are_made_as_one() {
    let mut core = follower("5", "0.7");
    let why = closing_why(&mut core);
    core.owe_into(COIN, false, d("0.35"), &why, None);
    let order = CopyOrderParams {
        coin: COIN.into(),
        is_buy: false,
        reduce_sz: 1.0,
        open_sz: 0.0,
        slippage_bps: 30.0,
        max_order_usd: None,
        max_position_usd: None,
        source: "test".into(),
    };
    let follow = FollowOrder {
        order,
        leader: LEADER.into(),
        part: 1.0,
    };
    core.copy_follow(&follow, 2_100, false).unwrap();
    core.copy_tick(20_000);
    assert_eq!(on_way(&core), vec![d("0.7")]);
    assert_eq!(owed(&core), None);
}

/// Why a copied close is made, as an order of the leader has it.
fn closing_why(core: &mut Core) -> CopyWhy {
    closing(core, 7, "1");
    core.copy_book.unsettled.remove(&7).unwrap().why
}

/// An order of a leader, on its way, that opens.
fn opening(core: &mut Core, req_id: u64, is_buy: bool, sz: &str) -> Cloid {
    let cloid = closing(core, req_id, sz);
    let order = core.copy_book.unsettled.get_mut(&req_id).unwrap();
    (order.is_buy, order.reduce_only) = (is_buy, false);
    cloid
}

fn all_filled(sz: &str) -> ExecResult {
    ExecResult::Filled {
        total_sz: d(sz),
        avg_px: d("24.6"),
        oid: 1,
    }
}

/// The person is short, and long after that a state shows the copy's short beside it, before its
/// fill is told. Then a node that is behind shows the person's alone. It is not taken for the
/// copy's, or the leader's next buy would close it.
#[test]
fn an_old_state_does_not_let_a_copy_close_the_persons_own() {
    let mut core = desk_with_book(&[]);
    core.copied_before_done();
    filled(&mut core, "0", "-1", 1_000, None);
    opening(&mut core, 7, false, "1");
    core.copy_order_answered(7, &all_filled("1"), 69_000);
    for (position, at) in [("-2", 70_000), ("-1", 72_000)] {
        core.live_positions = vec![held(COIN, position)];
        core.copy_note_state(&main_dex(), &stamped(at), at);
        assert_eq!(core.copied_szi(COIN), d("-1"));
        let (position, _) = core.copy_view(COIN);
        assert_eq!(position, d("-2"));
        assert!(core.copied_against(COIN, LEADER, true, position));
    }
}

/// Four fills of one millisecond go down and come back, so their order cannot be told. An open
/// beside them is then shown by a state: all it filled is the copy's, nothing the person's.
#[test]
fn an_open_shown_after_fills_of_an_unknown_order_is_all_the_copys() {
    let mut core = follower("-1.5", "-1.5");
    let down = opening(&mut core, 7, false, "1");
    let up = opening(&mut core, 8, true, "1");
    opening(&mut core, 9, true, "3.5");
    let fills = [
        ("-1.5", false, down),
        ("-2", false, down),
        ("-2.5", true, up),
        ("-2", true, up),
    ];
    for (tid, (start, is_buy, cloid)) in (1..).zip(fills) {
        let mut fill = stream_fill(COIN, is_buy, "0.5", 5_000, Some(cloid));
        fill.tid = tid;
        core.incoming_start_position = Some(d(start));
        core.copy_note_fill(&fill);
    }
    core.incoming_start_position = None;
    core.copy_order_answered(9, &all_filled("3.5"), 5_100);
    core.live_positions = vec![held(COIN, "2")];
    core.copy_note_state(&main_dex(), &stamped(8_000), 8_000);
    assert_eq!(core.copied_szi(COIN), d("2"));
}
