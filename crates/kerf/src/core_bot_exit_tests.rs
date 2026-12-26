// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A bot's way out, when an answer is lost on the way and when it holds the tokens of a spot pair: what is sold is the
//! bot's, once, and an exit is not confirmed with something of the bot left.

use super::core_bot_asks_tests::{grant, place, status, Live, Paper, ASSET};
use super::mock_chaos_tests::{d, desk_on, stop};
use super::*;
use crate::bot_wall::Limits;
use crate::bots::{BotGrant, BotMode};
use crate::mock_exchange::{BASE_TOKEN, SPOT_COIN};

async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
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

fn ioc(asset: impl Into<u64>, buy: bool, px: &str, sz: &str, n: usize) -> Value {
    json!({ "a": asset.into(), "b": buy, "p": px, "s": sz, "r": false, "c": format!("0x{:032x}", 0xE1_0000 + n), "t": { "limit": { "tif": "Ioc" } } })
}

/// The report of an exit, confirmed or not.
fn report(answer: &Value) -> &Value {
    match answer["exit_report"].is_null() {
        true => &answer["response"]["data"],
        false => &answer["exit_report"],
    }
}

/// A bot with 0.01 ETH of its own beside 0.05 ETH a person bought from another app.
async fn beside_a_person(id: u32) -> (Live, BotGrant) {
    let live = Live::start().await;
    let me = bot_on(id, "ETH");
    let long = live
        .act(&me, place(ioc(ASSET, true, "2100", "0.01", 1)))
        .await;
    assert!(status(&long).get("filled").is_some(), "{long}");
    pause(1_500).await;
    live.mock.order_from_elsewhere("ETH", true, "2100", "0.05");
    pause(1_500).await;
    assert_eq!(live.mock.position("ETH"), d("0.06"));
    (live, me)
}

/// The closing orders the exchange was sent.
fn closes(live: &Live) -> usize {
    let sent = live.sent("order");
    sent.iter()
        .filter(|r| r["action"]["orders"][0]["r"] == true)
        .count()
}

/// The answer to the close is lost. Done or never arrived, the exchange is asked: the bot's 0.01 is sold once, the
/// person's 0.05 stays, and the report has what was sold.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_whose_close_lost_its_answer_asks_what_became_of_it() {
    for (id, arrived, sent) in [(181, true, 1), (182, false, 2)] {
        let (live, me) = beside_a_person(id).await;
        live.mock.fail_exchange(502, 1, arrived);
        let answer = live.act(&me, leave()).await;
        let told = report(&answer);
        assert_eq!(answer["status"], "ok", "arrived {arrived}: {answer}");
        assert_eq!(
            told["closed"],
            json!([{ "coin": "ETH", "szi": "-0.01" }]),
            "{told}"
        );
        assert_eq!(told["closes"], sent, "{told}");
        assert!(told["notes"].to_string().contains("was lost"), "{told}");
        pause(1_500).await;
        assert_eq!(live.mock.position("ETH"), d("0.05"), "{told}");
        assert_eq!(closes(&live), sent, "{told}");
    }
}

/// Two exits of one bot at a time (a person presses Stop and close while the bot leaves by itself): one closing order.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_exits_at_once_sell_the_bots_size_once() {
    let (live, me) = beside_a_person(183).await;
    let (one, two) = tokio::join!(live.act(&me, leave()), live.act(&me, leave()));
    assert_eq!(
        (&one["status"], &two["status"]),
        (&json!("ok"), &json!("ok"))
    );
    pause(1_500).await;
    assert_eq!(live.mock.position("ETH"), d("0.05"), "{one}\n{two}");
    assert_eq!(closes(&live), 1, "{one}\n{two}");
}

/// Nobody says what became of the close: the exit is not confirmed and says so, and the next exit sends no second one
/// either. When the exchange answers, that exit ends, and what the first one sold is in its report.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_close_nobody_speaks_of_is_not_sent_again_by_the_next_exit() {
    let (live, me) = beside_a_person(184).await;
    live.mock.stall_streams(true);
    // asked every 0.7 s twelve times and every 3 s after that: the 20 s of the first exit, and some of the next
    live.mock.fail_info("orderStatus", None, 502, 18);
    live.mock.fail_exchange(502, 1, true);
    let first = live.act(&me, leave()).await;
    assert_eq!(first["status"], "err", "{first}");
    assert!(
        first["response"]
            .as_str()
            .is_some_and(|t| t.contains("a closing order got no answer")),
        "{first}"
    );
    assert_eq!(report(&first)["confirmed"], false, "{first}");
    let look = async {
        pause(2_000).await;
        closes(&live)
    };
    let (next, sent) = tokio::join!(live.act(&me, leave()), look);
    assert_eq!(sent, 1, "the next exit waits for the word: {next}");
    assert_eq!(next["status"], "ok", "{first}\n{next}");
    let told = report(&next);
    assert_eq!(
        told["closed"],
        json!([{ "coin": "ETH", "szi": "-0.01" }]),
        "{told}"
    );
    assert_eq!(told["closes"], 0, "{told}");
    assert_eq!(live.mock.position("ETH"), d("0.05"), "{told}");
    assert_eq!(closes(&live), 1, "{told}");
}

/// The exchange is 14 s late with every answer. The first close never arrived, the second is on its way when its exit has
/// to end (20 s): its answer is counted all the same, and the next exit waits for it and reports what was sold.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answer_that_comes_after_its_exit_has_ended_is_counted() {
    let (live, me) = beside_a_person(188).await;
    live.mock.delay_answers(14_000);
    live.mock.fail_exchange(502, 1, false);
    let first = live.act(&me, leave()).await;
    live.mock.delay_answers(0);
    assert_eq!(first["status"], "err", "{first}");
    assert_eq!(closes(&live), 2, "{first}");
    let next = live.act(&me, leave()).await;
    assert_eq!(next["status"], "ok", "{first}\n{next}");
    let told = report(&next);
    let sold = json!([{ "coin": "ETH", "szi": "-0.01" }]);
    assert_eq!(
        (&told["closed"], &told["closes"]),
        (&sold, &json!(0)),
        "{told}"
    );
    assert_eq!(live.mock.position("ETH"), d("0.05"), "{told}");
    assert_eq!(closes(&live), 2, "{told}");
}

/// The tokens a bot bought on a spot pair are not sold by its exit: it names them and where they are sold, and is not
/// confirmed. Sold by the bot, or by the person elsewhere, they hold it no more.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_names_the_spot_tokens_it_leaves_until_they_are_sold() {
    for (id, by_person) in [(185, false), (186, true)] {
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
            async move { handle.request(request).await.unwrap() }
        };
        let held = || {
            let request = ApiRequest::BotInfo {
                grant: me.clone(),
                body: json!({ "type": "kerfHeld" }),
            };
            let handle = &desk.handle;
            async move { handle.request(request).await.unwrap() }
        };
        let before = mock.spot_total(BASE_TOKEN);
        let (bid, ask) = mock.bbo(SPOT_COIN);
        let (bid, ask) = (px::wire(bid.unwrap()), px::wire(ask.unwrap()));
        let asset = mock.asset(SPOT_COIN);
        let bought = act(place(ioc(asset, true, &ask, "0.5", 2))).await;
        assert!(status(&bought).get("filled").is_some(), "{bought}");
        let left = act(leave()).await;
        assert_eq!(left["status"], "err", "{left}");
        let told = report(&left);
        assert_eq!(told["confirmed"], false, "{told}");
        assert_eq!(told["left"]["positions"], json!([]), "{told}");
        assert_eq!(told["left"]["spot"][0]["coin"], SPOT_COIN, "{told}");
        assert_eq!(told["left"]["spot"][0]["szi"], "0.5", "{told}");
        let text = left["response"].as_str().unwrap();
        assert!(
            text.contains("spot tokens (0.5 of ") && text.contains("sell them yourself"),
            "{text}"
        );
        let out = held().await;
        assert!(
            out["way_out"]
                .as_str()
                .is_some_and(|t| !t.contains("Stop and close")),
            "{out}"
        );
        // what is left of the 0.5 after the exchange's fee, in whole lots
        assert!(
            before.is_zero(),
            "nobody else's tokens are in the wallet: {before}"
        );
        let have = mock.spot_total(BASE_TOKEN);
        assert!(have > d("0.49") && have < d("0.5"), "{have}");
        if by_person {
            mock.order_from_elsewhere(SPOT_COIN, false, &bid, "0.49");
        } else {
            // the desk reads the wallet again after a buy, and a sale waits for that
            let mut sold = Value::Null;
            for n in 3..40 {
                sold = act(place(ioc(asset, false, &bid, "0.49", n))).await;
                if status(&sold).get("filled").is_some() {
                    break;
                }
                pause(250).await;
            }
            assert!(status(&sold).get("filled").is_some(), "{sold}");
        }
        // a person's sale is known by the wallet, once a read of it is young enough
        let mut last = held().await;
        for _ in 0..80 {
            if last["left"].is_null() {
                break;
            }
            pause(250).await;
            last = held().await;
        }
        assert!(last["left"].is_null(), "by a person: {by_person}, {last}");
        let done = act(leave()).await;
        assert_eq!(done["status"], "ok", "{done}");
        stop(desk).await;
    }
}

/// PAPER: the same words of the same tokens; an exit that leaves the positions says nothing of them.
#[test]
fn a_paper_exit_is_not_confirmed_with_spot_tokens_left() {
    let mut desk = Paper::new();
    let bot = grant(187, BotMode::Paper);
    let tokens = (bot.id, "@999".to_string());
    desk.core.bots.net.insert(tokens, Decimal::from(3));
    let answer = desk.act(&bot, leave());
    assert_eq!(answer["status"], "err", "{answer}");
    assert_eq!(
        report(&answer)["left"]["spot"],
        json!([{ "coin": "@999", "szi": "3" }]),
        "{answer}"
    );
    let only_orders = desk.act(&bot, json!({ "type": "kerfExit" }));
    assert_eq!(only_orders["status"], "ok", "{only_orders}");
}

fn reducing(px: &str, tif: &str, n: usize) -> Value {
    let mut order = ioc(ASSET, false, px, "0.01", n);
    (order["r"], order["t"]) = (json!(true), json!({ "limit": { "tif": tif } }));
    order
}

/// The bot closes its 0.01 itself and the answer is lost: until the exchange has said what became of it neither a second
/// close of its own nor an exit sells beside it, and the person's 0.05 stays.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bots_own_close_that_lost_its_answer_is_not_sold_again() {
    let (live, me) = beside_a_person(187).await;
    let bid = px::wire(live.mock.bbo("ETH").0.expect("ETH has a bid"));
    live.mock.fail_exchange(502, 1, true);
    let lost = live.act(&me, place(reducing(&bid, "Ioc", 2))).await;
    assert!(lost.to_string().contains("unknown: "), "{lost}");
    let again = live.act(&me, place(reducing(&bid, "Ioc", 3))).await;
    assert!(
        again.to_string().contains("limit reduce_only: "),
        "{lost}\n{again}"
    );
    let exit = live.act(&me, leave()).await;
    assert_eq!(exit["status"], "ok", "{exit}");
    pause(1_500).await;
    assert_eq!(live.mock.position("ETH"), d("0.05"), "{exit}");
    assert_eq!(closes(&live), 1, "{exit}");
}

/// Beside a person's position a stop, a target that rests and a close each as large as the bot's own all go, one after
/// another without a pause; the close is not closed twice, and an exit takes the two others off.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_and_a_target_beside_a_person_do_not_hold_the_bots_close() {
    let (live, me) = beside_a_person(188).await;
    let bid = px::wire(live.mock.bbo("ETH").0.expect("ETH has a bid"));
    live.mock.delay_answers(300);
    let mut stop = reducing("1500", "Gtc", 2);
    stop["t"] = json!({ "trigger": { "isMarket": true, "triggerPx": "1500", "tpsl": "sl" } });
    let after = |ms: u64, order: Value| {
        let (live, me) = (&live, &me);
        async move {
            pause(ms).await;
            live.act(me, place(order)).await
        }
    };
    let (stop, target, close, again) = tokio::join!(
        after(0, stop),
        after(30, reducing("2900", "Gtc", 3)),
        after(60, reducing(&bid, "Ioc", 4)),
        after(90, reducing(&bid, "Ioc", 5)),
    );
    live.mock.delay_answers(0);
    assert!(status(&stop).get("resting").is_some(), "{stop}");
    assert!(status(&target).get("resting").is_some(), "{target}");
    assert!(status(&close).get("filled").is_some(), "{close}");
    assert!(again.to_string().contains("limit reduce_only: "), "{again}");
    let exit = live.act(&me, leave()).await;
    assert_eq!(exit["status"], "ok", "{exit}");
    pause(1_500).await;
    assert_eq!(live.mock.position("ETH"), d("0.05"), "{exit}");
    assert_eq!(
        (live.mock.open_orders(), live.mock.open_triggers()),
        (0, 0),
        "{exit}"
    );
}

/// The exit has closed the bot's 0.01, its close is answered; the bot's own closing order comes after it, late. With the
/// bot flat it would sell the person's: it is held, and a new position of the bot can be closed again at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_close_that_comes_after_the_exit_is_held() {
    let (live, me) = beside_a_person(189).await;
    let bid = px::wire(live.mock.bbo("ETH").0.expect("ETH has a bid"));
    let exit = live.act(&me, leave()).await;
    assert_eq!(exit["status"], "ok", "{exit}");
    let late = live.act(&me, place(reducing(&bid, "Ioc", 2))).await;
    assert!(late.to_string().contains("has just closed"), "{late}");
    pause(1_500).await;
    assert_eq!(live.mock.position("ETH"), d("0.05"), "{exit}\n{late}");
    let long = place(ioc(ASSET, true, "2100", "0.01", 3));
    let long = live.act(&me, long).await;
    assert!(status(&long).get("filled").is_some(), "{long}");
    let sold = live.act(&me, place(reducing(&bid, "Ioc", 4))).await;
    assert!(status(&sold).get("filled").is_some(), "{sold}");
    pause(1_500).await;
    assert_eq!(live.mock.position("ETH"), d("0.05"), "{sold}");
}

// ---- E.4: the bot's own closing order filled while the streams said nothing ----

/// What else goes wrong, beside the silent streams.
#[derive(Clone, Copy, Debug)]
enum Second {
    Nothing,
    /// the exchange does not answer what became of an order, three times
    NoWord,
    /// the first request of the exit is not answered, and did not arrive
    LostAnswer,
    /// the node that answers the state of the account is 1.5 s behind: it still shows the bot's 0.01
    LateState,
}

/// A bot holds 0.01 ETH beside 0.05 ETH of a person. Its own closing order rests: a reduce-only limit above the market
/// (a take), or a stop below it (`trigger`). The streams go silent, the market reaches the order and it closes the
/// bot's 0.01: the account holds the person's 0.05 alone, and the desk has heard nothing of it. Then the bot asks to
/// leave, with `flatten`. (what the account holds 6 s later and at the end; what was said.)
async fn exit_after_the_bots_own_close_filled_unseen(
    id: u32,
    trigger: bool,
    second: Second,
) -> (Decimal, Decimal, String) {
    let (live, me) = beside_a_person(id).await;
    let (bid, ask) = live.mock.bbo("ETH");
    let (bid, ask) = (bid.expect("a bid"), ask.expect("an ask"));
    let cloid = format!("0x{:032x}", 0xE4_0000 + id);
    let own = if trigger {
        let fires = px::wire((bid * d("0.997")).round_dp(0));
        let limit = px::wire((bid * d("0.95")).round_dp(0));
        json!({ "a": ASSET, "b": false, "p": limit, "s": "0.01", "r": true, "c": cloid,
            "t": { "trigger": { "isMarket": true, "triggerPx": fires, "tpsl": "sl" } } })
    } else {
        let take = px::wire((ask * d("1.002")).round_dp(0));
        json!({ "a": ASSET, "b": false, "p": take, "s": "0.01", "r": true, "c": cloid,
            "t": { "limit": { "tif": "Gtc" } } })
    };
    let rests = live.act(&me, place(own)).await;
    assert!(status(&rests).get("resting").is_some(), "{rests}");
    pause(1_500).await;
    let before = closes(&live);
    live.mock.stall_streams(true);
    live.mock.shock("ETH", if trigger { "-1" } else { "1" });
    pause(200).await;
    assert_eq!(
        live.mock.position("ETH"),
        d("0.05"),
        "the bot's own order closed its 0.01 (trigger: {trigger})"
    );
    match second {
        Second::Nothing => {}
        Second::NoWord => live.mock.fail_info("orderStatus", None, 502, 3),
        Second::LostAnswer => live.mock.fail_exchange(502, 1, false),
        Second::LateState => live.mock.freeze_account(1_500),
    }
    let exit = live.act(&me, leave()).await;
    pause(1_500).await;
    live.mock.stall_streams(false);
    pause(4_500).await;
    let held = live.mock.position("ETH");
    let again = live.act(&me, leave()).await;
    pause(1_000).await;
    let end = live.mock.position("ETH");
    let told = format!(
        "its own close was a {}, the second fault: {second:?}\nthe exit: {exit}\nthe next exit: {again}\nclosing orders the exits sent: {}\nthe account held {held} ETH 6 s after the exit and {end} at the end",
        if trigger { "stop" } else { "take" },
        closes(&live) - before
    );
    (held, end, told)
}

/// One fault, the streams: the take filled unseen. What the exit sells is the bot's, and the bot holds nothing: the
/// person's 0.05 is not touched.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e4_an_exit_after_the_bots_own_take_filled_unseen_sells_nothing_of_the_persons() {
    let (held, end, told) =
        exit_after_the_bots_own_close_filled_unseen(191, false, Second::Nothing).await;
    assert_eq!((held, end), (d("0.05"), d("0.05")), "{told}");
}

/// One fault, the streams: the stop fired unseen.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e4_an_exit_after_the_bots_own_stop_fired_unseen_sells_nothing_of_the_persons() {
    let (held, end, told) =
        exit_after_the_bots_own_close_filled_unseen(192, true, Second::Nothing).await;
    assert_eq!((held, end), (d("0.05"), d("0.05")), "{told}");
}

/// Two faults: the streams say nothing, and the exchange does not answer what became of an order.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e4_two_faults_silent_streams_and_no_word_of_the_order() {
    for (id, trigger) in [(193, false), (194, true)] {
        let (held, end, told) =
            exit_after_the_bots_own_close_filled_unseen(id, trigger, Second::NoWord).await;
        assert_eq!((held, end), (d("0.05"), d("0.05")), "{told}");
    }
}

/// Two faults: the streams say nothing, and the first request of the exit is lost on its way.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e4_two_faults_silent_streams_and_a_request_of_the_exit_lost() {
    for (id, trigger) in [(195, false), (196, true)] {
        let (held, end, told) =
            exit_after_the_bots_own_close_filled_unseen(id, trigger, Second::LostAnswer).await;
        assert_eq!((held, end), (d("0.05"), d("0.05")), "{told}");
    }
}

/// Two faults: the streams say nothing, and the node that answers the state of the account is 1.5 s behind.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e4_two_faults_silent_streams_and_a_node_that_is_behind() {
    for (id, trigger) in [(197, false), (198, true)] {
        let (held, end, told) =
            exit_after_the_bots_own_close_filled_unseen(id, trigger, Second::LateState).await;
        assert_eq!((held, end), (d("0.05"), d("0.05")), "{told}");
    }
}

// ---- D.6: a closing order the exchange refuses ----

/// (D.6) A bot is long 0.01 ETH; a person is short 0.05 from another app, so the account is short 0.04 and the bot's
/// size stands against the person's. The exit's closing order (a reduce-only sell) is refused: "Reduce only order
/// would increase position". Nothing is sold, the bot's count of the market ends - and the report says so, where it
/// used to be set to zero without a word.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_whose_close_the_exchange_refuses_says_what_became_of_the_bots_size() {
    let live = Live::start().await;
    let me = bot_on(199, "ETH");
    let long = live
        .act(&me, place(ioc(ASSET, true, "2100", "0.01", 1)))
        .await;
    assert!(status(&long).get("filled").is_some(), "{long}");
    pause(1_500).await;
    live.mock.order_from_elsewhere("ETH", false, "1700", "0.05");
    pause(1_500).await;
    assert_eq!(live.mock.position("ETH"), d("-0.04"));
    let answer = live.act(&me, leave()).await;
    let told = report(&answer);
    assert_eq!(live.mock.position("ETH"), d("-0.04"), "nothing was sold");
    assert_eq!(told["closed"], json!([]), "{told}");
    let notes = told["notes"].to_string();
    assert!(
        notes.contains("the account holds -0.04")
            && notes.contains("the bot's 0.01")
            && notes.contains("not counted as the bot's any more"),
        "{told}"
    );
    assert_eq!(answer["status"], "ok", "{answer}");
    assert_eq!(told["left"]["positions"], json!([]), "{told}");
    // one closing order was tried, and no more
    assert_eq!(closes(&live), 1, "{told}");
}

/// (D.6) The refusal's text alone does not say why. With the account holding a long there (the simulator's word is
/// exact in PAPER) the bot's count stays as it is; with nothing there it ends.
#[test]
fn a_refused_close_ends_the_bots_count_only_when_the_account_holds_nothing_there() {
    let mut desk = Paper::new();
    let bot = grant(189, BotMode::Paper);
    let coin = desk.coin.clone();
    let refusal = ExecResult::rejected("Reduce only order would increase position. asset=0");
    let close = |desk: &mut Paper, req_id: u64| {
        let cloid = super::bots_desk::close_cloid(req_id);
        desk.core.bots.cloids.insert(cloid, (bot.id, None));
        desk.core
            .bot_close_answer(0, req_id, coin.clone(), false, &refusal)
    };
    let mine = (bot.id, coin.clone());
    desk.core.bots.net.insert(mine.clone(), Decimal::from(3));
    // the account holds 5 there: the refusal had another reason
    desk.core.paper.on_fill_for_test(&coin, true, 5, 10.0);
    assert!(close(&mut desk, 7_001));
    assert_eq!(
        desk.core.bots.net[&mine],
        Decimal::from(3),
        "still the bot's"
    );
    // the account holds nothing there
    desk.core.paper.on_fill_for_test(&coin, false, 5, 10.0);
    assert!(close(&mut desk, 7_002));
    assert!(desk.core.bots.net[&mine].is_zero());
    let events = desk
        .ask(&bot, json!({ "type": "kerfState", "kerfGateway": true }))
        .unwrap()
        .to_string();
    assert!(
        events.contains("close_refused") && events.contains("not counted as the bot's any more"),
        "{events}"
    );
}
