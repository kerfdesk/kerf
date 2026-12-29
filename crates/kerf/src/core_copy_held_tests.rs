// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What copying holds beside the person's own: the counting itself, a restart in the middle, a
//! close the market takes in parts, and a random walk of a leader, two balances and a hand.

use super::super::super::{offline_core, pump, synthetic_book};
use super::*;
use crate::desks::{plan_order, CopyBatch, CopyConfig, Follower, Sizing};

const COIN: &str = "SOAK2";
const LEADER: &str = "0x00000000000000000000000000000000000000aa";
const MID: f64 = 24.6;

fn d(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

/// The two parts of one position. A fill takes from its own actor's part first when it goes
/// against the position, then from the other's; what is left opens for the actor.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Parts {
    own: Decimal,
    copy: Decimal,
}

impl Parts {
    fn fill(self, by_copy: bool, mut left: Decimal) -> Parts {
        let (mut mine, mut other) = if by_copy {
            (self.copy, self.own)
        } else {
            (self.own, self.copy)
        };
        for part in [&mut mine, &mut other] {
            if opposite(*part, left) {
                let taken = toward(left, part.abs().min(left.abs()));
                *part += taken;
                left -= taken;
            }
        }
        mine += left;
        if by_copy {
            Parts {
                own: other,
                copy: mine,
            }
        } else {
            Parts {
                own: mine,
                copy: other,
            }
        }
    }

    fn position(self) -> Decimal {
        self.own + self.copy
    }
}

#[test]
fn a_copied_fill_closes_before_it_opens() {
    let after = |held: &str, fill: &str, start: &str| {
        after_copied(d(held), d(fill), Some(d(start)))
            .normalize()
            .to_string()
    };
    assert_eq!(after("0", "2", "0"), "2");
    assert_eq!(after("2", "1", "5"), "3", "added beside 3 of its own");
    assert_eq!(after("2", "-1", "5"), "1");
    assert_eq!(after("2", "-2", "5"), "0", "the person's 3 stay");
    assert_eq!(after("0", "2", "-1"), "1", "the person's short went first");
    assert_eq!(after("0", "1", "-3"), "0");
    assert_eq!(after("2", "-3", "2"), "-1", "a turn of the leader");
    assert_eq!(after("1", "-4", "3"), "-1", "through both parts");
    assert_eq!(within(d("2"), d("5")), d("2"));
    assert_eq!(within(d("2"), d("1.5")), d("1.5"));
    assert_eq!(within(d("2"), d("-1")), Decimal::ZERO);
    assert_eq!(within(d("-2"), Decimal::ZERO), Decimal::ZERO);
}

fn follow(is_buy: bool, part: f64, open: f64) -> FollowOrder {
    FollowOrder {
        order: CopyOrderParams {
            coin: COIN.into(),
            is_buy,
            reduce_sz: 0.0,
            open_sz: open,
            slippage_bps: 100.0,
            max_order_usd: None,
            max_position_usd: None,
            source: "test".into(),
        },
        leader: LEADER.into(),
        part,
    }
}

type Desk = (
    Core,
    tokio::sync::mpsc::UnboundedReceiver<super::super::super::CoreMsg>,
);

fn paper() -> Desk {
    let (core, rx, _ui) = offline_core(8);
    let mut desk = (core, rx);
    book(&mut desk);
    desk
}

fn book(desk: &mut Desk) {
    desk.0
        .on_ws(WsEvent::Book(synthetic_book(COIN, MID, now_ms())));
}

/// The fills of what was sent, and every retry of a close that is still owed.
fn settle(desk: &mut Desk) {
    pump(&mut desk.0, &mut desk.1);
    for _ in 0..40 {
        let Some(owed) = desk.0.copy_book.debt_mut(COIN) else {
            return;
        };
        owed.not_before_ms = 0;
        desk.0.copy_book.checked_ms = 0;
        book(desk);
        desk.0.copy_tick(now_ms());
        pump(&mut desk.0, &mut desk.1);
    }
    panic!("still owed: {:?}", desk.0.copy_book.owed);
}

/// The person opens (or turns) by hand: a plain order, of no copy.
fn by_hand(desk: &mut Desk, is_buy: bool, size: f64) {
    let _ = desk
        .0
        .copy_order(&follow(is_buy, 0.0, size).order, now_ms(), false);
    settle(desk);
}

#[tokio::test]
async fn the_persons_part_stays_and_the_copys_part_goes_whole() {
    let mut desk = paper();
    by_hand(&mut desk, true, 3.0);
    let _ = desk.0.copy_follow(&follow(true, 0.0, 2.0), now_ms(), false);
    settle(&mut desk);
    assert_eq!(desk.0.position_of(COIN), d("5"));
    assert_eq!(desk.0.copied_szi(COIN), d("2"));
    // another leader's close is nothing to this copy
    let other = FollowOrder {
        leader: "0xbb".into(),
        ..follow(false, 1.0, 0.0)
    };
    let answer = desk.0.copy_follow(&other, now_ms(), false).unwrap();
    assert!(answer["sent"].as_array().unwrap().is_empty(), "{answer}");
    assert!(answer["skipped"].to_string().contains("not opened by"));
    // half, then all
    desk.0
        .copy_follow(&follow(false, 0.5, 0.0), now_ms(), false)
        .unwrap();
    settle(&mut desk);
    assert_eq!(desk.0.position_of(COIN), d("4"));
    desk.0
        .copy_follow(&follow(false, 1.0, 0.0), now_ms(), false)
        .unwrap();
    settle(&mut desk);
    assert_eq!(desk.0.position_of(COIN), d("3"), "the person's own");
    assert_eq!(desk.0.copied_szi(COIN), Decimal::ZERO);
}

/// The person is long and the leader turns short: the copy's long goes, and no short is opened,
/// which would close the person's position. It is open again once the person is out.
#[tokio::test]
async fn the_copy_opens_nothing_against_the_persons_own_position() {
    let mut desk = paper();
    by_hand(&mut desk, true, 3.0);
    for (held, order) in [
        ("3", follow(false, 0.0, 4.0)),
        ("5", follow(true, 0.0, 2.0)),
        ("3", follow(false, 1.0, 4.0)),
    ] {
        let short = !order.order.is_buy;
        let preview = desk.0.copy_follow_preview(&order, now_ms()).unwrap();
        let answer = desk.0.copy_follow(&order, now_ms(), false).unwrap();
        settle(&mut desk);
        for said in [&preview, &answer] {
            let kept = said["skipped"]
                .to_string()
                .contains("of its own the other way");
            assert_eq!(kept, short, "{said}");
        }
        assert_eq!(desk.0.position_of(COIN), d(held));
    }
    by_hand(&mut desk, false, 3.0);
    assert_eq!(desk.0.position_of(COIN), Decimal::ZERO);
    desk.0
        .copy_follow(&follow(false, 0.0, 4.0), now_ms(), false)
        .unwrap();
    settle(&mut desk);
    assert_eq!(desk.0.position_of(COIN), d("-4"));
    assert_eq!(desk.0.copied_szi(COIN), d("-4"));
}

/// Two closes under $10 are not lost: they go with the next one.
#[tokio::test]
async fn closes_under_the_minimum_go_with_the_next_one() {
    let mut desk = paper();
    desk.0
        .copy_follow(&follow(true, 0.0, 2.0), now_ms(), false)
        .unwrap();
    settle(&mut desk);
    // the leader takes off a tenth of its first size, then another: $4.92 each
    let first = desk
        .0
        .copy_follow(&follow(false, 0.1, 0.0), now_ms(), false);
    assert!(first.unwrap()["skipped"].to_string().contains("under $10"));
    settle(&mut desk);
    let second = desk
        .0
        .copy_follow(&follow(false, 1.0 / 9.0, 0.0), now_ms(), false);
    assert!(second.unwrap()["skipped"].to_string().contains("under $10"));
    settle(&mut desk);
    assert_eq!(desk.0.position_of(COIN), d("2"));
    desk.0
        .copy_follow(&follow(false, 1.0 / 8.0, 0.0), now_ms(), false)
        .unwrap();
    settle(&mut desk);
    let left = to_f64(desk.0.position_of(COIN));
    assert!((left - 1.4).abs() < 0.03, "seven tenths of 2: {left}");
}

/// The market takes a close in parts: the rest is sent again until the copy holds nothing.
#[tokio::test]
async fn a_close_taken_in_part_is_sent_again() {
    let mut desk = paper();
    desk.0
        .copy_follow(&follow(true, 0.0, 2.0), now_ms(), false)
        .unwrap();
    settle(&mut desk);
    let mut close = follow(false, 1.0, 0.0);
    close.order.slippage_bps = 1.0;
    // nothing stands within 1 bps of a touch that has moved away
    desk.0.copy_follow(&close, now_ms(), false).unwrap();
    let sent: Vec<u64> = desk.0.copy_book.unsettled.keys().copied().collect();
    let part = ExecResult::Filled {
        oid: 1,
        total_sz: d("0.5"),
        avg_px: d("24.6"),
    };
    assert_eq!(sent.len(), 1);
    let order = desk.0.copy_book.unsettled[&sent[0]].clone();
    assert!(desk.0.copy_fell_short(&order, d("0.5"), now_ms()));
    let owed = desk.0.copy_book.debt(COIN).unwrap();
    assert_eq!((owed.sz, owed.why.shorts), (d("1.5"), 1));
    assert!(matches!(part, ExecResult::Filled { .. }));
    settle(&mut desk);
    assert_eq!(desk.0.position_of(COIN), Decimal::ZERO);
    assert_eq!(desk.0.copied_szi(COIN), Decimal::ZERO);
}

/// A fill the exchange lists; its id is its time and its place in the position.
fn away(time: u64, coin: &str, start: &str, size: &str, cloid: Option<&str>) -> AwayFill {
    AwayFill {
        tid: time * 100 + start.parse::<u64>().unwrap_or(99),
        time,
        coin: coin.into(),
        start: Some(d(start)),
        size: d(size),
        cloid: cloid.map(Into::into),
    }
}

/// KERF stops between a copied order and its fill (live). The fill is in the exchange's list on
/// connecting: it is the copy's, whole or the part that was not counted yet, and nobody else's is.
#[tokio::test]
async fn a_copy_filled_while_kerf_was_closed_is_the_copys() {
    for (seen, held) in [("0", "5"), ("2", "5")] {
        let (mut before, _rx, _ui) = offline_core(8);
        before.exec_mode = ExecMode::Live;
        let why = CopyWhy {
            slippage_bps: 30.0,
            source: "test".into(),
            since_ms: 1_000,
            wanted_ms: 1_000,
            refusals: 0,
            leader: Some(LEADER.into()),
            shorts: 0,
            said_ms: 0,
        };
        before.copy_place(COIN, 2, true, d("25"), d("5"), false, 0, 1_000, &why);
        let cloid = before.copy_book.unsettled.values().next().unwrap().cloid;
        if seen != "0" {
            before.incoming_start_position = Some(d("1"));
            before.copy_note_fill(&Fill {
                coin: COIN.into(),
                oid: 1,
                cloid: Some(cloid),
                tid: 1_500 * 100 + 1,
                px: d("24.6"),
                sz: d(seen),
                is_buy: true,
                fee: None,
                builder_fee: None,
                fee_base: None,
                crossed: true,
                time_ms: 1_500,
            });
        }
        assert_eq!(before.copied_szi(COIN), d(seen));

        let (mut after, _rx, _ui) = offline_core(8);
        after.exec_mode = ExecMode::Live;
        after.standing = std::mem::take(&mut before.standing);
        let hex = cloid.to_hex();
        after.copied_while_away(vec![
            away(1_600, COIN, "3", "3", Some(&hex)),
            away(1_500, COIN, "1", "2", Some(&hex)),
            away(1_700, COIN, "6", "1", None),
        ]);
        assert_eq!(after.copied_szi(COIN), d(held), "{seen} seen before");
        assert_eq!(after.copied_closable(COIN, LEADER, false), d(held));
        after.copied_before_done();
        // it is known once: the next start asks nothing of it
        let (mut again, _rx, _ui) = offline_core(8);
        again.exec_mode = ExecMode::Live;
        again.standing = std::mem::take(&mut after.standing);
        again.copied_while_away(vec![away(1_600, COIN, "3", "3", Some(&hex))]);
        assert_eq!(again.copied_szi(COIN), d(held));
    }
}

/// The desk changes its account or its mode between a copied order and its fill (live): the fill
/// is no history then, it is routed as any of this session, in the list or a moment after it. It
/// is the copy's.
#[tokio::test]
async fn a_copy_filled_as_the_desk_changed_its_account_is_the_copys() {
    for listed in [true, false] {
        let (mut core, _rx, _ui) = offline_core(8);
        core.exec_mode = ExecMode::Live;
        let cloid = hl_engines::make_cloid(9, 0, 1);
        let sent = Sent {
            cloid: cloid.to_hex(),
            coin: COIN.into(),
            leader: LEADER.into(),
            tids: Vec::new(),
            at_ms: 0,
        };
        core.standing.set(SENT, &vec![sent]).unwrap();
        let fill: UserFill = serde_json::from_value(json!({
            "coin": COIN, "px": "24.6", "sz": "1", "side": "B", "time": core.started_ms + 5,
            "oid": 1, "tid": 1, "crossed": true, "fee": "0", "startPosition": "0",
            "cloid": cloid.to_hex(),
        }))
        .unwrap();
        core.on_ws(WsEvent::UserFills {
            is_snapshot: true,
            fills: if listed {
                vec![fill.clone()]
            } else {
                Vec::new()
            },
        });
        if !listed {
            core.on_ws(WsEvent::UserFills {
                is_snapshot: false,
                fills: vec![fill],
            });
        }
        assert_eq!(core.copied_szi(COIN), d("1"), "listed {listed}");
        let kept: Option<Vec<Sent>> = core.standing.get(SENT);
        assert_eq!(
            kept.unwrap_or_default(),
            vec![],
            "nothing is left in the file"
        );
    }
}

/// Every fill of a copied order from before is counted once (live). The exchange lists the fills
/// again after every break of the connection, a fill comes in the list and on the stream in any
/// order, and the fills of one order carry one time, so that a part counted before KERF was closed
/// is told by its id alone.
#[tokio::test]
async fn a_copy_from_before_is_counted_once_however_often_it_is_told() {
    let cloid = hl_engines::make_cloid(9, 0, 1).to_hex();
    // (what is told, in turn: true is the list, false the stream; the ids counted before)
    let both = [11, 12];
    for (what, told, known, held) in [
        (
            "two lists",
            vec![(true, &both[..]), (true, &both[..])],
            vec![],
            "5",
        ),
        (
            "a list, then the stream",
            vec![(true, &both[..]), (false, &both[..])],
            vec![],
            "5",
        ),
        (
            "the stream, then a list",
            vec![(false, &both[..]), (true, &both[..]), (true, &both[..])],
            vec![],
            "5",
        ),
        (
            "a list with one of them, a list with both",
            vec![(true, &both[..1]), (true, &both[..]), (true, &both[..])],
            vec![],
            "5",
        ),
        ("one was counted", vec![(true, &both[..]); 2], vec![11], "3"),
        ("the other was", vec![(true, &both[..]); 2], vec![12], "2"),
    ] {
        // the fills are older than the session, or made as it began; the list has the newest first
        for (age, newest_first) in [(60_000, false), (60_000, true), (0, false), (0, true)] {
            let (mut core, _rx, _ui) = offline_core(8);
            core.exec_mode = ExecMode::Live;
            let sent = Sent {
                cloid: cloid.clone(),
                coin: COIN.into(),
                leader: LEADER.into(),
                tids: known.clone(),
                at_ms: 0,
            };
            core.standing.set(SENT, &vec![sent]).unwrap();
            let time = core.started_ms - age;
            for (is_snapshot, tids) in &told {
                let mut fills: Vec<UserFill> = tids
                    .iter()
                    .map(|tid| {
                        let (sz, start) = if *tid == 11 { ("2", "5") } else { ("3", "7") };
                        serde_json::from_value(json!({
                            "coin": COIN, "px": "24.6", "sz": sz, "side": "B", "time": time,
                            "oid": 1, "tid": tid, "crossed": true, "fee": "0",
                            "startPosition": start, "cloid": cloid.clone(),
                        }))
                        .unwrap()
                    })
                    .collect();
                if newest_first {
                    fills.reverse();
                }
                core.on_ws(WsEvent::UserFills {
                    is_snapshot: *is_snapshot,
                    fills,
                });
            }
            let case = format!("{what}, {age} ms old, newest first {newest_first}");
            assert_eq!(core.copied_szi(COIN), d(held), "{case}");
        }
    }
}

/// The ids of the fills that are counted go to the file with the order.
#[tokio::test]
async fn the_file_names_the_fills_that_are_counted() {
    let (mut core, _rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let sent = Sent {
        cloid: hl_engines::make_cloid(9, 0, 1).to_hex(),
        coin: COIN.into(),
        leader: LEADER.into(),
        tids: vec![7],
        at_ms: 0,
    };
    core.standing.set(SENT, &vec![sent.clone()]).unwrap();
    // one more comes on the stream before the exchange has listed anything
    let fill = serde_json::from_value(json!({
        "coin": COIN, "px": "24.6", "sz": "1", "side": "B", "time": core.started_ms + 5,
        "oid": 1, "tid": 8, "crossed": true, "fee": "0", "startPosition": "0",
        "cloid": sent.cloid,
    }));
    core.on_ws(WsEvent::UserFills {
        is_snapshot: false,
        fills: vec![fill.unwrap()],
    });
    let kept: Vec<Sent> = core.standing.get(SENT).unwrap();
    assert_eq!(kept[0].tids, vec![7, 8]);
}

/// KERF is killed at any moment of a copy's life (live): the file is then one of the states it was
/// given, and the exchange lists every fill on the next connecting. Whatever state it is, each
/// fill is counted once: what is held, and the person's own, are as if KERF had never stopped.
#[tokio::test]
async fn killed_at_any_moment_a_copy_counts_each_fill_once() {
    let why = CopyWhy {
        slippage_bps: 30.0,
        source: "test".into(),
        since_ms: 1_000,
        wanted_ms: 1_000,
        refusals: 0,
        leader: Some(LEADER.into()),
        shorts: 0,
        said_ms: 0,
    };
    let (mut core, _rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    core.standing.keep_states();
    let began = core.started_ms;
    // (the copy's order: opens or closes; size; its fills, two of them of one millisecond)
    let orders = [
        (true, "5", vec![(11, "1", "2", 10), (12, "3", "3", 10)]),
        (false, "2", vec![(21, "6", "1", 20), (22, "5", "1", 30)]),
        (true, "4", vec![(31, "4", "1", 40), (32, "5", "3", 40)]),
    ];
    let mut told: Vec<UserFill> = Vec::new();
    // each step: how many states there are after it, how many fills it has counted, and how many
    // there are once its order is through
    let mut steps = Vec::new();
    for (is_buy, size, fills) in orders {
        core.copy_place(COIN, 2, is_buy, d("25"), d(size), !is_buy, 0, began, &why);
        let on_way: Vec<_> = core.copy_book.unsettled.values().collect();
        assert_eq!(on_way.len(), 1, "the order before it is through");
        let cloid = on_way[0].cloid.to_hex();
        let through = told.len() + fills.len();
        steps.push((core.standing.states().len(), told.len(), through));
        for (tid, start, sz, after) in fills {
            let fill: UserFill = serde_json::from_value(json!({
                "coin": COIN, "px": "24.6", "sz": sz, "side": if is_buy { "B" } else { "A" },
                "time": began + after, "oid": tid, "tid": tid, "crossed": true, "fee": "0",
                "startPosition": start, "cloid": cloid,
            }))
            .unwrap();
            told.push(fill.clone());
            core.on_ws(WsEvent::UserFills {
                is_snapshot: false,
                fills: vec![fill],
            });
            steps.push((core.standing.states().len(), told.len(), through));
        }
    }
    assert_eq!(core.copied_szi(COIN), d("7"));
    let states = core.standing.states().to_vec();
    assert!(states.len() >= 9, "each order and each fill is saved");

    for (i, state) in states.iter().enumerate() {
        let (_, counted, through) = *steps.iter().find(|(len, ..)| *len > i).unwrap();
        // the order may have filled further before KERF is back
        for there in counted..=through {
            let mut list = told[..there].to_vec();
            let held: Decimal = list
                .iter()
                .map(|fill| if fill.is_buy() { fill.sz } else { -fill.sz })
                .sum();
            for _ in 0..2 {
                list.reverse();
                let (mut next, _rx, _ui) = offline_core(8);
                next.exec_mode = ExecMode::Live;
                next.standing = crate::standing::StandingStore::of_state(state);
                next.started_ms = began + 60_000;
                for _ in 0..2 {
                    next.on_ws(WsEvent::UserFills {
                        is_snapshot: true,
                        fills: list.clone(),
                    });
                }
                assert_eq!(
                    next.copied_szi(COIN),
                    held,
                    "state {i}, {there} fills, the first of the list {}: {state:?}",
                    list.first().map_or(0, |fill| fill.tid),
                );
            }
        }
    }
}

/// A switch right after a copy (live), or the end of KERF: the next core, of the same account too,
/// finds in the file what the copy holds and the fills that are counted. The disk had refused
/// them a moment before, so they are there only when the old core sees to it.
#[tokio::test]
async fn a_switch_or_the_end_right_after_a_copy_leaves_it_in_the_file() {
    let why = CopyWhy {
        slippage_bps: 30.0,
        source: "test".into(),
        since_ms: 1_000,
        wanted_ms: 1_000,
        refusals: 0,
        leader: Some(LEADER.into()),
        shorts: 0,
        said_ms: 0,
    };
    for ends in [false, true] {
        let dir = std::env::temp_dir().join(format!("kerf-copies-{}", hl_core::random_hex(4)));
        let path = dir.join("kerf-standing.json");
        let open = || crate::standing::StandingStore::open(path.clone());
        let (mut core, _rx, _ui) = offline_core(8);
        core.exec_mode = ExecMode::Live;
        core.standing = open();
        core.copy_place(COIN, 2, true, d("25"), d("5"), false, 0, now_ms(), &why);
        let cloid = core.copy_book.unsettled.values().next().unwrap().cloid;
        let fill = serde_json::from_value(json!({
            "coin": COIN, "px": "24.6", "sz": "2", "side": "B", "time": core.started_ms + 5,
            "oid": 1, "tid": 8, "crossed": true, "fee": "0", "startPosition": "0",
            "cloid": cloid.to_hex(),
        }));
        core.on_ws(WsEvent::UserFills {
            is_snapshot: false,
            fills: vec![fill.unwrap()],
        });
        assert!(core.standing.flush().is_err(), "no folder yet");
        std::fs::create_dir_all(&dir).unwrap();
        // (the old core of a switch lives on while the new one starts)
        if ends {
            let (tx, rx) = mpsc::unbounded_channel();
            tx.send(CoreMsg::Shutdown).unwrap();
            core.run(rx).await;
        } else {
            core.on_api(ApiRequest::MuteUi(true)).unwrap();
        }
        let (mut next, _rx, _ui) = offline_core(8);
        next.exec_mode = ExecMode::Live;
        next.standing = open();
        next.copied_restore();
        assert_eq!(next.copied_szi(COIN), d("2"), "ends {ends}");
        assert_eq!(next.copy_book.held.before.len(), 1);
        assert_eq!(next.copy_book.held.before[0].tids, vec![8]);
        std::fs::remove_dir_all(&dir).ok();
    }
}

/// A restart in the middle of copying (live): what the copy holds is read back, and a position
/// closed by hand while KERF was closed is not the copy's any more.
#[tokio::test]
async fn a_restart_goes_on_from_what_the_copy_held() {
    let (mut before, _rx, _ui) = offline_core(8);
    before.exec_mode = ExecMode::Live;
    before.copied_fill(COIN, LEADER, d("2"), Some(d("1")), 1_000);
    before.copied_fill("SOAK0", LEADER, d("-4"), Some(Decimal::ZERO), 1_000);
    before.copied_save();
    let restart = |standing| {
        let (mut core, _rx, _ui) = offline_core(8);
        core.exec_mode = ExecMode::Live;
        core.standing = standing;
        core.copied_restore();
        core
    };
    let mut after = restart(std::mem::take(&mut before.standing));
    assert_eq!(after.copied_szi(COIN), d("2"));
    assert_eq!(after.copied_szi("SOAK0"), d("-4"));
    after.copied_while_away(vec![
        away(3_000, COIN, "0", "5", None),
        away(2_000, COIN, "3", "-3", None),
        away(500, "SOAK0", "0", "-4", None),
    ]);
    assert_eq!(after.copied_szi(COIN), Decimal::ZERO, "closed by hand");
    assert_eq!(after.copied_szi("SOAK0"), d("-4"), "an old fill");
    let again = restart(std::mem::take(&mut after.standing));
    assert_eq!(again.copied_szi(COIN), Decimal::ZERO);
    assert_eq!(again.copied_szi("SOAK0"), d("-4"));
}

/// Connecting (live): the exchange's list has a close by hand from while KERF was closed and a fill
/// of this session. In whatever order they stand, the close by hand is counted.
#[tokio::test]
async fn an_old_close_is_counted_beside_a_fill_of_this_session() {
    for newest_first in [false, true] {
        let (mut core, _rx, _ui) = offline_core(8);
        core.exec_mode = ExecMode::Live;
        let started = core.started_ms;
        core.copied_fill(COIN, LEADER, d("3"), Some(Decimal::ZERO), started - 60_000);
        let fill = |tid: u64, time: u64, side: &str, sz: &str, start: &str| {
            serde_json::from_value(json!({
                "coin": COIN, "px": "24.6", "sz": sz, "side": side, "time": time, "oid": tid,
                "tid": tid, "crossed": true, "fee": "0", "startPosition": start,
            }))
            .unwrap()
        };
        let mut fills = vec![
            fill(1, started - 30_000, "A", "2", "3"),
            fill(2, started + 1_000, "B", "4", "1"),
        ];
        if newest_first {
            fills.reverse();
        }
        core.on_ws(WsEvent::UserFills {
            is_snapshot: true,
            fills,
        });
        assert_eq!(core.copied_szi(COIN), d("1"), "{newest_first}");
    }
}

/// What is left from the leader copied before is not the present one's: its open the other way does
/// not close it, and its close leaves it.
#[tokio::test]
async fn what_another_leader_left_is_not_the_present_ones() {
    let (mut core, _rx, _ui) = offline_core(8);
    core.copied_restore();
    core.copied_fill(COIN, "0xold", d("2"), Some(Decimal::ZERO), 1_000);
    assert_eq!(core.copied_from(COIN), Some((d("2"), "0xold")));
    assert!(core.copied_against(COIN, LEADER, false, d("2")));
    assert!(!core.copied_against(COIN, "0xold", false, d("2")));
    assert!(!core.copied_against(COIN, LEADER, true, d("2")));
    assert_eq!(core.copied_closable(COIN, LEADER, false), Decimal::ZERO);
    assert_eq!(core.copied_closable(COIN, "0xold", false), d("2"));
}

/// A leader that opens, adds, takes off, turns and closes at random; both balances anything at
/// all between the trades, or unknown; a person who buys and sells on the same market in between.
/// After every step the account holds the two parts the fills say, no trade of the leader ever
/// touches the person's, and when the leader is flat the copy holds nothing.
#[tokio::test]
async fn whatever_happens_the_copy_ends_flat_and_the_persons_position_is_whole() {
    let mut flats = 0;
    for seed in 1..=60u64 {
        let mut state = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15);
        let mut rnd = move |n: u64| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state % n
        };
        let follower = Follower {
            address: "0x00000000000000000000000000000000000000ff".into(),
            sizing: if seed % 4 == 0 {
                Sizing::Fixed(0.7)
            } else {
                Sizing::Equity
            },
            max_order_usd: (seed % 5 == 0).then_some(120.0),
            max_position_usd: None,
            kill_loss_usd: None,
            enabled: true,
        };
        let config = CopyConfig {
            stagger_ms: None,
            leader: LEADER.into(),
            followers: vec![follower.clone()],
            slippage_bps: 100.0,
            group: Default::default(),
        };
        let mut desk = paper();
        // the leader may hold something from before the copy
        let mut leader = [0.0, 6.0, -4.0][rnd(3) as usize];
        let mut parts = Parts::default();
        for step in 0..16 {
            let what = format!("seed {seed} step {step}: leader {leader}, {parts:?}");
            book(&mut desk);
            let before = desk.0.position_of(COIN);
            if rnd(3) == 0 {
                by_hand(&mut desk, rnd(2) == 0, 1.0 + rnd(4) as f64);
                parts = parts.fill(false, desk.0.position_of(COIN) - before);
            } else {
                let flat = leader != 0.0 && (step == 15 || rnd(4) == 0);
                let signed = if flat {
                    -leader
                } else {
                    let size = 1.0 + rnd(8) as f64;
                    if rnd(2) == 0 {
                        size
                    } else {
                        -size
                    }
                };
                let batch = CopyBatch::of(&CopyFill {
                    tid: step,
                    coin: COIN.into(),
                    is_buy: signed > 0.0,
                    sz: signed.abs(),
                    px: MID,
                    start_position: leader,
                    time_ms: now_ms(),
                    spot: false,
                });
                leader += signed;
                let mut equity = || (rnd(6) != 0).then(|| 500.0 + rnd(1_500) as f64);
                let (its, own) = (equity(), equity());
                if let Ok(order) = plan_order(&config, &follower, &batch, its, own) {
                    let order = FollowOrder {
                        order,
                        leader: LEADER.into(),
                        part: batch.part(),
                    };
                    let _ = desk.0.copy_follow(&order, now_ms(), rnd(9) == 0);
                    settle(&mut desk);
                }
                let own_before = parts.own;
                parts = parts.fill(true, desk.0.position_of(COIN) - before);
                assert_eq!(parts.own, own_before, "the person's own is taken - {what}");
                if flat {
                    flats += 1;
                    // under $10 beside the person's own position the exchange takes no close
                    let dust = to_f64(parts.copy.abs()) * MID < 10.0 && !parts.own.is_zero();
                    assert!(parts.copy.is_zero() || dust, "{parts:?} is left - {what}");
                }
            }
            assert_eq!(desk.0.position_of(COIN), parts.position(), "{what}");
            assert_eq!(desk.0.copied_szi(COIN), parts.copy, "{what} -> {parts:?}");
        }
    }
    assert!(flats > 100, "the leader closed whole {flats} times");
}

/// A resting order of the person's.
async fn rest(
    desk: &super::super::super::mock_exchange_tests::LiveDesk,
    coin: &str,
    is_buy: bool,
    px: f64,
    size: f64,
) {
    let order =
        json!({ "coin": coin, "is_buy": is_buy, "px": px, "size": size, "post_only": true });
    let order = ApiRequest::LimitOrder(serde_json::from_value(order).unwrap());
    desk.handle.request(order).await.unwrap();
}

/// More trades were made while KERF was closed than the stream lists on connecting (75 on another market after them), so
/// the one that matters is not in that list. What the copy holds is counted when the time between is read, a trade of
/// this session after it; until then copying does not start.
///
/// * `closed`: the person closed the copy's position and opened their own on the same side: nothing is the copy's.
/// * otherwise: a copied order was on its way when KERF was closed, and filled: all of it is the copy's. With `first` it
///   was the first order of the account, and the journal holds no fill to read from.
async fn an_absence_of_many_trades(closed: bool, first: bool) {
    use super::super::super::mock_chaos_tests::{long_position, maker, ready, until};
    use super::super::super::mock_exchange_tests::LiveDesk;
    use crate::mock_exchange::{MockExchange, PERP_COIN};
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let key = agent.expose_private_key_hex();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let mut desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, &["ETH", PERP_COIN]).await;
    if closed {
        long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
        rest(&desk, "ETH", false, 2010.0, 0.05).await;
    } else if !first {
        long_position(&mock, &desk, maker(PERP_COIN, true, 0.5), "40.01").await;
    }
    rest(&desk, "ETH", true, 1990.0, 0.05).await;
    rest(&desk, PERP_COIN, true, 39.0, 0.5).await;
    let resting = if closed { 3 } else { 2 };
    until("the orders resting", || mock.orders().len() == resting).await;
    let sent = mock.requests();
    let mut orders = sent.iter().map(|r| r.action["orders"][0].clone());
    let own = orders.rfind(|o| o["p"] == "1990");
    let cloid = own.expect("the order on ETH")["c"].clone();
    assert!(cloid.is_string(), "{cloid}");
    let dir = desk.dir.clone();
    desk.handle.shutdown().await;
    let left = now_ms();
    let (net, account) = (Network::Testnet.to_string(), user.to_hex());
    let file = crate::standing::standing_file(&dir, &net, false, Some(&account));
    let mut standing = crate::standing::StandingStore::open(file);
    if closed {
        let held = json!({ "ETH": { "leader": LEADER, "szi": "0.05", "at_ms": left } });
        standing.set(SECTION, &held).unwrap();
    } else {
        let sent = json!([{ "cloid": cloid, "coin": "ETH", "leader": LEADER, "at_ms": left }]);
        standing.set(SENT, &sent).unwrap();
    }
    standing.flush().unwrap();
    drop(standing);
    // KERF is closed
    tokio::time::sleep(Duration::from_millis(50)).await;
    if closed {
        mock.taker("ETH", true, "2010", "1000");
        assert_eq!(mock.position("ETH"), Decimal::ZERO, "the person closed it");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    mock.taker("ETH", false, "1990", "1000");
    assert_eq!(mock.position("ETH"), d("0.05"));
    tokio::time::sleep(Duration::from_millis(50)).await;
    mock.taker(PERP_COIN, false, "39", "100000");
    mock.traded_after(75);
    // the others quote again
    mock.set_book("ETH", &[("1999.9", "50")], &[("2000.1", "50")]);
    mock.set_book(PERP_COIN, &[("40.01", "500")], &[("40.02", "500")]);
    tokio::time::sleep(Duration::from_millis(300)).await;
    mock.fail_info("userFillsByTime", None, 503, 1_000);
    // every start has a tag of its own in its orders' ids
    let desk = LiveDesk::start_tweaked(&mock, user, Wallet::from_hex(&key).unwrap(), dir, |core| {
        core.cloid_tag = 7
    });
    ready(&mock, &desk, &["ETH", PERP_COIN]).await;
    let summary = || async {
        let answer = desk.handle.request(ApiRequest::DeskSummary).await;
        answer.expect("the desk's summary")
    };
    let copied = |summary: &Value| {
        let rows = summary["positions"].as_array().cloned().unwrap_or_default();
        let row = rows.iter().find(|p| p["coin"] == "ETH").cloned();
        row.map(|p| (p["szi"].clone(), p["copied"].clone()))
    };
    let waiting = summary().await;
    // the person adds to the position while the read is not in
    rest(&desk, "ETH", true, 1980.0, 0.02).await;
    until("the order resting", || {
        mock.orders().iter().any(|o| o.px == d("1980"))
    })
    .await;
    mock.taker("ETH", false, "1980", "1000");
    until("the size of this session", || {
        mock.position("ETH") == d("0.07")
    })
    .await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    mock.heal_info();
    let want = if closed { "0" } else { "0.05" };
    let began = std::time::Instant::now();
    let now = loop {
        let now = summary().await;
        let seen = copied(&now) == Some((json!("0.07"), json!(want)));
        let ready = now["copies_unread"] != true;
        if (seen && ready) || began.elapsed() > Duration::from_secs(25) {
            break now;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    println!(
        "MEASURE closed {closed}, first {first}: {:?} after {:?}",
        copied(&now),
        began.elapsed()
    );
    assert_eq!(copied(&now), Some((json!("0.07"), json!(want))));
    assert_eq!(now["copies_unread"], false);
    assert_eq!(
        waiting["copies_unread"], true,
        "copying does not start before"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_copy_closed_by_hand_in_a_long_absence_leaves_the_persons_own_position() {
    an_absence_of_many_trades(true, false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_copy_filled_in_a_long_absence_is_the_copys() {
    an_absence_of_many_trades(false, false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_first_copy_of_an_account_filled_in_a_long_absence_is_the_copys() {
    an_absence_of_many_trades(false, true).await;
}

/// Sizes no market has, in what an earlier session left: the next fill would overflow on them, and
/// that ends the program.
#[tokio::test]
async fn a_saved_copy_of_no_possible_size_is_not_read_back() {
    let huge = "79228162514264337593543950335";
    let part = |leader: &str, szi: &str, small: &str| json!({ "leader": leader, "szi": szi, "small": small, "at_ms": 1 });
    let mut two = part("0xb", "1", "0");
    two["earlier"] = json!([part(LEADER, huge, "0")]);
    for held in [part(LEADER, huge, "0"), part(LEADER, "1", huge), two] {
        let (mut core, _rx, _ui) = offline_core(8);
        core.exec_mode = ExecMode::Live;
        let kept = json!({ COIN: held, "OTHER": part(LEADER, "3", "0") });
        core.standing.set(SECTION, &kept).unwrap();
        core.copied_fill(COIN, LEADER, d("1"), None, 2);
        core.copied_small_too(COIN, LEADER, d("1"));
        assert_eq!(core.copied_szi(COIN), d("1"), "{held}");
        assert_eq!(core.copied_szi("OTHER"), d("3"), "{held}");
    }
    let (mut core, _rx, _ui) = offline_core(8);
    core.exec_mode = ExecMode::Live;
    let owed = json!([{ "coin": COIN, "is_buy": false, "sz": huge, "leader": LEADER, "slippage_bps": 30.0,
        "source": "test", "mark": [1, huge] }]);
    core.standing.set(OWED, &owed).unwrap();
    core.copied_restore();
    assert!(!core.copy_book.owed.values().any(|owed| owed.sz == d(huge)));
}
