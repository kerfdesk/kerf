// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A third reading, of what the desk does by itself with the orders of a bot: what it takes off after a close, how often
//! it asks for it, what it leaves alone, and what the index of the orders at rest says after the list was replaced.

use super::super::super::core_bot_leftovers_tests::{
    act, live_bot, live_order, pass, pause, Stage,
};
use super::super::super::mock_exchange_tests::LiveDesk;
use super::*;
use crate::mock_exchange::MockExchange;

const PLENTY: u32 = 1_000_000;

/// A bot that may hold `usd` on a market that trades at 10, known to the desk.
fn holder(desk: &Paper, id: u32, usd: f64) -> BotGrant {
    let mut bot = grant(id, BotMode::Paper);
    bot.limits.max_position_usd = usd;
    listed(&desk.core, &bot);
    bot
}

fn goes(desk: &mut Paper, bot: &BotGrant, order: Value) {
    let told = desk.act(bot, place(order));
    assert_eq!(why(&told, 0), "", "{told}");
}

fn closes(desk: &Paper, buy: bool, sz: &str, n: u64) -> Value {
    let px = if buy { "10.1" } else { "9.9" };
    let mut order = desk.limit(buy, px, sz, "Ioc", &cid(n));
    order["r"] = json!(true);
    order
}

/// Short 5 with a bid of 10 that turns it round, at a limit of 5.
fn turning(desk: &mut Paper, bot: &BotGrant) {
    let short = desk.limit(false, "9.9", "5", "Ioc", &cid(1));
    goes(desk, bot, short);
    let bid = desk.limit(true, "9.9", "10", "Alo", &cid(2));
    goes(desk, bot, bid);
}

/// The cancels the desk sends in three seconds while the exchange refuses each of them, and what the bot is told.
/// `elsewhere`: another bot has a stop at rest on another market.
fn refused_for_three_seconds(elsewhere: bool) -> (u32, usize) {
    let mut desk = Paper::new();
    let bot = holder(&desk, 1, 50.0);
    if elsewhere {
        let (_, asset) = desk.second_market();
        let other = holder(&desk, 2, 50.0);
        let mut long = desk.limit(true, "10.1", "2", "Ioc", &cid(101));
        long["a"] = json!(asset);
        goes(&mut desk, &other, long);
        desk.second_market();
        goes(&mut desk, &other, stop(asset, "9", "sl", "2", &cid(102)));
        desk.quote(10.0);
    }
    turning(&mut desk, &bot);
    desk.core.bots.refuse_cancels = PLENTY;
    let close = closes(&desk, true, "5", 3);
    goes(&mut desk, &bot, close);
    pass(&mut desk, 3_000);
    let sent = PLENTY - desk.core.bots.refuse_cancels;
    (sent, taken_off(&mut desk, &bot).len())
}

/// `AGAIN_MS`: what still rests a second after its cancel is canceled again.
#[test]
fn a_take_off_that_is_refused_goes_again_once_a_second() {
    let (beside, _) = refused_for_three_seconds(true);
    assert!((2..=4).contains(&beside), "with a stop elsewhere: {beside}");
    let (alone, _) = refused_for_three_seconds(false);
    assert!(
        (2..=4).contains(&alone),
        "{alone} cancels of one order in three seconds, and {beside} when a stop of another bot rests somewhere"
    );
}

#[test]
fn a_bot_is_told_once_of_an_order_that_is_taken_off() {
    let (_, told) = refused_for_three_seconds(true);
    assert_eq!(told, 1, "one order, told {told} times in three seconds");
}

/// The exchange takes cancels again: the order goes, and the bot is within its limit.
#[test]
fn a_refused_take_off_is_carried_out_in_the_end() {
    let mut desk = Paper::new();
    let bot = holder(&desk, 1, 50.0);
    turning(&mut desk, &bot);
    desk.core.bots.refuse_cancels = 2;
    let close = closes(&desk, true, "5", 3);
    goes(&mut desk, &bot, close);
    pass(&mut desk, 4_000);
    assert!(desk.core.bot_exit_orders(1, &[]).is_empty());
    assert!(!desk.core.bots.excess.waits());
}

/// A stop that is not reduce-only is the stop of the position all the same (`no_stop` counts it as one): what is over
/// goes from the bids first.
#[test]
fn the_stop_of_what_is_left_is_not_taken_off_while_a_bid_can_go() {
    let mut desk = Paper::new();
    let bot = holder(&desk, 1, 100.0);
    let short = desk.limit(false, "9.9", "10", "Ioc", &cid(1));
    goes(&mut desk, &bot, short);
    let mut sl = stop(desk.asset, "11", "sl", "10", &cid(2));
    (sl["b"], sl["r"]) = (json!(true), json!(false));
    goes(&mut desk, &bot, sl);
    let bid = desk.limit(true, "9.9", "10", "Alo", &cid(3));
    goes(&mut desk, &bot, bid);
    let close = closes(&desk, true, "2", 4);
    goes(&mut desk, &bot, close);
    pass(&mut desk, 1_000);
    assert_eq!(desk.core.bot_v(1, &desk.coin), Decimal::from(-8));
    let left = desk.core.bot_exit_orders(1, &[]);
    assert!(
        left.iter().any(|o| o.trigger_px.is_some()),
        "short 8 with no stop, and the bid still rests: {left:?}"
    );
}

/// The bot closes and sends the same short again before the first answer: whatever goes, it is within its limit.
#[test]
fn an_order_that_is_within_the_limit_again_at_once() {
    let mut desk = Paper::new();
    let bot = holder(&desk, 1, 50.0);
    turning(&mut desk, &bot);
    let close = closes(&desk, true, "5", 3);
    let again = desk.limit(false, "9.9", "5", "Ioc", &cid(4));
    let mut first = send(&mut desk.core, &bot, place(close));
    let mut second = send(&mut desk.core, &bot, place(again));
    pump(&mut desk.core, &mut desk.rx);
    let (first, second) = (came(&mut first), came(&mut second));
    pass(&mut desk, 1_000);
    let v = desk.core.bot_v(1, &desk.coin);
    let bids = desk.core.bots.wall.working(1, &desk.coin).0;
    let told = taken_off(&mut desk, &bot).len();
    println!("holds {v}, bids {bids}, told {told}: {first} {second}");
    assert!(v + bids <= Decimal::from(5));
}

/// A person's FLATTEN of the market closes the bot's position as well.
#[test]
fn a_position_a_person_flattened_leaves_nothing_over() {
    let mut desk = Paper::new();
    let bot = holder(&desk, 1, 50.0);
    turning(&mut desk, &bot);
    let coin = desk.coin.clone();
    desk.core.on_api(ApiRequest::Flatten { coin }).unwrap();
    pump(&mut desk.core, &mut desk.rx);
    pass(&mut desk, 1_000);
    assert_eq!(desk.core.position_of(&desk.coin), Decimal::ZERO);
    let state = json!({ "type": "kerfState", "kerfGateway": true });
    let state = desk.ask(&bot, state).unwrap();
    let left = desk.core.bot_exit_orders(1, &[]);
    assert!(left.is_empty(), "{left:?}, {}", state["events"]);
}

/// What a person has at rest on the market, the bot's order that only closes, its order on the other side and its
/// orders on another market stay.
#[test]
fn only_the_bots_own_orders_of_that_side_and_market_go() {
    let mut desk = Paper::new();
    let (_, elsewhere) = desk.second_market();
    let bot = holder(&desk, 1, 50.0);
    turning(&mut desk, &bot);
    let mut other = desk.limit(true, "9.9", "5", "Alo", &cid(21));
    other["a"] = json!(elsewhere);
    goes(&mut desk, &bot, other);
    let ask = desk.limit(false, "11", "1", "Alo", &cid(22));
    let told = desk.act(&bot, place(ask));
    let asks = usize::from(why(&told, 0).is_empty());
    let mut sl = stop(desk.asset, "11", "sl", "5", &cid(23));
    sl["b"] = json!(true);
    goes(&mut desk, &bot, sl);
    let (req_id, coin, asset) = (desk.core.next_manual_req(), desk.coin.clone(), desk.asset);
    let by_hand = ExecCmd::Place {
        req_id,
        coin,
        asset,
        is_buy: true,
        px: Decimal::new(95, 1),
        sz: Decimal::from(30),
        tif: Tif::Alo,
        reduce_only: false,
        cloid: make_cloid(0, 1, 4_242),
    };
    desk.core.exec(Owner::Manual, by_hand);
    pump(&mut desk.core, &mut desk.rx);
    let before = desk.core.orders_view().len();
    assert_eq!(before, 4 + asks);
    let close = closes(&desk, true, "2", 24);
    goes(&mut desk, &bot, close);
    pass(&mut desk, 1_000);
    let left = desk.core.orders_view();
    assert_eq!(left.len(), before - 1, "{left:?}");
    let bid = Cloid::from_hex(&cid(2));
    assert!(left.iter().all(|o| o.cloid != bid), "{left:?}");
}

/// Closed one coin at a time, and the bids small: after each part the bot is within its limit, and no more went than had to.
#[test]
fn a_position_closed_in_parts_takes_off_a_part_each_time() {
    let mut desk = Paper::new();
    let bot = holder(&desk, 1, 100.0);
    let short = desk.limit(false, "9.9", "10", "Ioc", &cid(1));
    goes(&mut desk, &bot, short);
    for n in 0..10 {
        let bid = desk.limit(true, &format!("9.{}", 90 - n), "2", "Alo", &cid(10 + n));
        goes(&mut desk, &bot, bid);
    }
    for part in 1..=5 {
        let close = closes(&desk, true, "2", 30 + part);
        goes(&mut desk, &bot, close);
        pass(&mut desk, 300);
        let v = desk.core.bot_v(1, &desk.coin);
        let bids = desk.core.bots.wall.working(1, &desk.coin).0;
        assert_eq!(v + bids, Decimal::from(10), "part {part}: {v} and {bids}");
    }
    assert_eq!(taken_off(&mut desk, &bot).len(), 5);
}

/// An exit takes the bot's orders off itself: the desk sends no second cancel and says nothing of its own.
#[test]
fn an_exit_is_left_to_do_its_work() {
    let mut desk = Paper::new();
    let bot = holder(&desk, 1, 50.0);
    turning(&mut desk, &bot);
    let mut told = send(
        &mut desk.core,
        &bot,
        json!({ "type": "kerfExit", "flatten": true }),
    );
    pass(&mut desk, 3_000);
    let told = came(&mut told);
    assert_eq!(desk.core.bot_v(1, &desk.coin), Decimal::ZERO, "{told}");
    assert!(desk.core.bot_exit_orders(1, &[]).is_empty());
    assert!(taken_off(&mut desk, &bot).is_empty());
}

/// The bot takes the order off itself while the desk's cancel of it was refused: that ends the matter.
#[test]
fn the_bots_own_cancel_ends_it() {
    let mut desk = Paper::new();
    let bot = holder(&desk, 1, 50.0);
    turning(&mut desk, &bot);
    desk.core.bots.refuse_cancels = 1;
    let close = closes(&desk, true, "5", 3);
    goes(&mut desk, &bot, close);
    let told = desk.act(&bot, cancel(desk.asset, &[cid(2)]));
    assert_eq!(status(&told), "success", "{told}");
    pass(&mut desk, 1_000);
    assert!(!desk.core.bots.excess.waits());
    assert_eq!(taken_off(&mut desk, &bot).len(), 1);
}

/// A hundred bots whose positions go in the same moment: each has one order taken off, by one request.
#[test]
fn a_hundred_bots_closed_at_once() {
    const BOTS: usize = 100;
    crate::bot_wall::tests::WALK_TOO.set(false);
    let (mut core, mut rx, _ui) = offline_core(BOTS);
    core.bots.feed = broadcast::channel(16).0;
    let markets: Vec<(String, u32)> = core
        .universe
        .markets
        .iter()
        .map(|m| (m.coin.clone(), m.asset_id))
        .collect();
    let mut bots = Vec::new();
    for (n, (coin, asset)) in markets.iter().enumerate() {
        core.on_ws(WsEvent::Book(synthetic_book(coin, 10.0, 3)));
        let ctx = AssetCtx {
            mark_px: 10.0,
            oracle_px: 10.0,
            mid_px: Some(10.0),
            ..AssetCtx::default()
        };
        let coin = coin.clone();
        core.on_ws(WsEvent::AssetCtx { coin, ctx });
        pump(&mut core, &mut rx);
        let mut bot = grant(n as u32 + 1, BotMode::Paper);
        bot.coins = vec![markets[n].0.clone()];
        bot.limits.max_position_usd = 50.0;
        listed(&core, &bot);
        let order = |buy: bool, px: &str, sz: &str, tif: &str, k: usize| {
            json!({ "a": asset, "b": buy, "p": px, "s": sz, "r": false, "c": cid((n * 10 + k) as u64),
                "t": { "limit": { "tif": tif } } })
        };
        for one in [
            order(false, "9.9", "5", "Ioc", 1),
            order(true, "9.9", "10", "Alo", 2),
        ] {
            let mut answer = send(&mut core, &bot, place(one));
            pump(&mut core, &mut rx);
            let told = came(&mut answer);
            assert_eq!(why(&told, 0), "", "{told}");
        }
        bots.push((bot, *asset));
    }
    assert_eq!(core.orders_view().len(), BOTS);
    core.bots.refuse_cancels = PLENTY;
    for (n, (bot, asset)) in bots.iter().enumerate() {
        let close = json!({ "a": asset, "b": true, "p": "10.1", "s": "5", "r": true, "c": cid((n * 10 + 3) as u64),
            "t": { "limit": { "tif": "Ioc" } } });
        core.on_ws(WsEvent::Book(synthetic_book(&markets[n].0, 10.0, 3)));
        let _answer = send(&mut core, bot, place(close));
        pump(&mut core, &mut rx);
    }
    let sent = PLENTY - core.bots.refuse_cancels;
    assert_eq!(sent as usize, BOTS, "one cancel each");
    // and with the exchange taking them, all are gone within two seconds of the desk's clock
    core.bots.refuse_cancels = 0;
    let t = now_ms();
    for step in 1..=20 {
        core.bot_tick(t + step * 100);
        pump(&mut core, &mut rx);
    }
    assert_eq!(core.orders_view().len(), 0);
}

// ---- an order that waits for its book ----

/// PAUSE BOTS while an order waits: it is refused when its book comes. A FLATTEN of one market takes no order off, so
/// what waits goes out after it.
#[test]
fn what_waits_for_a_book_under_pause_and_after_a_flatten_of_its_market() {
    for paused in [true, false] {
        let mut desk = Paper::new();
        let bot = grant(1, BotMode::Paper);
        listed(&desk.core, &bot);
        let (mut waits, _) = parked(&mut desk, &bot);
        if paused {
            let mut now = bot.clone();
            now.kept.pause_all = true;
            listed(&desk.core, &now);
        } else {
            let coin = desk.core.universe.markets[1].coin.clone();
            println!("{:?}", desk.core.on_api(ApiRequest::Flatten { coin }));
            pump(&mut desk.core, &mut desk.rx);
        }
        desk.second_market();
        tick(&mut desk, now_ms());
        let told = came(&mut waits);
        let rests = desk.core.paper.orders().count();
        assert_eq!(rests, usize::from(!paused), "{told}");
    }
}

// ---- `scheduleCancel` ----

/// LIVE: an order the exchange never answers. The time comes, the bot's orders are taken off, and neither the time nor
/// the exit waits for that answer for ever: the bot can ask for its next time.
#[test]
fn a_time_with_an_order_nobody_answers() {
    let (mut core, mut rx, _ui, _coin, asset) = live();
    let bot = grant(1, BotMode::Live);
    listed(&core, &bot);
    let order = json!({ "a": asset, "b": true, "p": "9.9", "s": "2", "r": false, "c": cid(1), "t": { "limit": { "tif": "Alo" } } });
    let mut answer = send(&mut core, &bot, place(order));
    assert!(answer.try_recv().is_err(), "nobody answers");
    let schedule = |at: u64| json!({ "type": "scheduleCancel", "time": at });
    let t = now_ms();
    let _told = send(&mut core, &bot, schedule(t + 6_000));
    for step in 1..=60 {
        core.bot_tick(t + step * 1_000);
        pump(&mut core, &mut rx);
    }
    assert!(
        core.bots.exits.is_empty(),
        "the exit goes on after a minute"
    );
    let mut again = send(&mut core, &bot, schedule(now_ms() + 60_000));
    let told = came(&mut again);
    assert!(
        told["status"] == "ok" || why(&told, 0).contains("switch is off"),
        "{told}"
    );
}

// ---- the index of the orders at rest ----

/// The list of LIVE replaced as a whole and by one: orders of the bot, one with no client id, one on another market, and
/// the owner known only after the order came to rest. Each question is asked of the whole list as well
/// (`same_as_walked`).
#[test]
fn the_index_after_the_list_was_replaced() {
    let (mut core, mut rx, _ui, coin, _) = live();
    let second = core.universe.markets[1].coin.clone();
    let bot = grant(1, BotMode::Live);
    listed(&core, &bot);
    let cloid = |n: u64| Cloid::from_hex(&cid(n)).unwrap();
    let line = |coin: &str, oid: u64, n: Option<u64>, reduce: bool, status: &str| {
        let mut order = json!({ "coin": coin, "side": "B", "limitPx": "9.5", "sz": "3", "oid": oid,
            "timestamp": now_ms() - 120_000, "origSz": "3", "reduceOnly": reduce });
        if let Some(n) = n {
            order["cloid"] = json!(cid(n));
        }
        let all = json!([{ "status": status, "statusTimestamp": now_ms(), "order": order }]);
        WsEvent::OrderUpdates(serde_json::from_value(all).unwrap())
    };
    let count = |core: &Core| {
        (
            core.bot_orders_of(1).len(),
            core.bot_closing_orders(None).len(),
            core.bot_resting_on(&coin, |_| true),
            core.bot_resting_on(&second, |_| true),
        )
    };
    core.on_ws(line(&coin, 501, Some(1), false, "open"));
    core.on_ws(line(&coin, 502, None, true, "open"));
    core.on_ws(line(&second, 503, Some(3), true, "open"));
    assert_eq!(count(&core), (0, 0, None, None), "whose is not known yet");
    core.bots.cloids.insert(cloid(1), (1, None));
    core.bots.cloids.insert(cloid(3), (1, None));
    assert_eq!(count(&core), (2, 1, Some(1), Some(1)));
    // the answer of a re-sync takes the place of the list: with one order more, and one with a new size
    let mut orders: Vec<OrderView> = core.live_orders.values().cloned().collect();
    let mut more = orders.iter().find(|o| o.oid == 501).unwrap().clone();
    (more.oid, more.cloid, more.coin) = (504, Some(cloid(4)), second.clone());
    core.bots.cloids.insert(cloid(4), (1, None));
    orders.push(more);
    orders.iter_mut().for_each(|o| o.sz = "2".into());
    core.on_resync(ResyncSnapshot {
        dexs: None,
        reason: "periodic check",
        requested_ms: now_ms(),
        expected: Vec::new(),
        orders: Some(orders),
        fills: Some(Vec::new()),
    });
    pump(&mut core, &mut rx);
    assert_eq!(count(&core), (3, 1, Some(1), Some(1)));
    assert!(core.bot_orders_of(1).iter().all(|o| o.sz == "2"));
    core.on_ws(line(&second, 503, Some(3), true, "canceled"));
    core.on_ws(line(&second, 504, Some(4), false, "filled"));
    assert_eq!(count(&core), (1, 0, Some(1), None));
    // to PAPER and back
    core.exec_mode = ExecMode::Paper;
    assert_eq!(count(&core), (0, 0, None, None));
    core.exec_mode = ExecMode::Live;
    assert_eq!(count(&core), (1, 0, Some(1), None));
    // the whole list emptied by hand, as a change of the account does
    core.live_orders = Default::default();
    assert_eq!(count(&core), (0, 0, None, None));
}

/// PAPER: `batchModify` over two markets, one leg refused, and a part filled.
#[test]
fn the_index_after_changes_of_many_orders() {
    let mut desk = Paper::new();
    let (_, elsewhere) = desk.second_market();
    let bot = holder(&desk, 1, 100.0);
    let mut there = desk.limit(true, "9.5", "2", "Alo", &cid(2));
    there["a"] = json!(elsewhere);
    let here = desk.limit(true, "9.9", "4", "Alo", &cid(1));
    goes(&mut desk, &bot, here);
    goes(&mut desk, &bot, there.clone());
    there["p"] = json!("9.6");
    let changes = json!({ "type": "batchModify", "modifies": [
        { "oid": cid(1), "order": desk.limit(true, "9.8", "3", "Alo", &cid(1)) },
        { "oid": cid(2), "order": there },
        { "oid": cid(9), "order": desk.limit(true, "9.7", "1", "Alo", &cid(9)) },
    ]});
    let told = desk.act(&bot, changes);
    let mine = desk.core.bot_orders_of(1);
    assert_eq!(mine.len(), 2, "{told}: {mine:?}");
    let coin = desk.coin.clone();
    let trade = hl_core::ws::Trade {
        coin: coin.clone(),
        side: "A".into(),
        px: Decimal::new(979, 2),
        sz: Decimal::from(1),
        time: now_ms(),
        tid: 1,
        users: None,
    };
    desk.core.on_ws(WsEvent::Trades(vec![trade]));
    pump(&mut desk.core, &mut desk.rx);
    let v = desk.core.bot_v(1, &coin);
    let (bids, _) = desk.core.bots.wall.working(1, &coin);
    assert_eq!(v + bids, Decimal::from(3), "holds {v}, bids {bids}");
}

// ---- LIVE, on the mock exchange ----

fn sized(buy: bool, px: &str, sz: &str, tif: &str, reduce: bool, n: usize) -> Value {
    let mut order = live_order(buy, px, tif, reduce, n);
    order["s"] = json!(sz);
    order
}

fn stop_of(buy: bool, at: &str, px: &str, sz: &str, n: usize) -> Value {
    let mut stop = sized(buy, px, sz, "Gtc", true, n);
    stop["t"] = json!({ "trigger": { "isMarket": true, "triggerPx": at, "tpsl": "sl" } });
    stop
}

/// Short 0.02 ETH with its stop at 2100 and a bid of 0.04 at 1950, at a limit of $50.
async fn live_turning(desk: &LiveDesk, me: &BotGrant) {
    let short = act(
        desk,
        me,
        place(sized(false, "1900", "0.02", "Ioc", false, 1)),
    )
    .await;
    assert!(status(&short).get("filled").is_some(), "{short}");
    pause(1_500).await;
    let both = batch(vec![
        stop_of(true, "2100", "2200", "0.02", 2),
        sized(true, "1950", "0.04", "Gtc", false, 3),
    ]);
    let both = act(desk, me, both).await;
    assert_eq!(why(&both, 0) + &why(&both, 1), "", "{both}");
    pause(500).await;
}

fn turner(id: u32) -> BotGrant {
    let mut me = live_bot(id);
    me.limits.max_position_usd = 50.0;
    me
}

/// Requests to the exchange that cancel, from the `from`-th request on.
fn cancels(mock: &MockExchange, from: usize) -> usize {
    let all = mock.requests();
    let kinds = all.iter().skip(from).map(|r| r.action["type"].clone());
    kinds
        .filter(|k| *k == "cancel" || *k == "cancelByCloid")
        .count()
}

fn through_the_stop(mock: &MockExchange) {
    mock.set_book("ETH", &[("2108", "5")], &[("2110", "5")]);
}

async fn until_no_orders(mock: &MockExchange) {
    for _ in 0..75 {
        if mock.orders().is_empty() {
            return;
        }
        pause(200).await;
    }
    panic!("still at rest: {:?}", mock.orders().len());
}

/// What the desk lists, and what rests on the exchange, `secs` seconds from now at the latest when nothing rests.
async fn both_lists(desk: &LiveDesk, mock: &MockExchange, secs: u64) -> (usize, usize) {
    for _ in 0..secs * 5 {
        if mock.orders().is_empty() {
            break;
        }
        pause(200).await;
    }
    let listed = desk.state()["orders"].as_array().map_or(0, Vec::len);
    (listed, mock.orders().len())
}

/// The exchange answers three requests with 429 while the position closes, and takes every request after them. (The
/// cancel goes out at most once a second: a slow machine only sends less.)
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_take_off_refused_with_429_is_carried_out_in_the_end() {
    let stage = Stage::new().await;
    let me = turner(401);
    let desk = stage.desk(&me).await;
    live_turning(&desk, &me).await;
    let from = stage.mock.requests().len();
    stage.mock.fail_exchange(429, 3, false);
    through_the_stop(&stage.mock);
    let (listed, rest) = both_lists(&desk, &stage.mock, 20).await;
    let sent = cancels(&stage.mock, from);
    super::super::super::mock_chaos_tests::stop(desk).await;
    assert_eq!(
        rest, 0,
        "20 s after the stop fired the bid over the limit rests on the exchange, the desk lists {listed} orders and has sent {sent} cancels"
    );
}

/// The same three answers to a person's CANCEL ALL.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_cancel_all_refused_with_429_is_carried_out_in_the_end() {
    let stage = Stage::new().await;
    let me = turner(404);
    let desk = stage.desk(&me).await;
    let bid = act(
        &desk,
        &me,
        place(sized(true, "1950", "0.02", "Gtc", false, 1)),
    )
    .await;
    assert_eq!(why(&bid, 0), "", "{bid}");
    pause(500).await;
    let from = stage.mock.requests().len();
    stage.mock.fail_exchange(429, 3, false);
    let told = desk.handle.request(ApiRequest::CancelAll).await;
    let (listed, rest) = both_lists(&desk, &stage.mock, 20).await;
    let sent = cancels(&stage.mock, from);
    super::super::super::mock_chaos_tests::stop(desk).await;
    assert_eq!(
        rest, 0,
        "20 s after CANCEL ALL ({told:?}) the bid rests on the exchange, the desk lists {listed} orders and has sent {sent} cancels"
    );
}

/// The cancel is carried out, and the stream says so three seconds later.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_take_off_whose_news_is_late_is_not_sent_again_and_again() {
    let stage = Stage::new().await;
    let me = turner(402);
    let desk = stage.desk(&me).await;
    live_turning(&desk, &me).await;
    let from = stage.mock.requests().len();
    stage.mock.late_order_updates(3_000);
    through_the_stop(&stage.mock);
    pause(4_000).await;
    let sent = cancels(&stage.mock, from);
    until_no_orders(&stage.mock).await;
    super::super::super::mock_chaos_tests::stop(desk).await;
    assert!((1..=5).contains(&sent), "{sent} cancels of one order");
}

/// The answer to the cancel is lost, once carried out and once not: the order goes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_take_off_whose_answer_is_lost() {
    for applied in [true, false] {
        let stage = Stage::new().await;
        let me = turner(403);
        let desk = stage.desk(&me).await;
        live_turning(&desk, &me).await;
        stage.mock.duplicate_fills(true);
        let from = stage.mock.requests().len();
        stage.mock.fail_exchange(502, 1, applied);
        through_the_stop(&stage.mock);
        until_no_orders(&stage.mock).await;
        pause(1_500).await;
        assert_eq!(stage.mock.position("ETH"), Decimal::ZERO);
        let sent = cancels(&stage.mock, from);
        super::super::super::mock_chaos_tests::stop(desk).await;
        assert!((1..=5).contains(&sent), "applied {applied}: {sent} cancels");
    }
}

/// The bot turns round and sends its new stop with the next request, and the exchange answers late: the new stop stays
/// from the moment it lies, and the old one does no harm.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_the_stop_of_the_new_side_stays() {
    let stage = Stage::new().await;
    let me = live_bot(404);
    let desk = stage.desk(&me).await;
    let long = act(
        &desk,
        &me,
        place(sized(true, "2100", "0.02", "Ioc", false, 1)),
    )
    .await;
    assert!(status(&long).get("filled").is_some(), "{long}");
    pause(1_500).await;
    let sl = act(&desk, &me, place(stop_of(false, "1900", "1800", "0.02", 2))).await;
    assert!(status(&sl).get("resting").is_some(), "{sl}");
    stage.mock.delay_answers(1_500);
    let turn = async {
        let short = place(sized(false, "1900", "0.04", "Ioc", false, 3));
        let short = act(&desk, &me, short).await;
        let sl = place(stop_of(true, "2100", "2200", "0.02", 4));
        (short, act(&desk, &me, sl).await)
    };
    let ((short, sl), gone) = tokio::join!(turn, async {
        // the new stop, once it lies, is there at every look
        let (mut lay, mut gone) = (false, 0);
        for _ in 0..60 {
            let stops = stage.mock.orders();
            let covered = stops.iter().any(|o| o.is_buy && o.trigger_px.is_some());
            lay |= covered;
            gone += usize::from(lay && !covered);
            pause(100).await;
        }
        gone
    });
    assert!(status(&short).get("filled").is_some(), "{short}");
    assert!(status(&sl).get("resting").is_some(), "{sl}");
    // nobody else is on the market: the old one may stay, and it opens nothing when the price is there
    stage
        .mock
        .set_book("ETH", &[("1889", "5")], &[("1891", "5")]);
    pause(2_000).await;
    let left = stage.mock.orders();
    let held = stage.mock.position("ETH");
    super::super::super::mock_chaos_tests::stop(desk).await;
    let at: Vec<_> = left.iter().map(|o| (o.is_buy, o.trigger_px)).collect();
    assert!(at.iter().any(|(buy, at)| *buy && at.is_some()), "{at:?}");
    assert_eq!(held, Decimal::new(-2, 2), "the old stop traded: {at:?}");
    assert_eq!(gone, 0, "looks without the new stop after it lay");
}

// ---- the fixes of the four reds ----

/// Any mix of a position, its stop that is not reduce-only, and orders on the same side; then a part is closed. The
/// limit holds, and the stop goes only when no other order of that side is left.
#[test]
fn the_limit_holds_and_the_stop_goes_last_whatever_rests() {
    let (mut stayed, mut went) = (0, 0);
    for seed in seeds(400) {
        let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
        let mut roll = |n: u64| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state % n
        };
        let mut desk = Paper::new();
        let bot = holder(&desk, 1, 100.0);
        let short = roll(2) == 0;
        let held = 2 + roll(9);
        let open = desk.limit(
            !short,
            if short { "9.9" } else { "10.1" },
            &held.to_string(),
            "Ioc",
            &cid(1),
        );
        goes(&mut desk, &bot, open);
        let mut orders = Vec::new();
        for n in 0..2 + roll(4) {
            let px = if short {
                ["9.95", "9.9", "9.8", "8.5"]
            } else {
                ["10.05", "10.1", "10.2", "11.5"]
            };
            let px = px[roll(4) as usize];
            orders.push(desk.limit(short, px, &(1 + roll(8)).to_string(), "Alo", &cid(10 + n)));
        }
        let at = if short { "11" } else { "9" };
        let mut sl = stop(desk.asset, at, "sl", &(1 + roll(held)).to_string(), &cid(2));
        (sl["b"], sl["r"]) = (json!(short), json!(false));
        orders.insert(roll(orders.len() as u64 + 1) as usize, sl);
        for order in orders {
            desk.act(&bot, place(order));
        }
        let there = |desk: &Paper| {
            let left = desk.core.bot_exit_orders(1, &[]);
            let stops = left.iter().filter(|o| o.trigger_px.is_some()).count();
            (stops, left.len() - stops)
        };
        let had = there(&desk).0;
        for part in 0..1 + roll(2) {
            let close = closes(&desk, short, &(1 + roll(held)).to_string(), 50 + part);
            desk.act(&bot, place(close));
            pass(&mut desk, 1_500);
        }
        let v = desk.core.bot_v(1, &desk.coin);
        let (buys, sells) = desk.core.bots.wall.working(1, &desk.coin);
        let reach = if short { v + buys } else { sells - v };
        assert!(
            reach <= Decimal::from(10),
            "seed {seed}: holds {v}, buys {buys}, sells {sells}"
        );
        let (stops, others) = there(&desk);
        let holds = if short {
            v < Decimal::ZERO
        } else {
            v > Decimal::ZERO
        };
        if had == 1 && holds {
            assert!(
                stops == 1 || others == 0,
                "seed {seed}: the stop went and {others} orders stayed, holds {v}"
            );
            if stops == 1 {
                stayed += 1
            } else {
                went += 1
            }
        }
    }
    println!("the stop stayed {stayed} times and went {went} times");
}

/// A cancel is refused, and the bot opens the same position again: the order is within the limit and stays. The next
/// close takes it off after all, and that is news.
#[test]
#[ignore = "red: a bot is not told when an order that stayed after a refused cancel is taken off later"]
fn an_order_that_stayed_after_all_is_told_of_when_it_goes() {
    let mut desk = Paper::new();
    let bot = holder(&desk, 1, 50.0);
    turning(&mut desk, &bot);
    desk.core.bots.refuse_cancels = PLENTY;
    let close = closes(&desk, true, "5", 3);
    goes(&mut desk, &bot, close);
    pass(&mut desk, 1_500);
    assert_eq!(taken_off(&mut desk, &bot).len(), 1);
    let again = desk.limit(false, "9.9", "5", "Ioc", &cid(4));
    goes(&mut desk, &bot, again);
    pass(&mut desk, 1_500);
    desk.core.bots.refuse_cancels = 0;
    pass(&mut desk, 5_000);
    assert_eq!(
        desk.core.bot_exit_orders(1, &[]).len(),
        1,
        "within the limit"
    );
    let close = closes(&desk, true, "5", 5);
    goes(&mut desk, &bot, close);
    pass(&mut desk, 1_500);
    assert!(desk.core.bot_exit_orders(1, &[]).is_empty());
    let told = taken_off(&mut desk, &bot).len();
    assert_eq!(
        told, 2,
        "the order went after the second close, told {told} times in all"
    );
}

/// Long refusals (429) while a position with dozens of orders is closed: how much the desk sends, and what a person's
/// button does in the middle of it. Everything is off a while after the exchange takes requests again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_long_429_with_many_orders_over_the_limit() {
    for button in [
        None,
        Some(ApiRequest::CancelAll),
        Some(ApiRequest::FlattenAll {
            sell_spot: Some(false),
        }),
    ] {
        let stage = Stage::new().await;
        let mut me = live_bot(410);
        me.limits.max_position_usd = 450.0;
        let desk = stage.desk(&me).await;
        let short = act(
            &desk,
            &me,
            place(sized(false, "1900", "0.2", "Ioc", false, 1)),
        )
        .await;
        assert!(status(&short).get("filled").is_some(), "{short}");
        pause(1_500).await;
        let sl = act(&desk, &me, place(stop_of(true, "2100", "2200", "0.2", 2))).await;
        assert_eq!(why(&sl, 0), "", "{sl}");
        for pack in 0..3 {
            let bids =
                (0..20).map(|n| sized(true, "1950", "0.006", "Gtc", false, 10 + pack * 20 + n));
            let told = act(&desk, &me, batch(bids.collect())).await;
            assert_eq!(why(&told, 0), "", "{told}");
        }
        pause(1_000).await;
        let rested = stage.mock.orders().len();
        let from = stage.mock.requests().len();
        stage.mock.fail_exchange(429, 1_000_000, false);
        through_the_stop(&stage.mock);
        pause(20_000).await;
        let first = stage.mock.requests().len() - from;
        let what = format!("{button:?}");
        let pressed = button.is_some();
        if let Some(button) = button {
            let _ = desk.handle.request(button).await;
        }
        pause(20_000).await;
        let both = stage.mock.requests().len() - from;
        let (listed, rest) = (
            desk.state()["orders"].as_array().map_or(0, Vec::len),
            stage.mock.orders().len(),
        );
        stage.mock.heal();
        let healed = std::time::Instant::now();
        let after = stage.mock.requests().len();
        let mut last = rest;
        while healed.elapsed().as_secs() < 100 && last > if pressed { 0 } else { 41 } {
            pause(200).await;
            last = stage.mock.orders().len();
        }
        let took = healed.elapsed().as_secs();
        pause(5_000).await;
        let sent = stage.mock.requests().len() - after;
        let (now_listed, now_rest) = (
            desk.state()["orders"].as_array().map_or(0, Vec::len),
            stage.mock.orders().len(),
        );
        super::super::super::mock_chaos_tests::stop(desk).await;
        println!("{what}: {rested} rested; requests in 20 s {first}, in 40 s {both}; at the end of 429 listed {listed}, at rest {rest}; {took} s after it listed {now_listed}, at rest {now_rest}, {sent} requests");
        assert_eq!(listed, rest, "{what}: the page shows what rests");
        assert_eq!(now_listed, now_rest, "{what}: the page shows what rests");
        assert!(both < 400, "{what}: {both} requests in 40 s");
        assert!(
            now_rest <= if pressed { 0 } else { 41 },
            "{what}: {now_rest} still rest"
        );
    }
}

/// One error for a whole pack of cancels says "gone" of every order in it, and the orders rest. CANCEL ALL looks at the
/// exchange afterwards.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_one_answer_for_a_pack_of_cancels() {
    let stage = Stage::new().await;
    let me = live_bot(420);
    let desk = stage.desk(&me).await;
    let bids = (0..3).map(|n| sized(true, "1950", "0.006", "Gtc", false, 10 + n));
    let told = act(&desk, &me, batch(bids.collect())).await;
    assert_eq!(why(&told, 0), "", "{told}");
    pause(3_000).await;
    let gone = "Order was never placed, already canceled, or filled.";
    stage.mock.refuse_batch(gone, 1);
    let told = desk.handle.request(ApiRequest::CancelAll).await;
    pause(12_000).await;
    let state = desk.state();
    let listed = state["orders"].as_array().map_or(0, Vec::len);
    let rest = stage.mock.orders().len();
    super::super::super::mock_chaos_tests::stop(desk).await;
    assert_eq!(
        (listed, rest),
        (0, 0),
        "listed, at rest; {told:?}; {}",
        state["panic"]
    );
}
