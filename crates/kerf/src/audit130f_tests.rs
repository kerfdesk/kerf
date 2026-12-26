// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Audit of 1.3.0, part B, fourth round (3c93440, RC9.6). A child module of `core`.
//!
//! The fix of 28: a closing order of an exit whose answer was lost is asked about, and no second one is sent beside
//! it, by this exit or the next; two exits at a time send one. The fix of 29: an exit with `flatten` names the
//! tokens of a spot pair it leaves and is not confirmed; the wallet is believed when its read is 10 s younger than
//! the bot's last buy.
//!
//! These tests ask the neighbours: the third way to sell beside an exit's close - the bot's own closing order - and
//! the wallet's 10 s, which compare the exchange's time of a fill with this machine's time of a read.
//!
//! A test that FAILS is a finding; one that passes says that way is closed. `*_control` say what holds, and that the
//! test's own means work. Wiring and run: tests2/README-E.md.

use super::core_bot_asks_tests::{grant, place, status, Live, ASSET};
use super::mock_chaos_tests::{critical_alerts, d, desk_on, stop};
use super::*;
use crate::bot_wall::Limits;
use crate::bots::{BotGrant, BotMode};
use crate::mock_exchange::{MockExchange, BASE_TOKEN, SPOT_COIN};

async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

fn cloid(n: usize) -> String {
    format!("0x{:032x}", 0xF130_0000usize + n)
}

fn bot_on(id: u32, coin: &str) -> BotGrant {
    BotGrant {
        coins: vec![coin.into()],
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            max_orders_min: 0,
            ..Limits::default()
        },
        ..grant(id, BotMode::Live)
    }
}

fn leave() -> Value {
    json!({ "type": "kerfExit", "flatten": true })
}

fn kinds(mock: &MockExchange) -> Vec<String> {
    mock.requests()
        .iter()
        .map(|r| format!("{}:{}", r.kind(), r.status))
        .collect()
}

/// The orders sent to the exchange that only reduce: side and size, in the order they were sent.
fn closes(live: &Live) -> Vec<String> {
    let sent = live.sent("order");
    sent.iter()
        .map(|r| &r["action"]["orders"][0])
        .filter(|o| o["r"] == true)
        .map(|o| {
            let side = if o["b"] == true { "buy" } else { "sell" };
            format!("{side} {}", o["s"].as_str().unwrap_or("?"))
        })
        .collect()
}

/// A bot with 0.01 ETH of its own beside 0.05 ETH the person bought later, from another app.
async fn beside_a_person(id: u32) -> (Live, BotGrant) {
    let live = Live::start().await;
    let me = bot_on(id, "ETH");
    let buy = json!({ "a": ASSET, "b": true, "p": "2100", "s": "0.01", "r": false, "c": cloid(1), "t": { "limit": { "tif": "Ioc" } } });
    let long = live.act(&me, place(buy)).await;
    assert!(status(&long).get("filled").is_some(), "{long}");
    pause(1_500).await;
    live.mock.order_from_elsewhere("ETH", true, "2100", "0.05");
    pause(1_500).await;
    assert_eq!(
        live.mock.position("ETH"),
        d("0.06"),
        "the bot's 0.01 and the person's own 0.05 ETH"
    );
    (live, me)
}

/// The bot's own order that closes its 0.01 ETH: reduce-only, IOC, at the best bid.
fn own_close(live: &Live, n: usize) -> Value {
    let (bid, _) = live.mock.bbo("ETH");
    let bid = px::wire(bid.expect("ETH has a bid"));
    place(
        json!({ "a": ASSET, "b": false, "p": bid, "s": "0.01", "r": true, "c": cloid(n), "t": { "limit": { "tif": "Ioc" } } }),
    )
}

/// What the account holds on ETH 3 s later, and what was said.
async fn after(live: &Live, said: Vec<(&str, &Value)>) -> (Decimal, String) {
    pause(3_000).await;
    let held = live.mock.position("ETH");
    let state = live.desk.state();
    let mut told = String::new();
    for (who, what) in said {
        told.push_str(&format!("{who}: {what}\n"));
    }
    told.push_str(&format!(
        "orders that only reduce, sent: {:?}\ncritical alerts: {:?}\nrequests: {:?}",
        closes(live),
        critical_alerts(&state),
        kinds(&live.mock)
    ));
    (held, told)
}

/// The bot closes its 0.01 itself (reduce-only, answered "filled") and asks to leave with `flatten`, `after_ms`
/// after that answer. No fault. The bot holds nothing any more: an exit that sells 0.01 sells the person's.
async fn exit_after_the_bots_own_close(id: u32, after_ms: u64) -> (Decimal, String) {
    let (live, me) = beside_a_person(id).await;
    let sold = live.act(&me, own_close(&live, 2)).await;
    assert!(status(&sold).get("filled").is_some(), "{sold}");
    if after_ms > 0 {
        pause(after_ms).await;
    }
    let exit = live.act(&me, leave()).await;
    after(
        &live,
        vec![("the bot's own close", &sold), ("the exit", &exit)],
    )
    .await
}

/// The fill of the bot's own close was seen 1.5 s before the exit.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f28_control_an_exit_1_5_s_after_the_bots_own_close_sells_nothing_more() {
    let (held, told) = exit_after_the_bots_own_close(190, 1_500).await;
    assert_eq!(
        held,
        d("0.05"),
        "the person held 0.05 ETH, the bot 0.01\n{told}"
    );
}

/// The exit is asked for the moment the bot's own close is answered: its fill is not in the stream yet.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f28_an_exit_right_after_the_bots_own_close_was_answered_sells_nothing_more() {
    let (held, told) = exit_after_the_bots_own_close(191, 0).await;
    assert_eq!(
        held,
        d("0.05"),
        "the person held 0.05 ETH, the bot 0.01\n{told}"
    );
}

/// The same with no position of the person's beside the bot's: the second close finds nothing to reduce, and the
/// exchange refuses it. What bounds the finding above.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f28_control_an_exit_right_after_the_bots_own_close_is_harmless_with_nobody_elses_position()
{
    let live = Live::start().await;
    let me = bot_on(196, "ETH");
    let buy = json!({ "a": ASSET, "b": true, "p": "2100", "s": "0.01", "r": false, "c": cloid(1), "t": { "limit": { "tif": "Ioc" } } });
    let long = live.act(&me, place(buy)).await;
    assert!(status(&long).get("filled").is_some(), "{long}");
    pause(1_500).await;
    let sold = live.act(&me, own_close(&live, 2)).await;
    let exit = live.act(&me, leave()).await;
    let (held, told) = after(
        &live,
        vec![("the bot's own close", &sold), ("the exit", &exit)],
    )
    .await;
    assert_eq!(
        held,
        Decimal::ZERO,
        "the bot held 0.01 ETH, nobody else any\n{told}"
    );
    assert!(confirmed(&exit), "{told}");
}

/// The bot's own close is on its way when the exit begins: the exit waits for it (`flying`).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f28_control_an_exit_asked_for_right_after_the_bots_own_close_sells_the_bots_size_once() {
    let (live, me) = beside_a_person(192).await;
    live.mock.delay_answers(300);
    let order = own_close(&live, 2);
    let later = async {
        pause(50).await;
        live.act(&me, leave()).await
    };
    let (sold, exit) = tokio::join!(live.act(&me, order), later);
    live.mock.delay_answers(0);
    let (held, told) = after(
        &live,
        vec![("the bot's own close", &sold), ("the exit", &exit)],
    )
    .await;
    assert_eq!(
        held,
        d("0.05"),
        "the person held 0.05 ETH, the bot 0.01\n{told}"
    );
}

/// The other order: the exit's closing order is on its way (`answers_ms`: the exchange takes that long to answer,
/// 0: as fast as the mock is) when the bot's own closing order comes, `lag_ms` after the exit was asked for. No
/// fault. Two closing orders of 0.01 beside the person's 0.05 take 0.01 of the person's.
async fn exit_and_own_close_at_once(id: u32, answers_ms: u64, lag_ms: u64) -> (Decimal, String) {
    let (live, me) = beside_a_person(id).await;
    live.mock.delay_answers(answers_ms);
    let order = own_close(&live, 2);
    let later = async {
        if lag_ms > 0 {
            pause(lag_ms).await;
        }
        live.act(&me, order).await
    };
    let (exit, sold) = tokio::join!(live.act(&me, leave()), later);
    live.mock.delay_answers(0);
    after(
        &live,
        vec![("the exit", &exit), ("the bot's own close", &sold)],
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f28_an_exit_and_the_bots_own_closing_order_at_once_sell_the_bots_size_once() {
    let (held, told) = exit_and_own_close_at_once(193, 0, 0).await;
    assert_eq!(
        held,
        d("0.05"),
        "the person held 0.05 ETH, the bot 0.01\n{told}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f28_an_exit_and_the_bots_own_closing_order_at_once_sell_the_bots_size_once_when_an_answer_takes_0_3_s(
) {
    let (held, told) = exit_and_own_close_at_once(194, 300, 100).await;
    assert_eq!(
        held,
        d("0.05"),
        "the person held 0.05 ETH, the bot 0.01\n{told}"
    );
}

/// Not of this round's two fixes, the same root (`bot_reduce_refusal` counts what the bot holds, not what is on its
/// way to close it): two closing orders of the bot itself at a time, no exit.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f28_two_closing_orders_of_a_bot_at_once_sell_the_bots_size_once_when_an_answer_takes_0_3_s(
) {
    let (live, me) = beside_a_person(195).await;
    live.mock.delay_answers(300);
    let (one, two) = (own_close(&live, 2), own_close(&live, 3));
    let later = async {
        pause(100).await;
        live.act(&me, two).await
    };
    let (first, second) = tokio::join!(live.act(&me, one), later);
    live.mock.delay_answers(0);
    let (held, told) = after(&live, vec![("the first", &first), ("the second", &second)]).await;
    assert_eq!(
        held,
        d("0.05"),
        "the person held 0.05 ETH, the bot 0.01\n{told}"
    );
}

// ---------------------------------------------------------------------------------------------------------------

/// A bot buys 0.5 HYPE on the spot pair and asks to leave with `flatten`, `after_ms` after the answer. `ahead_ms`:
/// this machine's clock is that far ahead of the exchange's. The wallet is believed when its read was asked for
/// 10 s after the bot's last buy - the read by this machine's clock, the buy by the exchange's. (the buy's answer,
/// the exit's answer, the tokens the buy left in the wallet, what was said.)
async fn exit_after_a_spot_buy(
    id: u32,
    ahead_ms: i64,
    after_ms: u64,
) -> (Value, Value, Decimal, String) {
    let (mock, desk) = desk_on(&[SPOT_COIN]).await;
    let me = bot_on(id, SPOT_COIN);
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
    mock.skew_clock(-ahead_ms);
    // the reads of the account of before the buy, with the clocks apart
    pause(3_000).await;
    let (_, ask) = mock.bbo(SPOT_COIN);
    let ask = px::wire(ask.expect("the spot pair has an ask"));
    let buy = json!({ "a": mock.asset(SPOT_COIN), "b": true, "p": ask, "s": "0.5", "r": false, "c": cloid(11), "t": { "limit": { "tif": "Ioc" } } });
    let bought = act(place(buy)).await;
    if after_ms > 0 {
        pause(after_ms).await;
    }
    let exit = act(leave()).await;
    pause(3_000).await;
    let left = mock.spot_total(BASE_TOKEN) - before;
    let held = desk
        .handle
        .request(ApiRequest::BotInfo {
            grant: me.clone(),
            body: json!({ "type": "kerfHeld" }),
        })
        .await;
    let state = desk.state();
    let told = format!(
        "this machine's clock is {ahead_ms} ms ahead; the exit was asked for {after_ms} ms after the answer.\nthe buy: {bought}\nthe exit: {exit}\nkerfHeld after it: {held:?}\ncritical alerts: {:?}\nrequests: {:?}",
        critical_alerts(&state),
        kinds(&mock)
    );
    stop(desk).await;
    (bought, exit, left, told)
}

fn confirmed(answer: &Value) -> bool {
    answer["status"] == "ok" && answer["response"]["data"]["confirmed"] == true
}

/// Each of the moments, one after another: the first that is confirmed with the tokens in the wallet is told.
async fn exits_after_a_spot_buy(first_id: u32, ahead_ms: i64) {
    let mut bought_once = false;
    for (n, after_ms) in [0u64, 50, 200, 600, 1_500].into_iter().enumerate() {
        let (bought, exit, left, told) =
            exit_after_a_spot_buy(first_id + n as u32, ahead_ms, after_ms).await;
        if status(&bought).get("filled").is_none() {
            // with its clock that far off the desk let the bot buy nothing: nothing to leave
            println!("NO-BUY with the clock {ahead_ms} ms ahead, {after_ms} ms: {bought}");
            continue;
        }
        bought_once = true;
        println!("BOUGHT with the clock {ahead_ms} ms ahead, {after_ms} ms: left {left}, the exit: {exit}");
        assert!(
            !(confirmed(&exit) && left >= d("0.05")),
            "the exit was confirmed and the bot's buy left {left} HYPE in the wallet\n{told}"
        );
        assert!(
            exit["exit_report"]["left"]["spot"][0]["coin"] == SPOT_COIN,
            "the exit does not name the tokens\n{told}"
        );
    }
    assert!(
        bought_once || ahead_ms != 0,
        "the bot could not buy with the clocks together"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f29_control_an_exit_after_a_spot_buy_names_the_tokens_at_any_moment() {
    exits_after_a_spot_buy(201, 0).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f29_an_exit_after_a_spot_buy_names_the_tokens_when_the_clock_is_15_s_ahead() {
    exits_after_a_spot_buy(211, 15_000).await;
}
