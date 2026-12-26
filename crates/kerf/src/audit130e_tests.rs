// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Audit of 1.3.0, part B, third round (2688774, the core of 83ed120, RC9.5). A child module of `core`.
//!
//! The fix of 19, 25, 26 and 27 is one rule: one read of the account is no word of the exchange. An order a read
//! does not name is asked about (`orderStatus`) and rests until the exchange says that it is over; a copy gives its
//! room free when its fill or a position that shows it is here; an exit closes the bot's own ledger.
//!
//! These tests ask the neighbours of that rule: an order that IS over when the read lacks it (it filled while the
//! streams said nothing) - is it learned of, once, and does what it filled get its stop; an exit of a bot whose
//! resting order filled unseen; the exchange that does not answer the question; the copy that sells.
//!
//! A test that FAILS is a finding; one that passes says that way is closed. `*_control` say what holds, and that the
//! test's own means work. Wiring and run: tests2/README-D.md.

use super::core_bot_asks_tests::{grant, place, status, Live, ASSET};
use super::mock_chaos_tests::{chase, critical_alerts, d, desk_on, maker, start_maker, stop};
use super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::bot_wall::Limits;
use crate::bots::{BotGrant, BotMode};
use crate::mock_exchange::{MockExchange, MockOrder, BASE_TOKEN, PERP_COIN, SPOT_COIN};

async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

fn resting(mock: &MockExchange, coin: &str) -> Vec<MockOrder> {
    mock.orders()
        .into_iter()
        .filter(|o| o.coin == coin && o.trigger_px.is_none())
        .collect()
}

fn triggers(mock: &MockExchange, coin: &str) -> Vec<MockOrder> {
    mock.orders()
        .into_iter()
        .filter(|o| o.coin == coin && o.trigger_px.is_some())
        .collect()
}

fn buys(mock: &MockExchange) -> Vec<MockOrder> {
    resting(mock, PERP_COIN)
        .into_iter()
        .filter(|o| o.is_buy && !o.reduce_only)
        .collect()
}

fn kinds(mock: &MockExchange) -> Vec<String> {
    mock.requests()
        .iter()
        .map(|r| format!("{}:{}", r.kind(), r.status))
        .collect()
}

/// What the exchange holds for the account on `coin`, for a message.
fn holds(mock: &MockExchange, coin: &str) -> String {
    let orders = |list: Vec<MockOrder>| {
        list.iter()
            .map(|o| {
                format!(
                    "{} {} @ {}{}",
                    if o.is_buy { "buy" } else { "sell" },
                    o.sz,
                    o.px,
                    if o.reduce_only { " reduce-only" } else { "" }
                )
            })
            .collect::<Vec<_>>()
            .join(", ")
    };
    format!(
        "position {}, resting [{}], triggers [{}]",
        mock.position(coin),
        orders(resting(mock, coin)),
        orders(triggers(mock, coin))
    )
}

/// Every line the desk's tasks wrote into their logs, and its alerts of every level.
fn said(state: &Value) -> String {
    fn walk(value: &Value, out: &mut Vec<String>) {
        match value {
            Value::Object(map) => {
                if let (Some(kind), Some(text)) = (map.get("kind"), map.get("text")) {
                    out.push(format!(
                        "{}: {}",
                        kind.as_str().unwrap_or(""),
                        text.as_str().unwrap_or("")
                    ));
                }
                map.values().for_each(|v| walk(v, out));
            }
            Value::Array(list) => list.iter().for_each(|v| walk(v, out)),
            _ => {}
        }
    }
    let mut lines = Vec::new();
    for key in ["chases", "twaps", "icebergs", "ladders", "routers"] {
        walk(&state[key], &mut lines);
    }
    let alerts: Vec<String> = state["alerts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| a["message"].as_str().map(String::from))
        .collect();
    format!(
        "tasks:\n  {}\nalerts:\n  {}",
        lines.join("\n  "),
        alerts.join("\n  ")
    )
}

fn sent_cloids(mock: &MockExchange) -> Vec<Cloid> {
    fn walk(value: &Value, out: &mut Vec<Cloid>) {
        match value {
            Value::Object(map) => {
                if let Some(cloid) = map
                    .get("c")
                    .and_then(Value::as_str)
                    .and_then(Cloid::from_hex)
                {
                    out.push(cloid);
                }
                map.values().for_each(|v| walk(v, out));
            }
            Value::Array(list) => list.iter().for_each(|v| walk(v, out)),
            _ => {}
        }
    }
    let mut out = Vec::new();
    for request in mock.requests() {
        walk(&request.action, &mut out);
    }
    out
}

/// A read of the account's open orders that names none, handed to the desk as its own periodic check would hand
/// it (the way of the product's test `an_order_that_rested_a_moment_before_the_read_is_not_gone`). Whether it is
/// true is the test's to say. The list of what the engines have resting is wider than the true one (every client
/// id that was sent, under every owner): the desk itself keeps only what an engine lists as resting now.
fn read_that_names_nothing(desk: &LiveDesk, mock: &MockExchange) {
    let mut expected = Vec::new();
    for cloid in sent_cloids(mock) {
        for id in 1..=16u32 {
            for owner in [
                Owner::Chase(id),
                Owner::Twap(id),
                Owner::Router(id),
                Owner::Ladder(id),
                Owner::Iceberg(id),
                Owner::Entry(id),
                Owner::Bracket(id),
            ] {
                expected.push((owner, cloid));
            }
        }
    }
    let read = ResyncSnapshot {
        reason: "periodic check",
        requested_ms: now_ms(),
        expected,
        orders: Some(Vec::new()),
        fills: None,
        dexs: None,
    };
    assert!(
        desk.handle.tx.send(CoreMsg::Resync(read)).is_ok(),
        "the desk is gone"
    );
}

/// Over `ms`: the most buy orders of the account that rested on HYPE at one moment, and the most it stood to hold.
async fn watch(mock: &MockExchange, ms: u64) -> (usize, Decimal) {
    let until = Instant::now() + Duration::from_millis(ms);
    let (mut most, mut stood) = (0, Decimal::ZERO);
    while Instant::now() < until {
        let orders = buys(mock);
        most = most.max(orders.len());
        let waiting: Decimal = orders.iter().map(|o| o.sz).sum();
        stood = stood.max(mock.position(PERP_COIN) + waiting);
        pause(40).await;
    }
    (most, stood)
}

async fn first_buy(mock: &MockExchange, what: &'static str) {
    wait_for(what, || {
        let there = !buys(mock).is_empty();
        async move { there.then_some(()) }
    })
    .await;
}

// ---------------------------------------------------------------------------------------------------------------
// 25, the other side of the rule: the order IS over, and only the exchange's word can say so
// ---------------------------------------------------------------------------------------------------------------

/// A Smart Maker buys 1 HYPE; its order rests. The streams of the account say nothing (one fault), another trader
/// sells into the order, and the periodic read of the open orders, true this time, does not name it. The desk may
/// not sit on an order that is gone for ever, may not buy the size again, and counts the fill once when the
/// streams are back.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e25_a_smart_maker_whose_order_filled_while_the_streams_said_nothing_buys_its_size_once() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    first_buy(&mock, "the Smart Maker's buy").await;
    desk.state_where("the desk to hold its order", |s| {
        chase(s, id)["phase"] == "resting"
    })
    .await;
    pause(2_500).await;
    mock.stall_streams(true);
    mock.taker(PERP_COIN, false, "40.01", "50");
    pause(300).await;
    let filled = holds(&mock, PERP_COIN);
    read_that_names_nothing(&desk, &mock);
    let (most_silent, stood_silent) = watch(&mock, 9_000).await;
    let silent = desk.state();
    let card_silent = chase(&silent, id).clone();
    let asked = mock.coverage().info.contains_key("orderStatus");
    mock.stall_streams(false);
    let (most_after, stood_after) = watch(&mock, 5_000).await;
    let state = desk.state();
    let card = chase(&state, id).clone();
    let told = format!(
        "after the other trader sold: {filled}\n9 s with the streams silent: the desk asked the exchange about the order: {asked}; the card said phase {} filled {}; at most {most_silent} buy order(s), stood to hold {stood_silent}\nwith the streams back: phase {} filled {}; at most {most_after} buy order(s), stood to hold {stood_after}; the exchange holds: {}\ncritical alerts: {:?}\nrequests: {:?}\n{}",
        card_silent["phase"],
        card_silent["filled_sz"],
        card["phase"],
        card["filled_sz"],
        holds(&mock, PERP_COIN),
        critical_alerts(&state),
        kinds(&mock),
        said(&state)
    );
    let held = mock.position(PERP_COIN);
    let left = buys(&mock).len();
    stop(desk).await;
    assert!(
        held == d("1") && left == 0 && stood_silent <= d("1") && stood_after <= d("1"),
        "a Smart Maker of 1 HYPE holds {held} with {left} buy order(s) left\n{told}"
    );
    assert!(
        card_silent["phase"] != "resting",
        "the order filled and a true read did not name it; 9 s later the desk still shows it as resting\n{told}"
    );
}

/// Control of the rule's own promise: the read lacks an order that rests (the node is behind), and the exchange
/// does not answer what became of it. The order counts as resting, nothing is placed beside it, and the person is
/// told. When the exchange answers again, the Smart Maker goes on and buys its 1 HYPE.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e25_control_an_order_the_exchange_says_nothing_of_rests_and_the_person_is_told() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    first_buy(&mock, "the Smart Maker's buy").await;
    desk.state_where("the desk to hold its order", |s| {
        chase(s, id)["phase"] == "resting"
    })
    .await;
    pause(2_500).await;
    mock.fail_info("orderStatus", None, 500, 10_000);
    read_that_names_nothing(&desk, &mock);
    let (most_dark, stood_dark) = watch(&mock, 9_000).await;
    let dark = desk.state();
    let alerts = critical_alerts(&dark);
    mock.heal_info();
    let (most_after, _) = watch(&mock, 4_000).await;
    mock.taker(PERP_COIN, false, "40.01", "50");
    pause(3_000).await;
    let state = desk.state();
    let held = mock.position(PERP_COIN);
    let told = format!(
        "9 s without an answer: at most {most_dark} buy order(s), stood to hold {stood_dark}, critical alerts {alerts:?}\nafter the exchange answered again: at most {most_after} buy order(s); in the end: {}\nrequests: {:?}\n{}",
        holds(&mock, PERP_COIN),
        kinds(&mock),
        said(&state)
    );
    stop(desk).await;
    assert!(
        most_dark <= 1 && most_after <= 1 && stood_dark <= d("1") && held == d("1"),
        "a Smart Maker of 1 HYPE holds {held}\n{told}"
    );
    assert!(!alerts.is_empty(), "the person was told nothing\n{told}");
}

/// A ladder of two buys with an exchange stop of 2 %. The streams say nothing, another trader sells into the upper
/// level, and a read of the open orders names nothing (true of the upper level, untrue of the lower one). What
/// filled gets its stop while the streams are still silent - within the 30 s the rule allows itself, here 20 s are
/// given - the lower level stays on the book, and with the streams back the stop is for what the account holds.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e25_a_ladder_level_that_filled_while_the_streams_said_nothing_gets_its_stop() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let params = LadderParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        total_usd: 100.0,
        orders: 2,
        start_bps: 0.0,
        end_bps: 0.0,
        start_px: Some(40.01),
        end_px: Some(39.9),
        profile: Profile::Flat,
        skew: 3.0,
        tp_bps: None,
        exchange_stop: Some(BracketConfig {
            stop_pct: Some(2.0),
            ..BracketConfig::default()
        }),
        max_total_usd: None,
        risk_usd: None,
        limit: false,
    };
    let id = desk
        .handle
        .request(ApiRequest::LadderStart(params))
        .await
        .expect("the ladder starts")["id"]
        .as_u64()
        .unwrap();
    wait_for("the grid resting", || {
        let grid = buys(&mock).len();
        async move { (grid == 2).then_some(()) }
    })
    .await;
    pause(2_500).await;
    mock.stall_streams(true);
    mock.taker(PERP_COIN, false, "40.01", "50");
    pause(300).await;
    let filled = holds(&mock, PERP_COIN);
    read_that_names_nothing(&desk, &mock);
    pause(20_000).await;
    let stops = |mock: &MockExchange| -> Decimal {
        triggers(mock, PERP_COIN)
            .iter()
            .filter(|o| !o.is_buy && o.reduce_only)
            .map(|o| o.sz)
            .sum()
    };
    let (held_silent, stops_silent, grid_silent) =
        (mock.position(PERP_COIN), stops(&mock), buys(&mock).len());
    let silent = holds(&mock, PERP_COIN);
    mock.stall_streams(false);
    pause(5_000).await;
    let state = desk.state();
    let (held, stopped, grid) = (mock.position(PERP_COIN), stops(&mock), buys(&mock).len());
    let told = format!(
        "after the other trader sold: {filled}\n20 s with the streams silent: {silent}\nwith the streams back: {}\ncritical alerts: {:?}\nrequests: {:?}\n{}",
        holds(&mock, PERP_COIN),
        critical_alerts(&state),
        kinds(&mock),
        said(&state)
    );
    let _ = desk
        .handle
        .request(ApiRequest::LadderCancel { id: id as u32 })
        .await;
    pause(500).await;
    stop(desk).await;
    assert!(
        held > Decimal::ZERO && stopped == held && grid == 1,
        "with the streams back the account holds {held} HYPE with exchange stops for {stopped} and {grid} level(s) resting\n{told}"
    );
    assert!(
        stops_silent == held_silent && grid_silent == 1,
        "20 s after a true read lacked the level that filled, the account holds {held_silent} HYPE with exchange stops for {stops_silent} and {grid_silent} level(s) resting\n{told}"
    );
}

// ---------------------------------------------------------------------------------------------------------------
// 27: the exit closes the bot's own ledger. A resting order that filled unseen is in no ledger yet
// ---------------------------------------------------------------------------------------------------------------

fn cloid(n: usize) -> String {
    format!("0x{:032x}", 0xE130_0000usize + n)
}

fn eth(buy: bool, px: &str, sz: &str, tif: &str, n: usize) -> Value {
    json!({ "a": ASSET, "b": buy, "p": px, "s": sz, "r": false, "c": cloid(n), "t": { "limit": { "tif": tif } } })
}

fn eth_bot(id: u32) -> BotGrant {
    BotGrant {
        coins: vec!["ETH".into()],
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            max_orders_min: 0,
            ..Limits::default()
        },
        ..grant(id, BotMode::Live)
    }
}

fn exit_confirmed(answer: &Value) -> bool {
    answer["status"] == "ok" && answer["response"]["data"]["confirmed"] == true
}

/// A bot's buy of 0.01 ETH rests at the best bid. Another trader sells into it; then the bot asks to leave, with
/// `flatten`. `streams`: the account's streams say nothing from before the fill until 1.5 s after the exit was
/// asked for. `state_ms`: the node that answers the state of the account is that far behind (0: it is true).
/// (the exit's answer, what the account holds 6 s later, what was said.)
async fn exit_after_a_resting_order_filled(
    streams: bool,
    state_ms: u64,
) -> (Value, Decimal, String) {
    let live = Live::start().await;
    let me = eth_bot(171);
    let (bid, _) = live.mock.bbo("ETH");
    let bid = px::wire(bid.expect("ETH has a bid"));
    let rests = live
        .act(&me, place(eth(true, &bid, "0.01", "Gtc", 1)))
        .await;
    assert!(status(&rests).get("resting").is_some(), "{rests}");
    pause(1_500).await;
    if streams {
        live.mock.stall_streams(true);
    }
    if state_ms > 0 {
        live.mock.freeze_account(state_ms);
    }
    live.mock.taker("ETH", false, &bid, "500");
    pause(200).await;
    let filled = live.mock.position("ETH");
    assert_eq!(
        filled,
        Decimal::new(1, 2),
        "the bot's bid at {bid} was sold into"
    );
    let exit = live
        .act(&me, json!({ "type": "kerfExit", "flatten": true }))
        .await;
    pause(1_500).await;
    live.mock.stall_streams(false);
    pause(4_500).await;
    let held = live.mock.position("ETH");
    let again = live
        .act(&me, json!({ "type": "kerfExit", "flatten": true }))
        .await;
    pause(1_500).await;
    let state = live.desk.state();
    let told = format!(
        "the streams were silent: {streams}; the state of the account was {state_ms} ms behind.\nthe order: {rests}\nthe exit: {exit}\n6 s later the account holds {held} ETH. A second exit then: {again}; after it the account holds {} ETH\ncritical alerts: {:?}\nrequests: {:?}",
        live.mock.position("ETH"),
        critical_alerts(&state),
        kinds(&live.mock)
    );
    (exit, held, told)
}

/// Control: nothing is behind. The fill is seen, the exit closes it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e27_control_an_exit_after_a_resting_order_filled_in_sight_closes_it() {
    let (exit, held, told) = exit_after_a_resting_order_filled(false, 0).await;
    assert!(
        exit_confirmed(&exit) && held.is_zero(),
        "the account holds {held} ETH of the bot\n{told}"
    );
}

/// One fault: the streams say nothing. The state of the account is true - it shows the 0.01 ETH.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e27_an_exit_after_a_resting_order_filled_unseen_is_not_confirmed_with_the_position_open_when_the_streams_say_nothing(
) {
    let (exit, held, told) = exit_after_a_resting_order_filled(true, 0).await;
    assert!(
        !(exit_confirmed(&exit) && !held.is_zero()),
        "the exit was confirmed and the account still holds {held} ETH of the bot\n{told}"
    );
}

/// The node is behind, as in the fourth test of 27: the streams say nothing and the state is 1.5 s old.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e27_an_exit_after_a_resting_order_filled_unseen_is_not_confirmed_with_the_position_open_when_the_node_is_behind(
) {
    let (exit, held, told) = exit_after_a_resting_order_filled(true, 1_500).await;
    assert!(
        !(exit_confirmed(&exit) && !held.is_zero()),
        "the exit was confirmed and the account still holds {held} ETH of the bot\n{told}"
    );
}

/// The exit now closes the bot's ledger whatever a read of the account shows, and each close only reduces. The
/// bot holds 0.01 ETH, and the person then buys 0.05 ETH of their own on the same market, from another app. `lost`: the answer to the exit's closing
/// order is lost on the way back (the order itself is done). The bot's 0.01 may be sold once: a second close would
/// find the person's position to reduce. (what the account holds in the end, what was said.)
async fn exit_beside_the_persons_own_position(lost: bool) -> (Decimal, String) {
    let live = Live::start().await;
    let me = eth_bot(172);
    // the bot first: the desk gives a bot no market the person already holds
    let long = live
        .act(&me, place(eth(true, "2100", "0.01", "Ioc", 21)))
        .await;
    assert!(status(&long).get("filled").is_some(), "{long}");
    pause(1_500).await;
    live.mock.order_from_elsewhere("ETH", true, "2100", "0.05");
    pause(1_500).await;
    let both = live.mock.position("ETH");
    assert_eq!(
        both,
        Decimal::new(6, 2),
        "the bot's 0.01 and the person's own 0.05 ETH"
    );
    if lost {
        live.mock.fail_exchange(502, 1, true);
    }
    let exit = live
        .act(&me, json!({ "type": "kerfExit", "flatten": true }))
        .await;
    pause(9_000).await;
    let held = live.mock.position("ETH");
    let state = live.desk.state();
    let told = format!(
        "the answer to the close was lost: {lost}.\nthe exit: {exit}\ncritical alerts: {:?}\nrequests: {:?}",
        critical_alerts(&state),
        kinds(&live.mock)
    );
    (held, told)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e27_control_an_exit_beside_the_persons_own_position_sells_the_bots_size() {
    let (held, told) = exit_beside_the_persons_own_position(false).await;
    assert_eq!(
        held,
        Decimal::new(5, 2),
        "the person held 0.05 ETH, the bot 0.01\n{told}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e27_an_exit_whose_close_lost_its_answer_sells_the_bots_size_once() {
    let (held, told) = exit_beside_the_persons_own_position(true).await;
    assert_eq!(
        held,
        Decimal::new(5, 2),
        "the person held 0.05 ETH, the bot 0.01\n{told}"
    );
}

/// The fix of 27 is for perps. On a spot pair the exit closes the smaller of the bot's fills and the account's
/// position on that market, and a spot pair has no position. A bot buys 0.5 HYPE on the spot pair (the answer says "filled") and asks to leave,
/// with `flatten`, `after_ms` later. `streams`: the account's streams say nothing from before the buy until 1.5 s
/// after the exit was asked for. (the exit's answer, the tokens the bot's buy left in the wallet 6 s later, what
/// was said.)
async fn exit_after_a_spot_buy(streams: bool, after_ms: u64) -> (Value, Decimal, String) {
    let (mock, desk) = desk_on(&[SPOT_COIN]).await;
    let me = BotGrant {
        coins: vec![SPOT_COIN.into()],
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            max_orders_min: 0,
            ..Limits::default()
        },
        ..grant(173, BotMode::Live)
    };
    let act = |action: Value| {
        let request = ApiRequest::BotAction {
            grant: me.clone(),
            action,
            cap_usd: 10_000.0,
            request: None,
        };
        let handle = &desk.handle;
        async move {
            handle
                .request(request)
                .await
                .unwrap_or_else(|e| json!({ "core_error": e }))
        }
    };
    let before = mock.spot_total(BASE_TOKEN);
    let (_, ask) = mock.bbo(SPOT_COIN);
    let ask = px::wire(ask.expect("the spot pair has an ask"));
    if streams {
        mock.stall_streams(true);
    }
    let buy = json!({ "a": mock.asset(SPOT_COIN), "b": true, "p": ask, "s": "0.5", "r": false, "c": cloid(31), "t": { "limit": { "tif": "Ioc" } } });
    let bought = act(place(buy)).await;
    assert!(status(&bought).get("filled").is_some(), "{bought}");
    if after_ms > 0 {
        pause(after_ms).await;
    }
    let exit = act(json!({ "type": "kerfExit", "flatten": true })).await;
    pause(1_500).await;
    mock.stall_streams(false);
    pause(4_500).await;
    let left = mock.spot_total(BASE_TOKEN) - before;
    // what the desk itself says the bot still holds (the question a move between worlds asks)
    let held = desk
        .handle
        .request(ApiRequest::BotInfo {
            grant: me.clone(),
            body: json!({ "type": "kerfHeld" }),
        })
        .await;
    let state = desk.state();
    let told = format!(
        "the streams were silent: {streams}; the exit was asked for {after_ms} ms after the answer.\nthe buy: {bought}\nthe exit: {exit}\nkerfHeld after it: {held:?}\ncritical alerts: {:?}\nrequests: {:?}",
        critical_alerts(&state),
        kinds(&mock)
    );
    stop(desk).await;
    (exit, left, told)
}

/// Nothing is behind: the fill was seen 1.5 s before the exit. Either the tokens are sold (what the fee and the lot
/// leave is dust), or the exit does not say that it is confirmed with nothing left.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e27_an_exit_with_flatten_after_a_spot_buy_is_not_confirmed_with_the_tokens_in_the_wallet()
{
    let (exit, left, told) = exit_after_a_spot_buy(false, 1_500).await;
    assert!(
        !(exit_confirmed(&exit) && left >= d("0.05")),
        "the exit was confirmed and the bot's buy left {left} HYPE in the wallet\n{told}"
    );
}

/// The same with the streams silent (one fault), 0.3 s after the answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e27_an_exit_with_flatten_after_a_spot_buy_is_not_confirmed_with_the_tokens_in_the_wallet_when_the_streams_say_nothing(
) {
    let (exit, left, told) = exit_after_a_spot_buy(true, 300).await;
    assert!(
        !(exit_confirmed(&exit) && left >= d("0.05")),
        "the exit was confirmed and the bot's buy left {left} HYPE in the wallet\n{told}"
    );
}

// ---------------------------------------------------------------------------------------------------------------
// 19: the room of a copy is given free by a position that shows its fill. The copy that sells
// ---------------------------------------------------------------------------------------------------------------

/// The mirror of d19: two copies that SELL 1 HYPE for a follower with a largest position of $60 (1.49 HYPE), 3.6 s
/// apart; the streams say nothing and the state of the account is 5 s behind (flat).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e19_a_copy_that_sells_keeps_its_room_when_the_state_of_the_account_is_5_s_behind() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let order = CopyOrderParams {
        coin: PERP_COIN.into(),
        is_buy: false,
        reduce_sz: 0.0,
        open_sz: 1.0,
        slippage_bps: 100.0,
        max_order_usd: None,
        max_position_usd: Some(60.0),
        source: "the leader's own order".into(),
    };
    mock.stall_streams(true);
    mock.freeze_account(5_000);
    let first = desk
        .handle
        .request(ApiRequest::CopyOrder(order.clone()))
        .await;
    pause(3_600).await;
    let second = desk.handle.request(ApiRequest::CopyOrder(order)).await;
    pause(1_000).await;
    mock.stall_streams(false);
    pause(2_500).await;
    let held = mock.position(PERP_COIN);
    let told = format!(
        "the first copy: {first:?}\nthe second, 3.6 s later: {second:?}\n{}",
        said(&desk.state())
    );
    stop(desk).await;
    assert!(
        held <= d("-1") || first.is_err(),
        "the first copy did not sell: the follower holds {held}\n{told}"
    );
    assert!(
        held.abs() * d("40.03") <= d("60.5"),
        "largest position $60 (1.49 HYPE); the follower is short {} HYPE (${})\n{told}",
        held.abs(),
        held.abs() * d("40.03")
    );
}
