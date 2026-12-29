// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A second reading of the limits a bot's orders go out by: an honest bot at its limit is served, a cancel says what
//! became of the order, and what only closes always goes out.

use super::*;

/// A bot that may hold five coins at 10.
fn five(id: u32, mode: BotMode) -> BotGrant {
    let mut bot = grant(id, mode);
    bot.limits.max_position_usd = 50.0;
    bot
}

fn change(oid: Value, order: Value) -> Value {
    json!({ "type": "modify", "oid": oid, "order": order })
}

fn reduces(mut order: Value) -> Value {
    order["r"] = json!(true);
    order
}

fn group(entry: Value, stop: Value) -> Value {
    json!({ "type": "order", "grouping": "normalTpsl", "orders": [entry, stop] })
}

fn prints(desk: &mut Paper, side: &str, px: i64, sz: i64, tid: u64) {
    let trade = hl_core::ws::Trade {
        coin: desk.coin.clone(),
        side: side.into(),
        px: Decimal::new(px, 2),
        sz: Decimal::from(sz),
        time: now_ms(),
        tid,
        users: None,
    };
    desk.core.on_ws(WsEvent::Trades(vec![trade]));
    pump(&mut desk.core, &mut desk.rx);
}

fn no_price(desk: &mut Paper, coin: &str) {
    desk.core.books.remove(coin);
    desk.core.mids.remove(coin);
    let markets = desk.core.universe.markets.iter_mut();
    markets
        .filter(|m| m.coin == coin)
        .for_each(|m| m.ctx = None);
    assert_eq!(desk.core.bot_mark(coin), 0.0, "no price");
}

// ---- the limit counted twice ----

/// One order of the whole limit: resting, taking, with its stop, and once more after it ended.
#[test]
fn an_order_of_the_whole_limit_goes_out() {
    for tif in ["Alo", "Gtc", "Ioc"] {
        let mut desk = Paper::new();
        let bot = five(1, BotMode::Paper);
        listed(&desk.core, &bot);
        let px = if tif == "Ioc" { "10.1" } else { "9.9" };
        let told = desk.act(&bot, place(desk.limit(true, px, "5", tif, &cid(1))));
        assert_eq!(why(&told, 0), "", "{tif}: {told}");
        // no more than that
        let told = desk.act(&bot, place(desk.limit(true, "9.9", "2", "Alo", &cid(2))));
        assert!(
            why(&told, 0).starts_with("limit max_position"),
            "{tif}: {told}"
        );
        if tif != "Ioc" {
            let told = desk.act(&bot, cancel(desk.asset, &[cid(1)]));
            assert_eq!(status(&told), "success", "{told}");
            let t = now_ms();
            tick(&mut desk, t + 1_000);
            let told = desk.act(&bot, place(desk.limit(true, "9.9", "5", "Alo", &cid(3))));
            assert_eq!(why(&told, 0), "", "{tif}, again: {told}");
        }
    }
}

/// The same with a stop, alone and after a wait for the book of the market.
#[test]
fn a_group_of_the_whole_limit_goes_out_also_after_a_wait() {
    let mut desk = Paper::new();
    let bot = five(1, BotMode::Paper);
    listed(&desk.core, &bot);
    let entry = desk.limit(true, "10.1", "5", "Gtc", &cid(1));
    let told = desk.act(
        &bot,
        group(entry, stop(desk.asset, "9", "sl", "5", &cid(2))),
    );
    assert_eq!(why(&told, 0) + &why(&told, 1), "", "{told}");
    let t = now_ms();
    tick(&mut desk, t + 1_000);
    assert_eq!(desk.core.paper.triggers().count(), 1, "its stop stands");

    let mut desk = Paper::new();
    listed(&desk.core, &bot);
    let asset = desk.core.universe.markets[1].asset_id;
    let mut entry = desk.limit(true, "10.1", "5", "Gtc", &cid(1));
    entry["a"] = json!(asset);
    let action = group(entry, stop(asset, "9", "sl", "5", &cid(2)));
    let mut waits = send(&mut desk.core, &bot, action);
    pump(&mut desk.core, &mut desk.rx);
    assert!(waits.try_recv().is_err(), "it waits for the book");
    desk.second_market();
    tick(&mut desk, t);
    pump(&mut desk.core, &mut desk.rx);
    let told = came(&mut waits);
    assert_eq!(why(&told, 0) + &why(&told, 1), "", "{told}");
    tick(&mut desk, t + 2_000);
    assert_eq!(desk.core.paper.triggers().count(), 1, "its stop stands");
}

/// An order of the whole limit is moved. As the guide of the bots says, it counts beside the one it replaces: refused, the
/// old one rests on, and the bot that cancels first is let through.
#[test]
fn an_order_of_the_whole_limit_is_moved_by_a_cancel_first() {
    for by_oid in [true, false] {
        let mut desk = Paper::new();
        let bot = five(1, BotMode::Paper);
        listed(&desk.core, &bot);
        let told = desk.act(&bot, place(desk.limit(true, "9.9", "5", "Alo", &cid(1))));
        let oid = status(&told)["resting"]["oid"].clone();
        let which = if by_oid { oid } else { json!(cid(1)) };
        let moved = change(which, desk.limit(true, "9.8", "5", "Alo", &cid(2)));
        let told = desk.act(&bot, moved);
        assert!(why(&told, 0).starts_with("limit max_position"), "{told}");
        assert_eq!(desk.core.paper.orders().count(), 1, "the old one rests");
        assert_eq!(
            status(&desk.act(&bot, cancel(desk.asset, &[cid(1)]))),
            "success"
        );
        let told = desk.act(&bot, place(desk.limit(true, "9.8", "5", "Alo", &cid(3))));
        assert_eq!(why(&told, 0), "", "by oid {by_oid}: {told}");
    }
}

/// A smart_maker of the whole limit works to its end, its own orders being no second position.
#[test]
fn an_intent_of_the_whole_limit_fills_whole() {
    let mut desk = Paper::new();
    let bot = five(1, BotMode::Paper);
    listed(&desk.core, &bot);
    let told = desk.act(&bot, smart(&desk, "a", 50.0));
    assert_eq!(told["status"], "ok", "{told}");
    let t = now_ms();
    for n in 1..=12u64 {
        tick(&mut desk, t + n * 2_000);
        prints(&mut desk, "A", 980, 2, 1_000 + n);
    }
    tick(&mut desk, t + 40_000);
    assert_eq!(desk.core.bot_v(1, &desk.coin), Decimal::from(5));
    assert!(!desk.core.bot_works_open(1, &[], false), "done");
}

/// A bot at its limit turns its position round while its stop and its target of the whole position rest: none of them
/// is closing it at this moment.
#[test]
fn a_position_with_its_stop_and_target_can_be_turned_round() {
    let mut desk = Paper::new();
    let bot = five(1, BotMode::Paper);
    listed(&desk.core, &bot);
    let bought = desk.limit(true, "10.1", "5", "Ioc", &cid(1));
    assert_eq!(why(&desk.act(&bot, place(bought)), 0), "");
    let sl = stop(desk.asset, "9", "sl", "5", &cid(2));
    let tp = reduces(desk.limit(false, "11", "5", "Alo", &cid(3)));
    let told = desk.act(&bot, batch(vec![sl, tp]));
    assert_eq!(why(&told, 0) + &why(&told, 1), "", "{told}");
    let turns = desk.limit(false, "9.9", "10", "Ioc", &cid(4));
    let told = desk.act(&bot, place(turns));
    assert_eq!(why(&told, 0), "", "{told}");
    assert_eq!(desk.core.bot_v(1, &desk.coin), Decimal::from(-5));
}

/// Closed with an order that only reduces, and opened the other way a moment later: the room is that of a flat bot.
#[test]
fn the_other_side_opens_right_after_a_close() {
    let mut desk = Paper::new();
    let bot = five(1, BotMode::Paper);
    listed(&desk.core, &bot);
    for round in 0..4u64 {
        let buy = round % 2 == 0;
        let (px, back) = if buy {
            ("10.1", "9.9")
        } else {
            ("9.9", "10.1")
        };
        let opens = desk.limit(buy, px, "5", "Ioc", &cid(10 + round));
        let told = desk.act(&bot, place(opens));
        assert_eq!(why(&told, 0), "", "round {round}: {told}");
        let closes = reduces(desk.limit(!buy, back, "5", "Ioc", &cid(20 + round)));
        let told = desk.act(&bot, place(closes));
        assert_eq!(why(&told, 0), "", "round {round}: {told}");
    }
}

// ---- a cancel against the book that arrives ----

/// LIVE, in every order the two can come in: the cancel says "success" only when nothing goes out or what went out is off.
#[test]
fn a_cancel_and_the_book_in_any_order_agree() {
    for unparked_first in [true, false] {
        let (mut core, mut rx, _ui, _coin, _asset) = live();
        let bot = grant(1, BotMode::Live);
        let (other, asset) = {
            let m = &core.universe.markets[1];
            (m.coin.clone(), m.asset_id)
        };
        core.dex_requested_ms
            .insert(hip3::split_coin(&other).0.to_string(), now_ms());
        core.bots.accounts.book.open(1, &other, now_ms() / DAY);
        let order = json!({ "a": asset, "b": true, "p": "9.9", "s": "2", "r": false, "c": cid(1), "t": { "limit": { "tif": "Gtc" } } });
        let mut placed = send(&mut core, &bot, place(order));
        assert!(placed.try_recv().is_err());
        assert!(core.bots.waits.is_empty(), "it waits for the book");
        core.on_ws(WsEvent::Book(synthetic_book(&other, 10.0, 3)));
        if unparked_first {
            core.bot_tick(now_ms());
            let req = *core.bots.waits.keys().next().expect("it went out");
            let mut canceled = send(&mut core, &bot, cancel(asset, &[cid(1)]));
            let early = canceled.try_recv();
            assert!(early.is_err(), "it is on its way: {early:?}");
            core.bot_answer(req, &ExecResult::Resting { oid: 77 });
            let off = core
                .bots
                .waits
                .iter()
                .find(|(_, (_, _, what))| matches!(what, Slot::Cancel { target, .. } if target.oid == 77))
                .map(|(req, _)| *req)
                .expect("the cancel goes out");
            core.bot_answer(off, &ExecResult::Canceled);
            assert_eq!(status(&came(&mut canceled)), "success");
        } else {
            let mut canceled = send(&mut core, &bot, cancel(asset, &[cid(1)]));
            assert_eq!(status(&came(&mut canceled)), "success");
            core.bot_tick(now_ms());
            assert!(core.bots.waits.is_empty(), "nothing goes out");
            assert!(why(&came(&mut placed), 0).contains("canceled"));
        }
        pump(&mut core, &mut rx);
    }
}

/// A person's CANCEL ALL while an order waits for its book: the order does not go out after it.
#[test]
fn an_order_that_waits_does_not_go_out_after_cancel_all() {
    for resumed in [false, true] {
        let mut desk = Paper::new();
        let bot = grant(1, BotMode::Paper);
        listed(&desk.core, &bot);
        let (mut waits, _) = parked(&mut desk, &bot);
        desk.core.on_api(ApiRequest::CancelAll).unwrap();
        pump(&mut desk.core, &mut desk.rx);
        if resumed {
            // the person lets the bots go on at once
            desk.core
                .ext_flags
                .paused
                .store(false, std::sync::atomic::Ordering::SeqCst);
        } else {
            // (what the door does with CANCEL ALL)
            desk.core
                .ext_flags
                .paused
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }
        desk.second_market();
        tick(&mut desk, now_ms());
        let told = came(&mut waits);
        assert_eq!(
            desk.core.paper.orders().count(),
            0,
            "resumed {resumed}: an order sent before CANCEL ALL went out after it: {told}"
        );
    }
}

/// A stop taken off while its entry is on its way or rests: it is said once, and the entry stands without it.
#[test]
fn a_stop_canceled_before_its_entry_fills_never_stands() {
    let mut desk = Paper::new();
    let bot = five(1, BotMode::Paper);
    let entry = desk.limit(true, "9.9", "5", "Gtc", &cid(1));
    let action = group(entry, stop(desk.asset, "9", "sl", "5", &cid(2)));
    let _placed = send(&mut desk.core, &bot, action);
    // the answer to the entry is not read yet
    let mut off = send(&mut desk.core, &bot, cancel(desk.asset, &[cid(2)]));
    pump(&mut desk.core, &mut desk.rx);
    assert_eq!(status(&came(&mut off)), "success");
    prints(&mut desk, "A", 980, 9, 7);
    let t = now_ms();
    tick(&mut desk, t + 2_000);
    assert_eq!(desk.core.bot_v(1, &desk.coin), Decimal::from(5));
    assert_eq!(desk.core.paper.triggers().count(), 0);
}

// ---- no answer in 30 s ----

/// LIVE: the entry is not known for 30 s, its bot sends the group once more, and both answers come late.
#[test]
fn a_group_sent_again_after_30_s_does_not_pass_the_limit() {
    let (mut core, _rx, _ui, coin, asset) = live();
    let bot = five(1, BotMode::Live);
    listed(&core, &bot);
    let entry = json!({ "a": asset, "b": true, "p": "9.9", "s": "5", "r": false, "c": cid(1), "t": { "limit": { "tif": "Gtc" } } });
    let action = group(entry, stop(asset, "9", "sl", "5", &cid(2)));
    let mut first = send(&mut core, &bot, action.clone());
    let req = *core.bots.waits.keys().next().expect("on its way");
    core.bot_expire(now_ms() + 31_000);
    let told = came(&mut first);
    assert!(why(&told, 0).starts_with("unknown"), "{told}");
    let mut again = send(&mut core, &bot, action.clone());
    let told = came(&mut again);
    assert!(why(&told, 0).starts_with("limit max_position"), "{told}");
    assert!(core.bots.waits.is_empty(), "nothing more went out");
    // the answer comes after all, and the entry still counts
    let rests = |oid| ExecResult::Resting { oid };
    core.bot_answer(req, &ExecResult::Batch(vec![rests(77), rests(0)]));
    assert!(core.bots.doubts.is_empty());
    let (buys, _) = core.bots.wall.working(1, &coin);
    assert_eq!(buys, Decimal::from(5));
    let mut again = send(&mut core, &bot, action);
    let told = came(&mut again);
    assert!(why(&told, 0).starts_with("limit max_position"), "{told}");
}

/// LIVE: a cancel of the entry that waited through those 30 s goes out when the entry turns out to rest.
#[test]
fn a_cancel_of_a_group_in_doubt_takes_the_entry_off_and_not_its_stop() {
    let (mut core, _rx, _ui, _coin, asset) = live();
    let bot = five(1, BotMode::Live);
    let entry = json!({ "a": asset, "b": true, "p": "9.9", "s": "5", "r": false, "c": cid(1), "t": { "limit": { "tif": "Gtc" } } });
    let _first = send(
        &mut core,
        &bot,
        group(entry, stop(asset, "9", "sl", "5", &cid(2))),
    );
    let req = *core.bots.waits.keys().next().expect("on its way");
    let mut off = send(&mut core, &bot, cancel(asset, &[cid(1)]));
    core.bot_expire(now_ms() + 31_000);
    let told = came(&mut off);
    assert!(why(&told, 0).starts_with("unknown"), "{told}");
    let rests = |oid| ExecResult::Resting { oid };
    core.bot_answer(req, &ExecResult::Batch(vec![rests(77), rests(78)]));
    let off: Vec<u64> = core
        .bots
        .waits
        .values()
        .filter_map(|(_, _, what)| match what {
            Slot::Cancel { target, .. } => Some(target.oid),
            _ => None,
        })
        .collect();
    assert_eq!(off, [77]);
}

/// PAPER: the clock jumps while a group is on its way. Its entry filled: its stop stands.
#[test]
fn a_group_of_a_jumped_clock_keeps_its_stop() {
    let mut desk = Paper::new();
    let bot = five(1, BotMode::Paper);
    let entry = desk.limit(true, "10.1", "5", "Gtc", &cid(1));
    let action = group(entry, stop(desk.asset, "9", "sl", "5", &cid(2)));
    let mut placed = send(&mut desk.core, &bot, action);
    let t = now_ms();
    desk.core.bot_tick(t + 31_000);
    let told = came(&mut placed);
    assert!(why(&told, 0).starts_with("unknown"), "{told}");
    pump(&mut desk.core, &mut desk.rx);
    tick(&mut desk, t + 32_000);
    tick(&mut desk, t + 34_000);
    assert_eq!(desk.core.bot_v(1, &desk.coin), Decimal::from(5));
    assert_eq!(desk.core.paper.triggers().count(), 1, "its stop stands");
}

// ---- a market without a price ----

/// The answer to a request, also of one that waits for a book: its wait is over at once.
fn soon(desk: &mut Paper, bot: &BotGrant, action: Value) -> Value {
    let said = action.to_string();
    let mut answer = send(&mut desk.core, bot, action);
    pump(&mut desk.core, &mut desk.rx);
    if desk.core.bots.parked_due_now() > 0 {
        println!("waited for a book: {said}");
        tick(desk, now_ms());
    }
    came(&mut answer)
}

/// Nothing opens without a price, everything closes, the other market works on, and with the price back so does this one.
#[test]
fn a_market_without_a_price_locks_a_bot_no_longer_than_it_lasts() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    bot.limits.max_position_usd = 50.0;
    bot.limits.max_total_usd = 100.0;
    listed(&desk.core, &bot);
    let (other, asset) = desk.second_market();
    let on_other = |mut order: Value| {
        order["a"] = json!(asset);
        order
    };
    let bought = on_other(desk.limit(true, "10.1", "4", "Ioc", &cid(1)));
    assert_eq!(why(&soon(&mut desk, &bot, place(bought)), 0), "");
    no_price(&mut desk, &other);
    let order = desk.limit(true, "9.9", "2", "Alo", &cid(2));
    let told = soon(&mut desk, &bot, place(order));
    // (which of the two limits speaks first is not the point: neither can be counted without that price)
    let no = why(&told, 0);
    assert!(
        no.starts_with("limit ") && no.contains("no price of"),
        "{told}"
    );
    // a stop and a cancel are always taken
    let told = soon(&mut desk, &bot, place(stop(asset, "9", "sl", "4", &cid(3))));
    assert_eq!(why(&told, 0), "", "a stop: {told}");
    let told = soon(&mut desk, &bot, cancel(asset, &[cid(3)]));
    assert_eq!(status(&told), "success", "{told}");
    // the price is back (the desk had dropped the book of its first market, which nobody watched)
    desk.second_market();
    desk.quote(10.0);
    let order = desk.limit(true, "9.9", "2", "Alo", &cid(4));
    let told = soon(&mut desk, &bot, place(order));
    assert_eq!(why(&told, 0), "", "{told}");
    let closes = on_other(reduces(desk.limit(false, "9.9", "4", "Ioc", &cid(5))));
    let told = soon(&mut desk, &bot, place(closes));
    assert_eq!(why(&told, 0), "", "{told}");
    assert_eq!(desk.core.bot_v(1, &other), Decimal::ZERO);
}

/// An intent at work while its market has no price and its limit was made smaller: it waits, and goes on.
#[test]
fn an_intent_waits_for_a_price_and_goes_on() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    bot.limits.max_position_usd = 80.0;
    listed(&desk.core, &bot);
    assert_eq!(desk.act(&bot, smart(&desk, "a", 40.0))["status"], "ok");
    let t = now_ms();
    tick(&mut desk, t + 2_000);
    let coin = desk.coin.clone();
    no_price(&mut desk, &coin);
    bot.limits.max_position_usd = 50.0;
    listed(&desk.core, &bot);
    tick(&mut desk, t + 4_000);
    assert!(desk.core.bot_works_open(1, &[], false), "it waits");
    assert_eq!(desk.core.paper.orders().count(), 0, "its order is off");
    desk.quote(10.0);
    for n in 3..8 {
        tick(&mut desk, t + n * 2_000);
    }
    assert!(desk.core.bot_works_open(1, &[], false), "it goes on");
    assert_eq!(desk.core.paper.orders().count(), 1, "its order is back");
}

// ---- a removed bot ----

/// A removed bot takes off its own orders and closes; the person's buttons reach what it left.
#[test]
fn what_a_removed_bot_left_is_in_reach() {
    for by_person in [false, true] {
        let mut desk = Paper::new();
        let bot = five(1, BotMode::Paper);
        listed(&desk.core, &bot);
        let bought = desk.limit(true, "10.1", "5", "Ioc", &cid(1));
        assert_eq!(why(&desk.act(&bot, place(bought)), 0), "");
        let sl = stop(desk.asset, "9", "sl", "5", &cid(2));
        let tp = reduces(desk.limit(false, "11", "5", "Alo", &cid(3)));
        let told = desk.act(&bot, batch(vec![sl, tp]));
        assert_eq!(why(&told, 0) + &why(&told, 1), "", "{told}");
        desk.core.bots.watch.roster.lock().unwrap().clear();
        desk.act(&bot, json!({ "type": "kerfRemoved" }));
        let t = now_ms();
        tick(&mut desk, t + 1_000);
        assert_eq!(desk.core.orders_view().len(), 2, "what closes stays");
        if by_person {
            let flat = ApiRequest::FlattenAll {
                sell_spot: Some(false),
            };
            desk.core.on_api(ApiRequest::CancelAll).unwrap();
            pump(&mut desk.core, &mut desk.rx);
            // (the stop protects the position until it is closed)
            assert_eq!(desk.core.paper.orders().count(), 0, "CANCEL ALL");
            assert_eq!(desk.core.paper.triggers().count(), 1, "CANCEL ALL");
            desk.core.on_api(flat).unwrap();
            pump(&mut desk.core, &mut desk.rx);
            for n in 1..=5 {
                tick(&mut desk, t + 1_000 + n * 2_000);
                desk.core.flatten_tick(t + 1_000 + n * 2_000);
                pump(&mut desk.core, &mut desk.rx);
            }
            assert_eq!(desk.core.orders_view().len(), 0, "FLATTEN ALL");
        } else {
            let told = desk.act(&bot, cancel(desk.asset, &[cid(2), cid(3)]));
            assert_eq!(status(&told), "success", "{told}");
            assert_eq!(desk.core.orders_view().len(), 0);
            let closes = reduces(desk.limit(false, "9.9", "5", "Ioc", &cid(4)));
            assert_eq!(why(&desk.act(&bot, place(closes)), 0), "");
        }
        let coin = desk.coin.clone();
        assert_eq!(desk.core.position_of(&coin), Decimal::ZERO, "{by_person}");
    }
}

// ---- `modify` in PAPER ----

/// The replacement is what it says it is: into one that only reduces, no larger than the position; and back, by the limits.
#[test]
fn a_change_of_the_reduce_only_word_is_taken_as_written() {
    let mut desk = Paper::new();
    let bot = five(1, BotMode::Paper);
    listed(&desk.core, &bot);
    let bought = desk.limit(true, "10.1", "3", "Ioc", &cid(1));
    assert_eq!(why(&desk.act(&bot, place(bought)), 0), "");
    let sold = desk.limit(false, "10.5", "2", "Alo", &cid(2));
    assert_eq!(why(&desk.act(&bot, place(sold)), 0), "");
    let closes = reduces(desk.limit(false, "10.6", "3", "Alo", &cid(3)));
    let told = desk.act(&bot, change(json!(cid(2)), closes));
    assert_eq!(why(&told, 0), "", "{told}");
    let one = |desk: &Paper| {
        let o = desk.core.paper.orders().next().expect("it rests");
        (o.reduce_only, o.sz)
    };
    assert_eq!(one(&desk), (true, Decimal::from(3)));
    // back into one that opens: 9 sold of 3 held is 6 the other way, past the limit
    let opens = desk.limit(false, "10.6", "9", "Alo", &cid(4));
    let told = desk.act(&bot, change(json!(cid(3)), opens));
    assert!(why(&told, 0).starts_with("limit max_position"), "{told}");
    assert_eq!(one(&desk), (true, Decimal::from(3)), "as it was");
    let opens = desk.limit(false, "10.6", "8", "Alo", &cid(5));
    let told = desk.act(&bot, change(json!(cid(3)), opens));
    assert_eq!(why(&told, 0), "", "{told}");
    assert_eq!(one(&desk), (false, Decimal::from(8)));
}

// ---- an intent that ends by a smaller limit ----

/// A smart_maker with a stop is ended by a smaller limit after a part of it filled: the part keeps its stop.
#[test]
fn an_intent_ended_by_a_smaller_limit_leaves_its_stop() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    bot.limits.max_position_usd = 60.0;
    listed(&desk.core, &bot);
    let mut action = smart(&desk, "a", 50.0);
    action["sl_pct"] = json!(5);
    assert_eq!(desk.act(&bot, action)["status"], "ok");
    let t = now_ms();
    for n in 1..=20u64 {
        tick(&mut desk, t + n * 2_000);
        // a print at the price of its quote fills no more than is left of it behind the queue
        let quote = desk.core.paper.orders().next().map(|o| o.px);
        let px = quote.map_or(990, |px| i64::try_from(px * Decimal::from(100)).unwrap());
        prints(&mut desk, "A", px, 2, 2_000 + n);
        let v = desk.core.bot_v(1, &desk.coin);
        if v > Decimal::ZERO {
            break;
        }
    }
    let v = desk.core.bot_v(1, &desk.coin);
    assert!(v > Decimal::ZERO && v < Decimal::from(5), "a part: {v}");
    tick(&mut desk, t + 44_000);
    let stops = |desk: &Paper| -> Decimal { desk.core.paper.triggers().map(|o| o.sz).sum() };
    let before = stops(&desk);
    bot.limits.max_position_usd = 20.0;
    listed(&desk.core, &bot);
    for n in 23..28 {
        tick(&mut desk, t + n * 2_000);
    }
    assert!(!desk.core.bot_works_open(1, &[], false), "ended");
    assert_eq!(
        (before, stops(&desk)),
        (v, v),
        "the stop of what it holds, before and after"
    );
}

// ---- an honest bot, at random ----

/// Random orders, changes and cancels of one bot, each answered before the next: whatever fits its limit by what the
/// exchange shows is not refused for it, and nothing that does not fit goes out.
fn honest(seed: u64) {
    let mut dice = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    let mut roll = move |n: u64| {
        dice ^= dice << 13;
        dice ^= dice >> 7;
        dice ^= dice << 17;
        dice % n
    };
    let mut desk = Paper::new();
    desk.core.bots.feed = broadcast::channel(16).0;
    let bot = five(1, BotMode::Paper);
    listed(&desk.core, &bot);
    let coin = desk.coin.clone();
    let most = Decimal::from(5);
    let t = now_ms();
    let mut trace: Vec<String> = Vec::new();
    for step in 1..=80u64 {
        let v = desk.core.bot_v(1, &coin);
        let mine = desk.core.bot_exit_orders(1, &[]);
        let sum = |buy: bool| -> Decimal {
            let side = mine.iter().filter(|o| !o.reduce_only && o.is_buy == buy);
            side.map(|o| o.sz.parse::<Decimal>().unwrap()).sum()
        };
        let buy = roll(2) == 0;
        let sz = 1 + roll(10);
        let (tif, px) = match (roll(3), buy) {
            (0, true) => ("Ioc", "10.1"),
            (0, false) => ("Ioc", "9.9"),
            (_, true) => ("Alo", ["9.9", "9.95"][roll(2) as usize]),
            (_, false) => ("Alo", ["10.1", "10.05"][roll(2) as usize]),
        };
        let sz_text = if sz == 1 {
            "2".to_string()
        } else {
            sz.to_string()
        };
        let size: Decimal = sz_text.parse().unwrap();
        let order = desk.limit(buy, px, &sz_text, tif, &cid(step));
        let held = if buy { v + sum(true) } else { sum(false) - v };
        let (action, after) = match roll(10) {
            0..=4 => (place(order), Some(held + size)),
            5..=6 => match mine.iter().find(|o| !o.reduce_only && o.is_buy == buy) {
                Some(old) => {
                    // (it counts beside the one it replaces: docs/bots.md)
                    (change(json!(old.oid), order), Some(held + size))
                }
                None => continue,
            },
            7..=8 => match mine.first() {
                Some(old) => (
                    json!({ "type": "cancel", "cancels": [{ "a": desk.asset, "o": old.oid }] }),
                    None,
                ),
                None => continue,
            },
            _ => {
                let closes = if v > Decimal::ZERO {
                    desk.limit(false, "9.9", &v.normalize().to_string(), "Ioc", &cid(step))
                } else if v < Decimal::ZERO {
                    let all = (-v).normalize().to_string();
                    desk.limit(true, "10.1", &all, "Ioc", &cid(step))
                } else {
                    continue;
                };
                (place(reduces(closes)), None)
            }
        };
        let told = desk.act(&bot, action.clone());
        let no = why(&told, 0);
        trace.push(format!(
            "held {v}, buys {}, sells {}: {action} -> {told}",
            sum(true),
            sum(false)
        ));
        let limited = no.starts_with("limit ");
        let last = || trace[trace.len().saturating_sub(8)..].join("\n");
        match after {
            Some(after) if after <= most => {
                assert!(!limited, "seed {seed}, step {step}: refused\n{}", last())
            }
            Some(_) => assert!(limited, "seed {seed}, step {step}: let out\n{}", last()),
            None => assert!(!limited, "seed {seed}, step {step}: held\n{}", last()),
        }
        if roll(4) == 0 {
            prints(
                &mut desk,
                if roll(2) == 0 { "A" } else { "B" },
                [980, 1020][roll(2) as usize],
                (1 + roll(8)) as i64,
                seed.wrapping_mul(1_000) + step,
            );
        }
        // the desk looks at its orders between two requests of the bot
        tick(&mut desk, t + step * 10_000);
    }
}

#[test]
fn whatever_fits_the_limit_is_not_refused_for_it() {
    for seed in seeds(40) {
        honest(seed);
    }
}

/// LIVE: the bot told "unknown, check orderStatus by cloid" of each order of its group asks as told: while nobody
/// knows, it is not told that the order does not exist, for it would send it once more.
#[test]
fn a_group_in_doubt_is_not_told_as_never_placed() {
    let (mut core, _rx, _ui, _coin, asset) = live();
    let bot = grant(1, BotMode::Live);
    listed(&core, &bot);
    let entry = json!({ "a": asset, "b": true, "p": "9.9", "s": "2", "r": false, "c": cid(1), "t": { "limit": { "tif": "Gtc" } } });
    let action = group(entry, stop(asset, "9", "sl", "2", &cid(2)));
    let mut first = send(&mut core, &bot, action);
    let req = *core.bots.waits.keys().next().expect("on its way");
    core.bot_expire(now_ms() + 31_000);
    let told = came(&mut first);
    assert!(why(&told, 0).starts_with("unknown"), "{told}");
    let mut asked = Vec::new();
    for n in [1, 2] {
        let (reply, mut answer) = oneshot::channel();
        let ask = json!({ "type": "orderStatus", "user": "0x0", "oid": cid(n) });
        core.bot_info(bot.clone(), ask, reply);
        let now = answer.try_recv();
        if let Ok(Ok(told)) = &now {
            assert_ne!(told["status"], "unknownOid", "order {n}");
        }
        asked.push((n, now.is_err().then_some(answer)));
    }
    let rests = |oid| ExecResult::Resting { oid };
    core.bot_answer(req, &ExecResult::Batch(vec![rests(77), rests(78)]));
    for (n, answer) in asked {
        if let Some(Ok(Ok(told))) = answer.map(|mut a| a.try_recv()) {
            assert_ne!(told["status"], "unknownOid", "order {n}: {told}");
        }
    }
}

/// A person gives the market to another bot by its list: a bot with no list opens nothing more there, neither by an
/// order nor by an intent that is at work ("while the bot may open nothing on that market it pulls its quote").
#[test]
fn an_intent_opens_nothing_on_a_market_given_to_another_bot() {
    let mut desk = Paper::new();
    let bot = grant(1, BotMode::Paper);
    listed(&desk.core, &bot);
    assert_eq!(desk.act(&bot, smart(&desk, "a", 40.0))["status"], "ok");
    let t = now_ms();
    tick(&mut desk, t + 2_000);
    assert_eq!(desk.core.paper.orders().count(), 1, "it quotes");
    let mut other = grant(2, BotMode::Paper);
    other.coins = vec![desk.coin.clone()];
    desk.core.bots.watch.roster.lock().unwrap().push(other);
    let refused = desk.act(&bot, place(desk.limit(true, "9.9", "2", "Alo", &cid(1))));
    assert!(why(&refused, 0).starts_with("limit markets"), "{refused}");
    for n in 2..6 {
        tick(&mut desk, t + n * 2_000);
    }
    assert_eq!(
        desk.core.paper.orders().count(),
        0,
        "its intent quotes on where its orders are refused: {refused}"
    );
}

/// A slice of the whole limit places its pieces, and none of them is refused for the ones before it.
#[test]
fn a_slice_of_the_whole_limit_places_its_pieces() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    bot.limits.max_position_usd = 70.0;
    listed(&desk.core, &bot);
    let action = json!({ "type": "kerfIntent", "intent": "slice", "client_id": "whole", "coin": desk.coin,
        "side": "buy", "usd": 70, "duration_s": 600, "end": "cancel" });
    let told = desk.act(&bot, action);
    assert_eq!(told["status"], "ok", "{told}");
    let coin = desk.coin.clone();
    let start = now_ms();
    let id = *desk.core.twaps.keys().next().unwrap();
    for second in 1..=700u64 {
        // the engine's clock moves a second at a time at most
        let at = start + second * 1_000;
        if let Some(slice) = desk.core.twaps.get_mut(&id) {
            let commands = slice.on_tick(at);
            desk.core.run_cmds(Owner::Twap(id), commands);
        }
        tick(&mut desk, at);
        prints(&mut desk, "A", 980, 1, 5_000 + second);
    }
    let held = desk.core.bot_v(1, &coin);
    let view = desk.ask(&bot, json!({ "type": "kerfIntent", "client_id": "whole" }));
    assert!(
        held > Decimal::from(6) && held <= Decimal::from(7),
        "it bought {held} of 7: {view:?}"
    );
    assert!(!desk.core.bot_works_open(1, &[], false), "done");
}
