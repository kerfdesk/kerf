// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The insurance of a bot's orders and the account's allowances: what is answered `ok` is held by the exchange, a stop is
//! never put at risk for it, and bots are refused before the exchange would refuse them, cancels and exits never.

use super::core_bot_asks_tests::{grant, place, status, Live, Paper, ASSET};
use super::*;
use crate::bots::BotMode;

fn cloid(n: usize) -> String {
    format!("0x{:032x}", 0xB000 + n)
}

fn schedule(at: u64) -> Value {
    json!({ "type": "scheduleCancel", "time": at })
}

#[test]
fn the_time_a_bot_asked_for_takes_its_own_orders_and_nobody_elses() {
    let mut desk = Paper::new();
    let (bot, other) = (grant(1, BotMode::Paper), grant(2, BotMode::Paper));
    // the other bot is on the desk's second market: a market is one bot's at a time
    let (_, elsewhere) = desk.second_market();
    for (who, n, px) in [(&bot, 1, "9.5"), (&bot, 2, "9.4"), (&other, 3, "9.3")] {
        let mut order = desk.limit(true, px, "5", "Alo", &cloid(n));
        if who.id == other.id {
            order["a"] = json!(elsewhere);
        }
        let answer = desk.act(who, place(order));
        assert!(status(&answer)["resting"].is_object(), "{answer}");
    }
    let soon = desk.act(&bot, schedule(now_ms() + 3_000));
    assert!(
        soon["response"]
            .as_str()
            .unwrap()
            .contains("at least 5 seconds"),
        "{soon}"
    );

    // the switch is off in the desk: the bot is not told that the exchange holds anything
    let at = now_ms() + 10_000;
    let answer = desk.act(&bot, schedule(at));
    assert_eq!(answer["status"], "err", "{answer}");
    assert!(
        answer["response"]
            .as_str()
            .unwrap()
            .contains("switch is off"),
        "{answer}"
    );
    assert!(desk.core.dms.armed_until.is_none());

    desk.core.bot_safety_tick(at - 1);
    pump(&mut desk.core, &mut desk.rx);
    assert_eq!(desk.core.orders_view().len(), 3, "not before its time");
    desk.core.bot_safety_tick(at);
    pump(&mut desk.core, &mut desk.rx);
    assert!(desk.core.bot_exit_orders(1, &[]).is_empty());
    assert_eq!(desk.core.bot_exit_orders(2, &[]).len(), 1);

    // taken back: nothing happens at its time
    let at = now_ms() + 10_000;
    desk.act(&other, schedule(at));
    let answer = desk.act(&other, json!({ "type": "scheduleCancel" }));
    assert_eq!(answer["status"], "ok", "{answer}");
    desk.core.bot_safety_tick(at + 1);
    pump(&mut desk.core, &mut desk.rx);
    assert_eq!(desk.core.bot_exit_orders(2, &[]).len(), 1);
}

#[test]
fn while_a_stop_of_a_bot_rests_the_exchange_holds_no_deadline() {
    let mut desk = Paper::new();
    let bot = grant(1, BotMode::Paper);
    desk.core
        .on_api(ApiRequest::DmsEnable { on: true })
        .unwrap();
    let order = desk.limit(true, "9.5", "5", "Alo", &cloid(1));
    desk.act(&bot, place(order));
    let at = now_ms() + 60_000;
    let answer = desk.act(&bot, schedule(at));
    assert_eq!(answer["status"], "ok", "{answer}");
    assert!(desk.core.dms.armed_until.is_some());

    let stop = json!({ "a": desk.asset, "b": true, "p": "12", "s": "5", "r": false, "c": cloid(2),
        "t": { "trigger": { "isMarket": true, "triggerPx": "11", "tpsl": "sl" } } });
    let answer = desk.act(&bot, place(stop));
    assert!(status(&answer)["error"].is_null(), "{answer}");
    desk.core.dms_tick(now_ms());
    assert!(desk.core.dms.armed_until.is_none(), "the stop is safe");
    let told = desk.ask(&bot, json!({ "type": "kerfLimits" })).unwrap();
    assert_eq!(told["insurance"]["armed"], false, "{told}");
    assert!(
        told["insurance"]["why"]
            .as_str()
            .unwrap()
            .contains("a stop rests"),
        "{told}"
    );
    let answer = desk.act(&bot, schedule(at));
    assert!(
        answer["response"]
            .as_str()
            .unwrap()
            .contains("a stop rests"),
        "{answer}"
    );

    let cancel =
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": desk.asset, "cloid": cloid(2) }] });
    desk.act(&bot, cancel);
    desk.core.dms.last_sent_ms = 0;
    desk.core.dms_tick(now_ms());
    assert!(
        desk.core.dms.armed_until.is_some(),
        "armed again without it"
    );
}

#[test]
fn live_the_account_keeps_its_last_requests_for_cancels_and_exits() {
    let (mut core, _rx, _ui) = offline_core(4);
    core.exec_mode = ExecMode::Live;
    let now = now_ms();
    let rule = |core: &Core| core.bot_broker_refusal(7, now).map(|(rule, _)| rule);
    assert_eq!(rule(&core), None);

    // 1 900 left: a bot that has spent more than it traded waits, a new one does not
    core.limiter.set_budget(8_100, 10_000);
    assert_eq!(rule(&core), None);
    core.bot_count_request(7, &json!({ "type": "cancel", "cancels": [1, 2, 3] }));
    assert_eq!(rule(&core), Some("address_budget"));
    assert!(core.bot_broker_refusal(8, now).is_none());
    core.limiter.set_budget(9_800, 10_000);
    assert!(
        core.bot_broker_refusal(8, now).is_some(),
        "the reserve is nobody's"
    );
    core.limiter.set_budget(0, 1_000_000);
    assert_eq!(rule(&core), None);

    // the day's actions: only in the modes that have the cap
    core.bots.safety = Default::default();
    core.bots.memory.actions = (now / 86_400_000, 47_500);
    core.bot_safety_tick(now);
    assert_eq!(rule(&core), None);
    core.account_mode = hl_core::account::AccountMode::Unified;
    assert_eq!(rule(&core), Some("actions_day"));
    core.bot_safety_tick(now + 86_400_000);
    assert_eq!(rule(&core), None, "a new day");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_ok_means_that_the_exchange_holds_the_deadline() {
    let live = Live::start().await;
    let bot = grant(930, BotMode::Live);
    let order = json!({ "a": ASSET, "b": true, "p": "1900", "s": "0.05", "r": false, "c": cloid(1),
        "t": { "limit": { "tif": "Alo" } } });
    live.act(&bot, place(order)).await;
    let answer = live.act(&bot, schedule(now_ms() + 60_000)).await;
    assert_eq!(answer["status"], "err", "{answer}");
    assert!(live.mock.dead_mans_switch().1.is_none());

    live.desk
        .handle
        .request(ApiRequest::DmsEnable { on: true })
        .await
        .unwrap();
    let answer = live.act(&bot, schedule(now_ms() + 60_000)).await;
    assert_eq!(answer["status"], "ok", "{answer}");
    assert!(live.mock.dead_mans_switch().1.is_some());

    let stop = json!({ "a": ASSET, "b": true, "p": "2150", "s": "0.05", "r": false, "c": cloid(2),
        "t": { "trigger": { "isMarket": true, "triggerPx": "2100", "tpsl": "sl" } } });
    let answer = live.act(&bot, place(stop)).await;
    assert!(status(&answer)["error"].is_null(), "{answer}");
    let until = Instant::now() + Duration::from_secs(5);
    while live.mock.dead_mans_switch().1.is_some() {
        assert!(
            Instant::now() < until,
            "a stop rests and the deadline still stands"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(live.mock.dead_mans_switch().2, 0, "it never fired");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_bot_without_pauses_leaves_room_for_cancels() {
    let live = Live::start().await;
    let bot = grant(931, BotMode::Live);
    let cancel = |n: usize| json!({ "type": "cancelByCloid", "cancels": [{ "asset": ASSET, "cloid": cloid(n) }] });
    let mut refused = 0;
    for n in 0..1_100 {
        let order = json!({ "a": ASSET, "b": true, "p": "1900", "s": "0.05", "r": false, "c": cloid(n),
            "t": { "limit": { "tif": "Alo" } } });
        let answer = live.act(&bot, place(order)).await;
        if status(&answer)["resting"].is_object() {
            let gone = live.act(&bot, cancel(n)).await;
            assert_eq!(status(&gone), "success", "{gone}");
        } else {
            let said = status(&answer)["error"].as_str().unwrap_or("");
            assert!(said.starts_with("limit weight: "), "{answer}");
            refused += 1;
            if refused == 20 {
                break;
            }
        }
    }
    assert_eq!(refused, 20, "the share of new orders ends");
    let told = live
        .ask(&bot, json!({ "type": "kerfBudget" }))
        .await
        .unwrap();
    let used = told["weight_min"]["used"].as_u64().unwrap();
    assert!((955..=1_000).contains(&used), "{told}");
    assert!(
        told["refused_now"].as_str().unwrap().starts_with("weight"),
        "{told}"
    );
    assert!(told["bot"]["requests_day"].as_u64().unwrap() > 0, "{told}");
}

#[test]
fn a_market_order_waits_for_the_whole_book_after_a_jump() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    bot.limits.max_price_bps = 100.0;
    let jump = |desk: &mut Paper| {
        let coin = desk.coin.clone();
        let ask = desk.core.books[&coin].asks[0].clone();
        desk.core.books.get_mut(&coin).unwrap().asks = vec![hl_core::book::Level {
            sz: Decimal::new(1, 2),
            ..ask
        }];
    };
    let send = |desk: &mut Paper, n: usize| {
        let (reply, answer) = tokio::sync::oneshot::channel();
        let order = place(desk.limit(true, "10.5", "5", "Ioc", &cloid(n)));
        desk.core.bot_action(bot.clone(), order, 10_000.0, reply);
        pump(&mut desk.core, &mut desk.rx);
        answer
    };
    jump(&mut desk);
    let mut answer = send(&mut desk, 1);
    assert!(answer.try_recv().is_err(), "it waits");
    desk.quote(10.0);
    desk.core.bot_tick(now_ms());
    pump(&mut desk.core, &mut desk.rx);
    let told = answer.try_recv().unwrap().unwrap();
    assert!(status(&told)["filled"].is_object(), "{told}");

    // the book stays short: the limit has the word
    jump(&mut desk);
    let mut answer = send(&mut desk, 2);
    desk.core.bot_tick(now_ms() + 501);
    pump(&mut desk.core, &mut desk.rx);
    let told = answer.try_recv().unwrap().unwrap();
    assert!(told.to_string().contains("limit price"), "{told}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_a_fill_missed_in_a_break_is_told_after_it() {
    let live = Live::start().await;
    let bot = grant(932, BotMode::Live);
    let order = json!({ "a": ASSET, "b": true, "p": "1900", "s": "0.05", "r": false, "c": cloid(1),
        "t": { "limit": { "tif": "Alo" } } });
    let answer = live.act(&bot, place(order)).await;
    assert!(status(&answer)["resting"].is_object(), "{answer}");
    let mut feed = crate::bots::feed().subscribe();
    live.mock
        .set_book("ETH", &[("1890", "5")], &[("1910", "5")]);
    live.mock.silence_sockets();
    live.mock.taker("ETH", false, "1900", "0.05");
    assert_eq!(live.mock.position("ETH"), Decimal::new(5, 2));
    let mut told = Vec::new();
    let until = Instant::now() + Duration::from_secs(30);
    while Instant::now() < until {
        let next = tokio::time::timeout(Duration::from_secs(1), feed.recv()).await;
        if let Ok(Ok((932, "userFills", text))) = next {
            told.push(text.to_string());
        } else if !told.is_empty() {
            break;
        }
    }
    assert_eq!(told.len(), 1, "once: {told:?}");
    let own = live
        .ask(&bot, json!({ "type": "userFills" }))
        .await
        .unwrap();
    assert_eq!(own.as_array().unwrap().len(), 1, "{own}");
    assert_eq!(own[0]["sz"], "0.05", "{own}");
}

/// Four bots, each on its market, send without a pause until the account has no room for new orders.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_four_bots_without_pauses_are_never_refused_by_the_exchange() {
    let live = std::sync::Arc::new(Live::start().await);
    let hip3 = hl_core::hip3::asset_id(crate::mock_exchange::HIP3_DEX_INDEX, 1);
    let markets = [
        ("BTC", 0, "59000", "0.001"),
        ("ETH", 1, "1900", "0.05"),
        ("HYPE", 2, "39", "1"),
        (crate::mock_exchange::HIP3_STANDARD_COIN, hip3, "98", "1"),
    ];
    // the same cancel with nobody else about
    let mut calm = Vec::new();
    for n in 0..30 {
        let order = json!({ "a": 1, "b": true, "p": "1900", "s": "0.05", "r": false, "c": cloid(5_000 + n),
            "t": { "limit": { "tif": "Alo" } } });
        let mut alone = grant(941, BotMode::Live);
        alone.coins = vec!["ETH".into()];
        live.act(&alone, place(order)).await;
        let cancel = json!({ "type": "cancelByCloid", "cancels": [{ "asset": 1, "cloid": cloid(5_000 + n) }] });
        let from = Instant::now();
        live.act(&alone, cancel).await;
        calm.push(from.elapsed());
    }
    calm.sort();
    let mut jobs = Vec::new();
    for (i, (coin, asset, px, sz)) in markets.into_iter().enumerate() {
        let live = live.clone();
        jobs.push(tokio::spawn(async move {
            let mut bot = grant(940 + i as u32, BotMode::Live);
            bot.coins = vec![coin.to_string()];
            let (mut cancels, mut placed, mut refused) = (Vec::new(), 0, 0);
            for n in 0..2_000 {
                let cloid = cloid(10_000 * (i + 1) + n);
                let order = json!({ "a": asset, "b": true, "p": px, "s": sz, "r": false, "c": cloid,
                    "t": { "limit": { "tif": "Alo" } } });
                let answer = live.act(&bot, place(order)).await;
                if !status(&answer)["resting"].is_object() {
                    let said = answer.to_string();
                    assert!(said.contains("limit weight"), "{coin}: {said}");
                    refused += 1;
                    if refused > 5 {
                        break;
                    }
                    continue;
                }
                placed += 1;
                let cancel = json!({ "type": "cancelByCloid", "cancels": [{ "asset": asset, "cloid": cloid }] });
                let from = Instant::now();
                let gone = live.act(&bot, cancel).await;
                cancels.push(from.elapsed());
                assert_eq!(status(&gone), "success", "{gone}");
            }
            let from = Instant::now();
            let out = live.act(&bot, json!({ "type": "kerfExit", "flatten": true })).await;
            assert_eq!(out["response"]["data"]["confirmed"], true, "{out}");
            assert!(from.elapsed() < Duration::from_secs(20));
            (placed, refused, cancels)
        }));
    }
    let (mut placed, mut refused, mut cancels) = (0, 0, Vec::new());
    for job in jobs {
        let (p, r, c) = job.await.unwrap();
        (placed, refused) = (placed + p, refused + r);
        cancels.extend(c);
    }
    cancels.sort();
    let told = live
        .ask(&grant(940, BotMode::Live), json!({ "type": "kerfBudget" }))
        .await
        .unwrap();
    println!("alone: cancel p50 {:?} max {:?}", calm[15], calm[29]);
    println!(
        "placed {placed}, held back {refused}, cancel p50 {:?} p99 {:?}, weight {}",
        cancels[cancels.len() / 2],
        cancels[cancels.len() * 99 / 100],
        told["weight_min"]["used"]
    );
    assert!(
        told["weight_min"]["used"].as_u64().unwrap() <= 1_200,
        "{told}"
    );
    assert_eq!(live.mock.dead_mans_switch().2, 0);
}

/// What the bot was told about a position without a stop.
fn no_stop_told(desk: &Paper, bot: u32) -> Vec<Value> {
    desk.core
        .bots
        .events
        .get(&bot)
        .map(|kept| {
            kept.iter()
                .filter(|e| e["event"] == "no_stop")
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

fn stop_of(desk: &Paper, sz: &str, n: usize) -> Value {
    json!({ "a": desk.asset, "b": false, "p": "8", "s": sz, "r": true, "c": cloid(n),
        "t": { "trigger": { "isMarket": true, "triggerPx": "9.6", "tpsl": "sl" } } })
}

/// A minute and more of the bots' safety look.
fn a_minute(desk: &mut Paper) {
    let start = now_ms();
    for step in 0..=62 {
        desk.core.bot_safety_tick(start + step * 1_000);
        pump(&mut desk.core, &mut desk.rx);
    }
}

/// (1.3.0, the audit's list) `no_stop` is about the bot's own position and the size its own stops cover. Any
/// stop-loss on the market put the warning out, so a stop of a tenth of the position left the other nine tenths bare
/// with nothing said.
#[test]
fn a_position_is_bare_until_the_bots_own_stops_cover_it() {
    // a stop of a tenth of the position
    let mut desk = Paper::new();
    let bot = grant(9_103, BotMode::Paper);
    let buy = desk.limit(true, "10.5", "50", "Ioc", &cloid(4));
    let bought = desk.act(&bot, place(buy));
    assert!(status(&bought)["filled"].is_object(), "{bought}");
    let stop = stop_of(&desk, "5", 5);
    let placed = desk.act(&bot, place(stop));
    assert!(status(&placed)["resting"].is_object(), "{placed}");
    a_minute(&mut desk);
    let told = no_stop_told(&desk, bot.id);
    println!("PPV_REACHED a stop of a tenth: {told:?}");
    assert_eq!(
        told.len(),
        1,
        "a stop of a tenth of the position is not its stop: {told:?}"
    );
    assert!(
        told[0]["position"] == "50" && told[0]["stops"] == "5",
        "{told:?}"
    );

    // the rest of it comes under a second stop: nothing more is said
    let stop = stop_of(&desk, "45", 6);
    let placed = desk.act(&bot, place(stop));
    assert!(status(&placed)["resting"].is_object(), "{placed}");
    a_minute(&mut desk);
    assert_eq!(no_stop_told(&desk, bot.id).len(), 1);

    // the control: a position with no stop at all is told as before, now with its size and what its stops cover
    let mut desk = Paper::new();
    let bare = grant(9_101, BotMode::Paper);
    let buy = desk.limit(true, "10.5", "5", "Ioc", &cloid(1));
    let bought = desk.act(&bare, place(buy));
    assert!(status(&bought)["filled"].is_object(), "{bought}");
    a_minute(&mut desk);
    let told = no_stop_told(&desk, bare.id);
    assert_eq!(told.len(), 1, "{told:?}");
    assert_eq!(told[0]["coin"], desk.coin.as_str());
    assert!(
        told[0]["position"] == "5" && told[0]["stops"] == "0",
        "{told:?}"
    );
}

/// The time a bot asked for comes between two pieces of a slice, with nothing resting: the slice ends all the same.
#[test]
fn a_scheduled_cancel_ends_an_intent_with_nothing_resting() {
    let mut desk = Paper::new();
    let bot = grant(731, BotMode::Paper);
    let action = json!({ "type": "kerfIntent", "intent": "slice", "client_id": "sl", "coin": desk.coin,
        "side": "buy", "usd": 70, "duration_s": 600, "min_px": 9.5, "max_px": 10.5, "end": "cancel" });
    let answer = desk.act(&bot, action);
    assert_eq!(answer["status"], "ok", "{answer}");
    let t = now_ms();
    let at = t + 60_000;
    desk.act(&bot, schedule(at));
    // out of its corridor the piece is pulled
    desk.quote(9.0);
    for s in 1..6 {
        desk.core.bot_tick(t + s * 300);
        pump(&mut desk.core, &mut desk.rx);
    }
    assert_eq!(desk.core.paper.orders().count(), 0);
    assert!(desk.core.bot_works_open(bot.id, &[], false), "it waits");
    for s in 1..6 {
        desk.core.bot_tick(at + s * 1_000);
        pump(&mut desk.core, &mut desk.rx);
    }
    assert!(
        !desk.core.bot_works_open(bot.id, &[], false),
        "it has ended"
    );
}
