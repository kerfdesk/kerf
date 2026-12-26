// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The live part of Top traders as a pure engine: the room for streams, which traders get one, and
//! how fills and reads of the positions tell one story (every change once, whichever source is
//! first).

use super::live::*;
use super::*;
use hl_core::watch::WatchFill;
use serde_json::json;

fn addr(n: u32) -> Address {
    let mut bytes = [0u8; 20];
    bytes[16..].copy_from_slice(&n.to_be_bytes());
    bytes[0] = 0xab;
    Address(bytes)
}

fn board(count: u32) -> Board {
    let rows: Vec<Row> = (1..=count)
        .map(|n| Row {
            address: addr(n),
            name: (n == 1).then(|| "Oven Knight".to_string()),
            account_value: 1_000_000.0,
            pnl: 1_000_000.0 - n as f64,
            roi: 0.25,
            volume: 5_000_000.0,
        })
        .collect();
    Board {
        windows: [rows.clone(), rows.clone(), rows.clone(), rows],
        scanned: count as u64,
        skipped: 0,
    }
}

/// A `clearinghouseState` answer: (coin, signed size, entry price, mark price).
fn account(positions: &[(&str, f64, f64, f64)]) -> Value {
    json!({
        "marginSummary": { "accountValue": "500000" },
        "assetPositions": positions.iter().map(|(coin, szi, entry, mark)| json!({
            "type": "oneWay",
            "position": {
                "coin": coin, "szi": szi.to_string(), "entryPx": entry.to_string(),
                "positionValue": (szi.abs() * mark).to_string(), "liquidationPx": null,
                "leverage": { "type": "cross", "value": 5 }, "unrealizedPnl": "0",
            }
        })).collect::<Vec<_>>(),
    })
}

const T0: u64 = 1_000_000;

/// `traders` followed, each read once at `T0` holding `positions`.
fn desk(traders: u32, positions: &[(&str, f64, f64, f64)]) -> TopTraders {
    let mut top = TopTraders::new(TopSettings {
        count: traders as usize,
        ..TopSettings::default()
    });
    top.set_board(board(traders));
    for n in 1..=traders {
        top.on_answer(addr(n), Ok(account(positions)), T0);
    }
    top
}

fn fill(tid: u64, coin: &str, buy: bool, sz: f64, px: f64, start: f64, time: u64) -> WatchFill {
    WatchFill {
        coin: coin.into(),
        px,
        sz,
        buy,
        time,
        start_position: start,
        dir: if buy { "Open Long" } else { "Close Long" }.into(),
        closed_pnl: 0.0,
        tid,
        liquidation: false,
    }
}

fn events(top: &TopTraders) -> Vec<(&'static str, Change, f64, f64)> {
    let mut all: Vec<_> = top
        .events(100)
        .iter()
        .map(|e| (e.source, e.change, e.before_szi, e.after_szi))
        .collect();
    all.reverse();
    all
}

// ---------------------------------------------------------------------------------------------
// the room

/// The rule, as a table: `room = min(live_max, 10 - desk_users - reserve)`, never negative, with the
/// reserve 3 up to the default setting (4) and 1 above it. Rows are the accounts the desks use
/// (0 to 3), columns the setting (0 to 8).
#[test]
fn the_room_is_the_setting_or_what_the_desks_and_the_reserve_leave() {
    assert_eq!(
        (ALLOWANCE, RESERVE, RESERVE_ASKED, LIVE_DEFAULT, LIVE_MAX),
        (10, 3, 1, 4, 8)
    );
    #[rustfmt::skip]
    let rooms: [[usize; 9]; 4] = [
        // live_max:  0  1  2  3  4  5  6  7  8
        /* used 0 */ [0, 1, 2, 3, 4, 5, 6, 7, 8],
        /* used 1 */ [0, 1, 2, 3, 4, 5, 6, 7, 8],
        /* used 2 */ [0, 1, 2, 3, 4, 5, 6, 7, 7],
        /* used 3 */ [0, 1, 2, 3, 4, 5, 6, 6, 6],
    ];
    #[rustfmt::skip]
    let left: [[usize; 9]; 4] = [
        /* used 0 */ [10, 9, 8, 7, 6, 5, 4, 3, 2],
        /* used 1 */ [ 9, 8, 7, 6, 5, 4, 3, 2, 1],
        /* used 2 */ [ 8, 7, 6, 5, 4, 3, 2, 1, 1],
        /* used 3 */ [ 7, 6, 5, 4, 3, 2, 1, 1, 1],
    ];
    for used in 0..=3usize {
        for live_max in 0..=8usize {
            assert_eq!(
                room(used, live_max),
                rooms[used][live_max],
                "room at {used} desk account(s) and live_max {live_max}"
            );
            assert_eq!(
                others_left(used, live_max),
                left[used][live_max],
                "left for others at {used} desk account(s) and live_max {live_max}"
            );
            // the streams and the desks' accounts and what is left are the exchange's ten
            assert_eq!(
                room(used, live_max) + used + others_left(used, live_max),
                10
            );
        }
    }
    // the examples of the owner: one desk, two desks, no account
    assert_eq!((room(1, 4), others_left(1, 4)), (4, 5));
    assert_eq!((room(1, 8), others_left(1, 8)), (8, 1));
    assert_eq!((room(2, 4), others_left(2, 4)), (4, 4));
    assert_eq!((room(2, 8), others_left(2, 8)), (7, 1));
    assert_eq!((room(0, 4), others_left(0, 4)), (4, 6));
    assert_eq!((room(0, 8), others_left(0, 8)), (8, 2));
    // the reserve
    assert_eq!((0..=4).map(reserve).collect::<Vec<_>>(), [3; 5]);
    assert_eq!((5..=8).map(reserve).collect::<Vec<_>>(), [1; 4]);
    // at the default, and below it, at least three places stay free for other programs, as long
    // as the desks leave any room at all
    for used in 0..=7usize {
        for live_max in 0..=4usize {
            assert!(others_left(used, live_max) >= 3, "{used} {live_max}");
        }
    }
    // the allowance used up by the desks: none, and never a wrapped-round number
    for live_max in 0..=8usize {
        // eight accounts of the desks: one place only for a person who asked for more than four
        assert_eq!(room(8, live_max), usize::from(live_max > 4));
        assert_eq!(room(9, live_max), 0);
        assert_eq!(room(10, live_max), 0);
        assert_eq!(room(40, live_max), 0);
        assert_eq!(others_left(40, live_max), 0);
    }
    // a setting beyond the ceiling (a damaged file) is the ceiling
    assert_eq!(room(1, 99), 8);
}

/// The warning is null at the default and below and says, exactly, how many streamed accounts the
/// setting leaves other programs when it is above.
#[test]
fn a_setting_above_the_default_says_what_it_leaves_other_programs() {
    for used in 0..=3usize {
        for live_max in 0..=4usize {
            assert_eq!(others_warning(used, live_max), None, "{used} {live_max}");
        }
    }
    // one desk: 4, 3, 2, 1 left at 5, 6, 7, 8
    let one: Vec<String> = (5..=8).map(|m| others_warning(1, m).unwrap()).collect();
    assert_eq!(
        one,
        [
            "Other programs on this IP address will have 4 streamed accounts left.",
            "Other programs on this IP address will have 3 streamed accounts left.",
            "Other programs on this IP address will have 2 streamed accounts left.",
            "Other programs on this IP address will have 1 streamed account left.",
        ]
    );
    // two desks: 3, 2, 1, 1
    let two: Vec<String> = (5..=8).map(|m| others_warning(2, m).unwrap()).collect();
    assert_eq!(
        two,
        [
            "Other programs on this IP address will have 3 streamed accounts left.",
            "Other programs on this IP address will have 2 streamed accounts left.",
            "Other programs on this IP address will have 1 streamed account left.",
            "Other programs on this IP address will have 1 streamed account left.",
        ]
    );
}

// ---------------------------------------------------------------------------------------------
// which traders

fn candidate(n: u32, tier: u8) -> Candidate {
    Candidate {
        address: addr(n),
        rank: n as usize,
        tier,
    }
}

#[test]
fn the_choice_takes_the_best_by_tier_then_rank_and_never_more_than_the_room() {
    // ranks 1-6 hold something, 7-9 hold a position on the market on screen
    let candidates: Vec<Candidate> = (1..=9)
        .map(|n| candidate(n, if n >= 7 { 0 } else { 1 }))
        .collect();
    let plan = choose_watch(&candidates, &[], 5, T0, 0);
    assert_eq!(plan.keep, [addr(7), addr(8), addr(9), addr(1), addr(2)]);
    assert_eq!(
        plan.add, plan.keep,
        "every place was free: all of them are new"
    );
    assert!(plan.drop.is_empty() && !plan.swapped);
    // more room than the cap: the cap
    assert_eq!(choose_watch(&candidates, &[], 20, T0, 0).keep.len(), 8);
    // no room: none
    assert!(choose_watch(&candidates, &[], 0, T0, 0).keep.is_empty());
    // fewer traders than room: all of them, once
    assert_eq!(choose_watch(&candidates[..3], &[], 8, T0, 0).keep.len(), 3);
}

#[test]
fn a_shrinking_room_gives_up_the_worst_places_at_once() {
    let candidates: Vec<Candidate> = (1..=8).map(|n| candidate(n, 1)).collect();
    let held: Vec<(Address, u64)> = (1..=7).map(|n| (addr(n), T0)).collect();
    // a copier's desk starts: 7 -> 6 -> 5, the places held a second ago included
    for (room, expected) in [(6usize, 6usize), (5, 5), (0, 0)] {
        let plan = choose_watch(&candidates, &held, room, T0 + 1_000, T0);
        assert_eq!(plan.keep.len(), expected);
        assert!(plan.keep.iter().all(|a| held.iter().any(|(h, _)| h == a)));
        // it is the lowest ranks that go
        let expected_keep: Vec<Address> = (1..=expected as u32).map(addr).collect();
        assert_eq!(plan.keep, expected_keep);
        assert_eq!(plan.drop.len(), 7 - expected);
        assert!(plan.add.is_empty());
        assert!(!plan.swapped, "a shrinking room is not a swap");
    }
}

#[test]
fn a_place_does_not_flap_and_changes_hands_only_for_a_clearly_better_trader() {
    // eight places held since T0 by ranks 1-8 (tier 1)
    let held: Vec<(Address, u64)> = (1..=8).map(|n| (addr(n), T0)).collect();
    let mut candidates: Vec<Candidate> = (1..=12).map(|n| candidate(n, 1)).collect();

    // ranks 9-12 wait but are not better than anyone held: nothing moves, however long
    let plan = choose_watch(&candidates, &held, 8, T0 + 3_600_000, 0);
    assert_eq!(plan.keep.len(), 8);
    assert!(plan.add.is_empty() && plan.drop.is_empty() && !plan.swapped);

    // the market on screen changes: rank 11 now holds a position there (tier 0)
    candidates[10].tier = 0;
    // within the hold time nobody is displaced
    let early = choose_watch(&candidates, &held, 8, T0 + MIN_HOLD_MS - 1, 0);
    assert!(early.add.is_empty() && early.drop.is_empty());
    // after it, the worst held (rank 8) gives the place up, one place and no more
    let late = choose_watch(&candidates, &held, 8, T0 + MIN_HOLD_MS, 0);
    assert_eq!(
        (late.add.clone(), late.drop.clone(), late.swapped),
        (vec![addr(11)], vec![addr(8)], true)
    );
    assert_eq!(late.keep[0], addr(11), "tier 0 first");
    // ... but not again within the swap interval
    let again = choose_watch(
        &candidates,
        &held,
        8,
        T0 + MIN_HOLD_MS + SWAP_EVERY_MS - 1,
        T0 + MIN_HOLD_MS,
    );
    assert!(again.add.is_empty() && !again.swapped);

    // in the same tier a better rank has to be better by SWAP_RANKS places
    let mut tier1: Vec<Candidate> = (1..=12).map(|n| candidate(n, 1)).collect();
    let held_low: Vec<(Address, u64)> = (4..=11).map(|n| (addr(n), T0)).collect();
    // rank 1 waits: 1 + 3 <= 11 (the worst held): swap
    tier1.truncate(12);
    let plan = choose_watch(&tier1, &held_low, 8, T0 + MIN_HOLD_MS, 0);
    assert_eq!(
        (plan.add.clone(), plan.drop.clone()),
        (vec![addr(1)], vec![addr(11)])
    );
    // only rank 9 waits above a worst of 11: 9 + 3 > 11, no swap
    let tier1: Vec<Candidate> = (4..=12).map(|n| candidate(n, 1)).collect();
    let plan = choose_watch(&tier1, &held_low, 8, T0 + MIN_HOLD_MS, 0);
    assert!(plan.add.is_empty() && !plan.swapped, "{plan:?}");
}

#[test]
fn a_trader_who_went_flat_keeps_the_place_until_someone_waits_for_it() {
    // addr(3) closed everything: no longer a candidate, still held
    let candidates: Vec<Candidate> = [1, 2, 4].iter().map(|n| candidate(*n, 1)).collect();
    let held = vec![(addr(1), T0), (addr(2), T0), (addr(3), T0)];
    // room for four: nothing waits for the place, it stays and addr(4) takes the free one
    let plan = choose_watch(&candidates, &held, 4, T0 + MIN_HOLD_MS, 0);
    assert_eq!(plan.add, vec![addr(4)]);
    assert!(plan.drop.is_empty());
    // room for three: a candidate waits; the flat trader is the worst and is replaced
    let plan = choose_watch(&candidates, &held, 3, T0 + MIN_HOLD_MS, 0);
    assert_eq!((plan.add, plan.drop), (vec![addr(4)], vec![addr(3)]));
    // ... but not before it has been held for the minimum time
    let plan = choose_watch(&candidates, &held, 3, T0 + 1_000, 0);
    assert!(plan.add.is_empty() && plan.drop.is_empty());
}

#[test]
fn candidates_are_the_traders_read_who_hold_something() {
    let mut top = desk(4, &[("BTC", 1.0, 47_000.0, 47_000.0)]);
    // trader 2 holds ETH only, trader 3 is flat, trader 4 was never read
    top.on_answer(
        addr(2),
        Ok(account(&[("ETH", -10.0, 2_000.0, 2_000.0)])),
        T0 + 1,
    );
    top.on_answer(addr(3), Ok(account(&[])), T0 + 1);
    top.set_board(board(5));
    let shown = vec!["BTC".to_string()];
    let found: Vec<(usize, u8)> = top
        .watch_candidates(&shown)
        .iter()
        .map(|c| (c.rank, c.tier))
        .collect();
    assert_eq!(
        found,
        [(1, 0), (2, 1), (4, 0)],
        "flat and unread traders are not candidates"
    );
}

// ---------------------------------------------------------------------------------------------
// fills

#[test]
fn a_snapshot_is_never_news_and_its_trade_ids_are_remembered() {
    let mut top = desk(3, &[("BTC", 5.0, 47_000.0, 47_000.0)]);
    top.set_live(&[addr(1)]);
    // the replay after a (re)subscription: 600 old fills, one of them is 9
    let tids: Vec<u64> = (0..600).collect();
    top.on_live_snapshot(addr(1), &tids, T0 + 10);
    assert!(top.events(10).is_empty());
    assert!(top.take_alerts().is_empty());
    // a fill that comes again is the same fill
    let again = fill(9, "BTC", false, 2.0, 47_100.0, 5.0, T0 + 5);
    assert_eq!(top.on_live_fills(addr(1), &[again], T0 + 20, T0 + 20), 0);
    assert_eq!(top.live_stats().repeated, 1);
    assert!(top.events(10).is_empty());
    assert_eq!(top.live_stats().snapshots, 1);
    // a new one is news
    let new = fill(10_000, "BTC", false, 2.0, 47_100.0, 5.0, T0 + 30);
    assert_eq!(top.on_live_fills(addr(1), &[new], T0 + 40, T0 + 40), 1);
}

#[test]
fn a_fill_is_an_event_at_the_real_price_with_the_exchanges_own_words() {
    let mut top = desk(2, &[("BTC", 5.0, 47_000.0, 47_000.0)]);
    top.set_live(&[addr(2)]);
    let mut f = fill(1, "BTC", false, 2.0, 47_150.0, 5.0, T0 + 1_000);
    f.dir = "Close Long".into();
    f.closed_pnl = 321.5;
    assert_eq!(top.on_live_fills(addr(2), &[f], T0 + 1_090, T0 + 1_100), 1);
    let event = top.events(1)[0].clone();
    assert_eq!(
        (
            event.source,
            event.change,
            event.side,
            event.before_szi,
            event.after_szi
        ),
        ("fill", Change::Reduced, "long", 5.0, 3.0)
    );
    assert_eq!((event.px, event.delta), (47_150.0, 2.0));
    assert_eq!(
        event.since_ms, 90,
        "how long after the fill the desk heard of it"
    );
    assert_eq!(
        (
            event.fill_time_ms,
            event.dir.as_deref(),
            event.closed_pnl,
            event.fills
        ),
        (Some(T0 + 1_000), Some("Close Long"), Some(321.5), Some(1))
    );
    assert!(event.text.starts_with("#2 0xab"), "{}", event.text);
    assert!(
        event
            .text
            .contains("reduced LONG BTC by 2 to 3 near 47,150"),
        "{}",
        event.text
    );
    // it is announced: the live fill goes through the same gate as a read does
    assert!(event.alert);
    assert_eq!(top.take_alerts().len(), 1);
    // a trader that is not followed live says nothing through this door
    assert_eq!(
        top.on_live_fills(
            addr(1),
            &[fill(2, "BTC", false, 2.0, 47_000.0, 5.0, T0)],
            T0,
            T0
        ),
        0
    );
    assert_eq!(top.live_stats().unattributed, 1);
}

#[test]
fn fills_of_one_market_in_one_message_are_one_change_at_their_average_price() {
    let mut top = desk(1, &[]);
    top.set_live(&[addr(1)]);
    // an order that took three levels: 1 + 2 + 3 at 1,000, 1,010, 1,020 from flat to 6
    let fills = [
        fill(1, "ETH", true, 1.0, 1_000.0, 0.0, T0 + 1),
        fill(2, "ETH", true, 2.0, 1_010.0, 1.0, T0 + 1),
        fill(3, "ETH", true, 3.0, 1_020.0, 3.0, T0 + 2),
        // another market in the same message is its own change
        fill(4, "SOL", false, 500.0, 20.0, 0.0, T0 + 2),
    ];
    assert_eq!(top.on_live_fills(addr(1), &fills, T0 + 10, T0 + 10), 2);
    let all = events(&top);
    assert_eq!(all[0], ("fill", Change::Opened, 0.0, 6.0));
    assert_eq!(all[1], ("fill", Change::Opened, 0.0, -500.0));
    let eth = top
        .events(2)
        .into_iter()
        .find(|e| e.coin == "ETH")
        .unwrap()
        .clone();
    assert!(
        (eth.px - (1_000.0 + 2_020.0 + 3_060.0) / 6.0).abs() < 1e-9,
        "{}",
        eth.px
    );
    assert_eq!(eth.fills, Some(3));
}

#[test]
fn the_stream_first_then_the_poll_is_one_event() {
    let mut top = desk(1, &[("BTC", 5.0, 47_000.0, 47_000.0)]);
    top.set_live(&[addr(1)]);
    // 5 -> 2 by a fill, told at once
    assert_eq!(
        top.on_live_fills(
            addr(1),
            &[fill(1, "BTC", false, 3.0, 47_100.0, 5.0, T0 + 5_000)],
            T0 + 5_050,
            T0 + 5_050
        ),
        1
    );
    // the next read finds 2: nothing new
    top.on_answer(
        addr(1),
        Ok(account(&[("BTC", 2.0, 47_000.0, 47_100.0)])),
        T0 + 60_000,
    );
    assert_eq!(events(&top), vec![("fill", Change::Reduced, 5.0, 2.0)]);
    assert_eq!(top.live_stats().told_by_stream, 1);
    // and it does not matter that the fill is also in the account's recent history
    assert_eq!(top.take_alerts().len(), 1);
}

#[test]
fn the_poll_first_then_the_stream_is_one_event() {
    let mut top = desk(1, &[("BTC", 5.0, 47_000.0, 47_000.0)]);
    top.set_live(&[addr(1)]);
    // the read saw 5 -> 2 before the fill's message came
    top.on_answer(
        addr(1),
        Ok(account(&[("BTC", 2.0, 47_000.0, 47_100.0)])),
        T0 + 5_100,
    );
    assert_eq!(events(&top), vec![("poll", Change::Reduced, 5.0, 2.0)]);
    // the fill that made it comes late: told already
    assert_eq!(
        top.on_live_fills(
            addr(1),
            &[fill(1, "BTC", false, 3.0, 47_100.0, 5.0, T0 + 5_000)],
            T0 + 5_200,
            T0 + 5_200
        ),
        0
    );
    assert_eq!(events(&top).len(), 1);
    assert_eq!(top.live_stats().told_by_poll, 1);
    // the account goes on from there: the next fill starts where the read put it
    assert_eq!(
        top.on_live_fills(
            addr(1),
            &[fill(2, "BTC", false, 2.0, 47_050.0, 2.0, T0 + 9_000)],
            T0 + 9_050,
            T0 + 9_050
        ),
        1
    );
    assert_eq!(events(&top).len(), 2);
}

#[test]
fn a_fill_the_stream_missed_is_found_by_the_next_read_from_where_the_news_ended() {
    let mut top = desk(1, &[("BTC", 10.0, 47_000.0, 47_000.0)]);
    top.set_live(&[addr(1)]);
    // 10 -> 8 told, 8 -> 5 lost (a dropped frame, a reconnect)
    top.on_live_fills(
        addr(1),
        &[fill(1, "BTC", false, 2.0, 47_100.0, 10.0, T0 + 1_000)],
        T0 + 1_010,
        T0 + 1_010,
    );
    top.on_answer(
        addr(1),
        Ok(account(&[("BTC", 5.0, 47_000.0, 47_100.0)])),
        T0 + 60_000,
    );
    assert_eq!(
        events(&top),
        vec![
            ("fill", Change::Reduced, 10.0, 8.0),
            ("poll", Change::Reduced, 8.0, 5.0)
        ],
        "the read reports only the part nobody told"
    );
}

#[test]
fn a_trader_not_followed_live_is_polled_exactly_as_before() {
    let mut top = desk(1, &[("BTC", 10.0, 47_000.0, 47_000.0)]);
    assert!(!top.is_live(&addr(1)));
    top.on_answer(
        addr(1),
        Ok(account(&[("BTC", 4.0, 47_000.0, 47_100.0)])),
        T0 + 60_000,
    );
    assert_eq!(events(&top), vec![("poll", Change::Reduced, 10.0, 4.0)]);
    // and once streamed and then given up, back to the plain difference of two reads
    top.set_live(&[addr(1)]);
    top.set_live(&[]);
    top.on_answer(addr(1), Ok(account(&[])), T0 + 120_000);
    assert_eq!(
        events(&top).last(),
        Some(&("poll", Change::Closed, 4.0, 0.0))
    );
}

#[test]
fn small_slices_add_up_until_they_are_news() {
    let mut top = desk(1, &[("BTC", 100.0, 47_000.0, 47_000.0)]);
    top.set_live(&[addr(1)]);
    // a TWAP: 0.01 BTC (about $470, and 0.01 % of the position) a slice: dust one by one
    let mut tid = 0;
    let mut start = 100.0;
    let mut made = 0;
    let mut when = T0;
    for _ in 0..60 {
        tid += 1;
        when += 1_000;
        made += top.on_live_fills(
            addr(1),
            &[fill(tid, "BTC", true, 0.01, 47_000.0, start, when)],
            when + 5,
            when + 5,
        );
        start += 0.01;
    }
    // 0.6 BTC = $28,200 = 0.6 % of the position: over $1,000 but under 2 % of it, still dust
    assert_eq!(made, 0, "{:?}", events(&top));
    // the share that makes it news is 2 % of 100 = 2 BTC: the 200th or 201st slice
    for _ in 0..150 {
        tid += 1;
        when += 1_000;
        made += top.on_live_fills(
            addr(1),
            &[fill(tid, "BTC", true, 0.01, 47_000.0, start, when)],
            when + 5,
            when + 5,
        );
        start += 0.01;
    }
    assert_eq!(made, 1);
    let event = top.events(1)[0].clone();
    assert_eq!((event.before_szi, event.change), (100.0, Change::Increased));
    assert!(
        (event.after_szi - 102.0).abs() < 0.02,
        "{}",
        event.after_szi
    );
}

#[test]
fn a_run_that_comes_back_to_where_it_began_is_forgotten() {
    let mut top = desk(1, &[("BTC", 100.0, 47_000.0, 47_000.0)]);
    top.set_live(&[addr(1)]);
    top.on_live_fills(
        addr(1),
        &[fill(1, "BTC", true, 0.5, 47_000.0, 100.0, T0 + 1)],
        T0 + 2,
        T0 + 2,
    );
    top.on_live_fills(
        addr(1),
        &[fill(2, "BTC", false, 0.5, 47_000.0, 100.5, T0 + 3)],
        T0 + 4,
        T0 + 4,
    );
    assert!(top.events(5).is_empty());
    // the read agrees, and there is no ghost run left to be added to later
    top.on_answer(
        addr(1),
        Ok(account(&[("BTC", 100.0, 47_000.0, 47_000.0)])),
        T0 + 60_000,
    );
    assert!(top.events(5).is_empty());
}

#[test]
fn live_fills_go_through_the_alert_limits_of_the_poll() {
    let mut top = desk(4, &[]);
    top.set_live(&[addr(1), addr(2), addr(3), addr(4)]);
    // trader 1 opens five markets in a second: three alerts a minute for one trader
    let coins = ["BTC", "ETH", "SOL", "HYPE", "DOGE"];
    for (i, coin) in coins.iter().enumerate() {
        top.on_live_fills(
            addr(1),
            &[fill(i as u64 + 1, coin, true, 10.0, 10_000.0, 0.0, T0 + 1)],
            T0 + 5,
            T0 + 5,
        );
    }
    assert_eq!(top.events(10).len(), 5, "every change is listed");
    assert_eq!(top.take_alerts().len(), ALERTS_PER_TRADER_PER_MIN);
    // the rest of the minute's six go to the other traders; the seventh is left out
    for n in 2..=4u32 {
        for (i, coin) in coins.iter().enumerate().take(2) {
            top.on_live_fills(
                addr(n),
                &[fill(
                    100 * n as u64 + i as u64,
                    coin,
                    true,
                    10.0,
                    10_000.0,
                    0.0,
                    T0 + 1,
                )],
                T0 + 6,
                T0 + 6,
            );
        }
    }
    let announced = top.take_alerts().len();
    assert_eq!(announced, ALERTS_PER_MIN - ALERTS_PER_TRADER_PER_MIN);
    assert!(
        top.take_summary(T0 + 10_000).is_some(),
        "what the limits left out is counted"
    );
    // an old fill (a late replay, 20 minutes behind) is listed and not announced
    let late = fill(9_999, "AVAX", true, 100.0, 50.0, 0.0, T0 + 1);
    top.on_live_fills(addr(1), &[late], T0 + 20 * 60_000, T0 + 20 * 60_000);
    assert!(!top.events(1)[0].alert);
}

#[test]
fn the_set_followed_live_is_what_the_host_says_and_shows_in_the_views() {
    let mut top = desk(5, &[("BTC", 1.0, 47_000.0, 47_000.0)]);
    top.set_live(&[addr(2), addr(4), addr(9)]);
    assert!(top.is_live(&addr(2)) && top.is_live(&addr(4)));
    assert!(
        !top.is_live(&addr(9)),
        "a trader that is not on the list cannot be followed live"
    );
    let live: Vec<bool> = top.traders(T0).iter().map(|t| t.live).collect();
    assert_eq!(live, [false, true, false, true, false]);
    top.on_live_snapshot(addr(2), &[1, 2], T0 + 50);
    assert_eq!(top.traders(T0)[1].live_ms, Some(T0 + 50));
    assert_eq!(top.live_traders().len(), 2);
    // a ranking that drops a trader takes the stream's knowledge of them with it
    top.configure(TopSettings {
        count: 3,
        ..TopSettings::default()
    });
    assert!(top.is_live(&addr(2)) && !top.is_live(&addr(4)));
    top.clear();
    assert!(top.live_traders().is_empty());
}
