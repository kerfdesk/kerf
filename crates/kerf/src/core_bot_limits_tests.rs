// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The limits a person set hold at the moment an order goes out, whatever number a bot writes and however long its
//! request waited; and what a bot is told of an order is what becomes of it.

use super::super::core_bot_asks_tests::{grant, place, status, Paper, WRITTEN};
use super::*;

#[path = "core_bot_look_review_tests.rs"]
mod look_review;
#[path = "core_bot_limits_review_tests.rs"]
mod review;
#[path = "core_bot_speed_review_tests.rs"]
mod speed_review;

fn cid(n: u64) -> String {
    format!("0x{n:032x}")
}

/// Sends an action and reads nothing yet: the desk's own messages wait in its queue.
fn send(
    core: &mut Core,
    who: &BotGrant,
    action: Value,
) -> oneshot::Receiver<Result<Value, String>> {
    let (reply, answer) = oneshot::channel();
    core.bot_action(who.clone(), action, 0.0, reply);
    answer
}

fn came(answer: &mut oneshot::Receiver<Result<Value, String>>) -> Value {
    answer
        .try_recv()
        .expect("the answer came")
        .expect("an answer")
}

/// The refusal of the order at `slot`, or of the whole request; "" when there is none.
fn why(answer: &Value, slot: usize) -> String {
    if answer["status"] == "err" {
        return answer["response"].as_str().unwrap_or("").to_string();
    }
    answer["response"]["data"]["statuses"][slot]["error"]
        .as_str()
        .unwrap_or("")
        .to_string()
}

fn batch(orders: Vec<Value>) -> Value {
    json!({ "type": "order", "grouping": "na", "orders": orders })
}

fn cancel(asset: u32, cloids: &[String]) -> Value {
    let cancels: Vec<Value> = cloids
        .iter()
        .map(|c| json!({ "asset": asset, "cloid": c }))
        .collect();
    json!({ "type": "cancelByCloid", "cancels": cancels })
}

fn stop(asset: u32, trigger: &str, tpsl: &str, sz: &str, cloid: &str) -> Value {
    json!({ "a": asset, "b": false, "p": trigger, "s": sz, "r": true, "c": cloid,
        "t": { "trigger": { "isMarket": true, "triggerPx": trigger, "tpsl": tpsl } } })
}

/// The desk's list of tokens says this of the bot from now.
fn listed(core: &Core, who: &BotGrant) {
    let mut roster = core.bots.watch.roster.lock().unwrap();
    roster.retain(|g| g.id != who.id);
    roster.push(who.clone());
}

fn tick(desk: &mut Paper, at: u64) {
    desk.core.bot_tick(at);
    pump(&mut desk.core, &mut desk.rx);
}

/// A LIVE desk whose exchange says nothing until the test does.
fn live() -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
    String,
    u32,
) {
    let (mut core, mut rx, ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    let asset = core.universe.markets[0].asset_id;
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    pump(&mut core, &mut rx);
    core.exec_mode = ExecMode::Live;
    let t = now_ms();
    core.dex_requested_ms
        .insert(hip3::split_coin(&coin).0.to_string(), t);
    core.bots.accounts.book.open(1, &coin, t / DAY);
    (core, rx, ui, coin, asset)
}

const DAY: u64 = 86_400_000;

/// The histories a random test walks: the first `n`, or those of `KERF_SEEDS=from-to` for a long run.
fn seeds(n: u64) -> std::ops::RangeInclusive<u64> {
    let asked = std::env::var("KERF_SEEDS").ok();
    let asked = asked.as_deref().and_then(|text| text.split_once('-'));
    match asked.map(|(from, to)| (from.parse(), to.parse())) {
        Some((Ok(from), Ok(to))) => from..=to,
        _ => 1..=n,
    }
}

/// What a person changes in the limits of a bot.
type Change = fn(&mut BotGrant);

// ---- a number that is no size and no price ----

/// A size below zero was taken off what the bot's orders come to, and the next order of the same batch passed a limit
/// it is above. The exchange refuses the first and takes the second.
#[test]
fn an_order_of_less_than_nothing_makes_no_room_for_the_next_one() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    bot.limits.max_position_usd = 50.0;
    let minus = desk.limit(true, "9.9", "-10", "Alo", &cid(1));
    let plus = desk.limit(true, "9.9", "10", "Alo", &cid(2));
    let answer = desk.act(&bot, batch(vec![minus, plus]));
    assert!(
        why(&answer, 1).starts_with("limit max_position"),
        "{answer}"
    );
    assert!(why(&answer, 0).contains("invalid size"), "{answer}");
    assert_eq!(desk.core.paper.orders().count(), 0);
}

/// The same through `batchModify`: the first change to a size below zero, the second to one above the limit.
#[test]
fn a_change_to_less_than_nothing_makes_no_room_for_the_next_one() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    bot.limits.max_position_usd = 50.0;
    let two = |desk: &Paper, n| desk.limit(true, "9.9", "2", "Alo", &cid(n));
    let orders = vec![two(&desk, 1), two(&desk, 2)];
    let answer = desk.act(&bot, batch(orders));
    assert_eq!(why(&answer, 0) + &why(&answer, 1), "", "{answer}");
    let to = |desk: &Paper, n, sz| json!({ "oid": cid(n), "order": desk.limit(true, "9.9", sz, "Alo", &cid(n)) });
    let action =
        json!({ "type": "batchModify", "modifies": [to(&desk, 1, "-10"), to(&desk, 2, "10")] });
    let answer = desk.act(&bot, action);
    assert!(
        why(&answer, 1).starts_with("limit max_position"),
        "{answer}"
    );
    let sizes: Vec<Decimal> = desk.core.paper.orders().map(|o| o.sz).collect();
    assert_eq!(sizes, [Decimal::from(2), Decimal::from(2)]);
}

/// Every place a bot writes a number in an order: zero, minus and minus zero are refused by the desk in the words of
/// the exchange with the name of the field, and leave nothing in the limits.
#[test]
fn a_size_or_a_price_that_is_not_above_zero_is_refused_and_counts_for_nothing() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    bot.limits.max_position_usd = 50.0;
    let asset = desk.asset;
    let coin = desk.coin.clone();
    let bought = desk.limit(true, "10.1", "1", "Ioc", &cid(1));
    assert_eq!(why(&desk.act(&bot, place(bought)), 0), "");
    let rests = desk.limit(true, "9.9", "2", "Alo", &cid(2));
    assert_eq!(why(&desk.act(&bot, place(rests)), 0), "");
    let before = desk.core.bots.wall.working(1, &coin);
    let mut n = 10;
    for (field, words) in [
        ("p", "invalid price"),
        ("s", "size"),
        ("triggerPx", "TP/SL price"),
    ] {
        for bad in [
            json!("0"),
            json!("-0"),
            json!("0.0"),
            json!("-5"),
            json!("-0.01"),
            json!(-5),
            json!(0),
        ] {
            let mut each = Vec::new();
            for reduce in [false, true] {
                n += 1;
                let mut order = desk.limit(!reduce, "9.9", "1", "Gtc", &cid(n));
                order["r"] = json!(reduce);
                if field == "triggerPx" {
                    order = stop(asset, "9", "sl", "1", &cid(n));
                    order["r"] = json!(reduce);
                    order["t"]["trigger"]["triggerPx"] = bad.clone();
                } else {
                    order[field] = bad.clone();
                    let mut modify = order.clone();
                    modify["b"] = json!(true);
                    modify["r"] = json!(false);
                    each.push(json!({ "type": "modify", "oid": cid(2), "order": modify }));
                    let mut group = stop(asset, "9", "sl", "1", &cid(n + 1000));
                    let entry = desk.limit(true, "9.9", "1", "Gtc", &cid(n + 2000));
                    group[field] = bad.clone();
                    each.push(json!({ "type": "order", "grouping": "normalTpsl", "orders": [entry, group] }));
                }
                each.push(place(order));
            }
            for action in each {
                let answer = desk.act(&bot, action.clone());
                let said = why(&answer, 0);
                assert!(
                    said.contains(words) && said.contains(&format!("`{field}`")),
                    "{field} {bad}: {action} -> {answer}"
                );
            }
        }
    }
    assert_eq!(desk.core.bots.wall.working(1, &coin), before);
    assert_eq!(desk.core.paper.orders().count(), 1);
    assert!(desk.core.bots.held.is_empty());
}

/// The numbers of an intent, and the actions with a number that the desk does not pass at all.
#[test]
fn an_intent_of_nothing_is_not_started() {
    let mut desk = Paper::new();
    let bot = grant(1, BotMode::Paper);
    let coin = desk.coin.clone();
    let mut n = 0;
    let mut start = |desk: &mut Paper, key: &str, value: Value| {
        n += 1;
        let mut action = json!({ "type": "kerfIntent", "intent": "smart_maker", "client_id": format!("i{n}"), "coin": coin, "side": "buy", "usd": 50 });
        if key == "size" {
            action.as_object_mut().unwrap().remove("usd");
        }
        action[key] = value;
        desk.act(&bot, action)
    };
    for key in ["size", "usd", "limit_px", "deadline_s", "sl_pct", "tp_pct"] {
        for bad in [json!(0), json!(-5), json!("-0"), json!("-1")] {
            let answer = start(&mut desk, key, bad);
            assert!(why(&answer, 0).contains("above zero"), "{key}: {answer}");
        }
    }
    // above zero, and nothing once it is cut to the market's step
    for key in ["size", "usd"] {
        let answer = start(&mut desk, key, json!("0.000000000001"));
        assert!(why(&answer, 0).contains("size"), "{key}: {answer}");
    }
    assert!(desk.core.bots.wall.coins(1).is_empty());
    let asset = desk.asset;
    for action in [
        json!({ "type": "twapOrder", "twap": { "a": asset, "b": true, "s": "-5", "r": false, "m": 5, "t": false } }),
        json!({ "type": "updateIsolatedMargin", "asset": asset, "isBuy": true, "ntli": -5 }),
    ] {
        let answer = desk.act(&bot, action);
        assert!(why(&answer, 0).contains("does not pass"), "{answer}");
    }
}

// ---- what waited goes out by the limits of now ----

/// An order on a market the desk has no book of; its answer waits.
fn parked(desk: &mut Paper, bot: &BotGrant) -> (oneshot::Receiver<Result<Value, String>>, u32) {
    let asset = desk.core.universe.markets[1].asset_id;
    let order = json!({ "a": asset, "b": true, "p": "9.9", "s": "2", "r": false, "c": cid(3), "t": { "limit": { "tif": "Alo" } } });
    let mut answer = send(&mut desk.core, bot, place(order));
    pump(&mut desk.core, &mut desk.rx);
    assert!(answer.try_recv().is_err(), "it waits for the book");
    (answer, asset)
}

/// While an order waited for its book, a person made the limits smaller, took the market off the token, or stopped it.
#[test]
fn an_order_that_waited_for_its_book_goes_out_by_the_limits_of_now() {
    let changes: [(&str, Change); 4] = [
        ("limit max_position", |g| g.limits.max_position_usd = 5.0),
        ("limit max_order", |g| g.max_order_usd = 5.0),
        ("limit markets", |g| g.coins = vec!["NOTHING".into()]),
        ("limit stopped", |g| g.kept.by_person = true),
    ];
    for (rule, change) in changes {
        let mut desk = Paper::new();
        let bot = grant(1, BotMode::Paper);
        listed(&desk.core, &bot);
        let (mut answer, _) = parked(&mut desk, &bot);
        let mut now = bot.clone();
        change(&mut now);
        listed(&desk.core, &now);
        desk.second_market();
        tick(&mut desk, now_ms());
        let told = came(&mut answer);
        assert!(why(&told, 0).starts_with(rule), "{rule}: {told}");
        assert_eq!(desk.core.paper.orders().count(), 0, "{rule}");
    }
    // nothing changed: it goes
    let mut desk = Paper::new();
    let bot = grant(1, BotMode::Paper);
    listed(&desk.core, &bot);
    let (mut answer, _) = parked(&mut desk, &bot);
    desk.second_market();
    tick(&mut desk, now_ms());
    let told = came(&mut answer);
    assert!(status(&told)["resting"].is_object(), "{told}");
}

/// A sandbox has no list of tokens: it knows the bot by its last request, the pause of the desk included.
#[test]
fn an_order_that_waited_in_a_sandbox_goes_out_by_what_the_last_request_said() {
    let mut desk = Paper::new();
    desk.core.bots.watch.sandbox = true;
    let bot = grant(1, BotMode::Paper);
    let (mut answer, _) = parked(&mut desk, &bot);
    let mut paused = bot.clone();
    paused.kept.pause_all = true;
    let asks = json!({ "type": "kerfLimits", "kerfGateway": true });
    desk.ask(&paused, asks).unwrap();
    desk.second_market();
    tick(&mut desk, now_ms());
    let told = came(&mut answer);
    assert!(why(&told, 0).starts_with(BOTS_PAUSED), "{told}");
    assert_eq!(desk.core.paper.orders().count(), 0);
}

/// LIVE: a change of leverage that waited for the exchange to say what is set.
#[tokio::test]
async fn a_change_of_leverage_that_waited_is_held_to_the_limit_of_now() {
    for removed in [false, true] {
        let (mut core, _rx, _ui, coin, asset) = live();
        let bot = grant(1, BotMode::Live);
        listed(&core, &bot);
        let change =
            json!({ "type": "updateLeverage", "asset": asset, "isCross": true, "leverage": 5 });
        let mut answer = send(&mut core, &bot, change);
        assert!(answer.try_recv().is_err(), "it waits for the read");
        let mut now = bot.clone();
        now.max_leverage = 3;
        if removed {
            now.id = 2;
            core.bots.watch.roster.lock().unwrap().clear();
        }
        listed(&core, &now);
        core.leverage.insert(
            coin,
            LeverageSetting {
                value: 2,
                cross: true,
            },
        );
        core.bot_leverage_tick(now_ms());
        let told = answer.await.unwrap().unwrap();
        let words = if removed {
            "was removed"
        } else {
            "above the 3x"
        };
        assert!(why(&told, 0).contains(words), "{told}");
    }
}

fn smart(desk: &Paper, client_id: &str, usd: f64) -> Value {
    json!({ "type": "kerfIntent", "intent": "smart_maker", "client_id": client_id, "coin": desk.coin, "side": "buy", "usd": usd })
}

/// What KERF carries out for a bot sends order after order: each by the limits of now.
#[test]
fn an_intent_at_work_ends_when_its_bot_may_not_open_it_any_more() {
    let changes: [(&str, Change); 4] = [
        ("max_position", |g| g.limits.max_position_usd = 20.0),
        ("max_order", |g| g.max_order_usd = 20.0),
        ("markets", |g| g.coins = vec!["NOTHING".into()]),
        ("removed", |g| g.id = 2),
    ];
    for (what, change) in changes {
        let mut desk = Paper::new();
        let bot = grant(1, BotMode::Paper);
        listed(&desk.core, &bot);
        let action = smart(&desk, "a", 50.0);
        let answer = desk.act(&bot, action);
        assert_eq!(answer["status"], "ok", "{answer}");
        let t = now_ms();
        tick(&mut desk, t + 2_000);
        assert_eq!(desk.core.paper.orders().count(), 1, "{what}: it works");
        let mut now = bot.clone();
        change(&mut now);
        desk.core.bots.watch.roster.lock().unwrap().clear();
        listed(&desk.core, &now);
        for s in 2..5 {
            tick(&mut desk, t + s * 2_000);
        }
        assert_eq!(desk.core.paper.orders().count(), 0, "{what}");
        assert!(!desk.core.bot_works_open(1, &[], false), "{what}");
    }
}

/// The price moved and nobody touched the limits: the work goes on. A smaller limit it is still within: too.
#[test]
fn an_intent_within_its_limits_works_on() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    bot.limits.max_position_usd = 60.0;
    listed(&desk.core, &bot);
    let action = smart(&desk, "a", 49.0);
    let answer = desk.act(&bot, action);
    assert_eq!(answer["status"], "ok", "{answer}");
    let t = now_ms();
    tick(&mut desk, t + 2_000);
    bot.limits.max_position_usd = 50.0;
    listed(&desk.core, &bot);
    tick(&mut desk, t + 4_000);
    assert!(desk.core.bot_works_open(1, &[], false), "still within");
    desk.quote(10.5);
    tick(&mut desk, t + 6_000);
    assert!(desk.core.bot_works_open(1, &[], false), "the price moved");
}

/// PAUSE BOTS of the desk is heard in a sandbox with a request of the bot, and holds its intents as well.
#[test]
fn an_intent_in_a_sandbox_waits_while_the_desk_holds_the_bots() {
    let mut desk = Paper::new();
    desk.core.bots.watch.sandbox = true;
    let bot = grant(1, BotMode::Paper);
    let action = smart(&desk, "a", 50.0);
    let answer = desk.act(&bot, action);
    assert_eq!(answer["status"], "ok", "{answer}");
    let t = now_ms();
    let asks = json!({ "type": "kerfLimits", "kerfGateway": true });
    let mut paused = bot.clone();
    paused.kept.pause_all = true;
    desk.ask(&paused, asks.clone()).unwrap();
    for s in 1..4 {
        tick(&mut desk, t + s * 2_000);
    }
    assert_eq!(desk.core.paper.orders().count(), 0, "held");
    assert!(desk.core.bot_works_open(1, &[], false), "and not ended");
    desk.ask(&bot, asks).unwrap();
    for s in 4..8 {
        tick(&mut desk, t + s * 2_000);
        desk.quote(10.0 + s as f64 * 0.01);
    }
    assert_eq!(desk.core.paper.orders().count(), 1, "it goes on");
}

/// Outside its hours a bot only closes, and so does what KERF carries out for it.
#[test]
fn an_intent_opens_nothing_outside_the_hours_of_its_bot() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    listed(&desk.core, &bot);
    let mut action = smart(&desk, "a", 50.0);
    (action["deadline_s"], action["on_deadline"]) = (json!(30), json!("take"));
    let answer = desk.act(&bot, action);
    assert_eq!(answer["status"], "ok", "{answer}");
    let t = now_ms();
    bot.limits.hours_end = crate::bot_wall::Leave::Stay;
    // a day of the week that is neither now nor within the hour
    for day in 1..=7 {
        let hours = json!([{ "days": [day], "from": "00:00", "to": "23:59" }]);
        bot.limits.hours = serde_json::from_value(hours).unwrap();
        if !bot.limits.open_at(t) && !bot.limits.open_at(t + 3_600_000) {
            break;
        }
    }
    assert!(!bot.limits.open_at(t));
    listed(&desk.core, &bot);
    for s in 1..4 {
        tick(&mut desk, t + s * 2_000);
    }
    assert_eq!(desk.core.paper.orders().count(), 0);
    // its deadline comes: what is left is not taken either
    for s in 16..18 {
        tick(&mut desk, t + s * 2_000);
    }
    assert_eq!(desk.core.bot_v(1, &desk.coin), Decimal::ZERO);
}

#[test]
fn a_closing_desk_starts_no_intent() {
    let mut desk = Paper::new();
    let bot = grant(1, BotMode::Paper);
    desk.core.bots.quitting = true;
    let action = smart(&desk, "a", 50.0);
    let answer = desk.act(&bot, action);
    assert!(why(&answer, 0).contains("KERF is closing"), "{answer}");
    assert_eq!(desk.core.paper.orders().count(), 0);
}

// ---- a bot that was removed ----

/// The door's word of the removal overtakes nothing: a request of the bot admitted before it comes after it. It opens
/// nothing, and what only closes passes.
#[test]
fn a_request_of_a_removed_bot_opens_nothing_and_still_closes() {
    for by_list in [false, true] {
        let mut desk = Paper::new();
        let bot = grant(1, BotMode::Paper);
        let bought = desk.limit(true, "10.1", "2", "Ioc", &cid(1));
        assert_eq!(why(&desk.act(&bot, place(bought)), 0), "");
        if by_list {
            listed(&desk.core, &grant(2, BotMode::Paper));
        } else {
            let answer = desk.act(&bot, json!({ "type": "kerfRemoved" }));
            assert_ne!(answer["status"], "err", "{answer}");
        }
        let asset = desk.asset;
        let opens = place(desk.limit(true, "9.9", "2", "Alo", &cid(2)));
        let entry = desk.limit(true, "9.9", "2", "Gtc", &cid(3));
        let group = json!({ "type": "order", "grouping": "normalTpsl", "orders": [entry, stop(asset, "9", "sl", "2", &cid(4))] });
        let lever =
            json!({ "type": "updateLeverage", "asset": asset, "isCross": true, "leverage": 2 });
        for action in [opens, group, smart(&desk, "a", 50.0), lever] {
            let answer = desk.act(&bot, action.clone());
            assert!(
                why(&answer, 0).contains("was removed"),
                "{action} -> {answer}"
            );
        }
        assert_eq!(desk.core.paper.orders().count(), 0);
        let mut closes = desk.limit(false, "9.9", "2", "Ioc", &cid(5));
        closes["r"] = json!(true);
        let answer = desk.act(&bot, place(closes));
        assert!(status(&answer)["filled"].is_object(), "{answer}");
    }
}

// ---- a cancel of what has not reached the book ----

/// LIVE: the cancel of the entry of a `normalTpsl` group whose answer has not come waits for it, as one of a plain
/// order does, and goes out when the entry rests.
#[test]
fn a_cancel_that_overtakes_the_answer_to_its_group_takes_the_entry_off() {
    let (mut core, _rx, _ui, _coin, asset) = live();
    let bot = grant(1, BotMode::Live);
    let entry = json!({ "a": asset, "b": true, "p": "9.9", "s": "2", "r": false, "c": cid(1), "t": { "limit": { "tif": "Gtc" } } });
    let group = json!({ "type": "order", "grouping": "normalTpsl", "orders": [entry, stop(asset, "9", "sl", "2", &cid(2))] });
    let mut placed = send(&mut core, &bot, group);
    assert!(placed.try_recv().is_err(), "no answer yet");
    let req = *core.bots.waits.keys().next().expect("on its way");
    let mut canceled = send(&mut core, &bot, cancel(asset, &[cid(1)]));
    let early = canceled.try_recv();
    assert!(early.is_err(), "the order is on its way: {early:?}");
    // its stop waits on the exchange: the desk cannot say that it was never placed
    let mut stops = send(&mut core, &bot, cancel(asset, &[cid(2)]));
    let told = came(&mut stops);
    assert!(why(&told, 0).starts_with("not canceled"), "{told}");
    let rests = |oid| ExecResult::Resting { oid };
    core.bot_answer(req, &ExecResult::Batch(vec![rests(77), rests(0)]));
    let after: Vec<u64> = core
        .bots
        .waits
        .iter()
        .filter(|(_, (_, _, what))| matches!(what, Slot::Cancel { target, .. } if target.oid == 77))
        .map(|(req, _)| *req)
        .collect();
    assert_eq!(after.len(), 1, "the cancel goes out");
    core.bot_answer(after[0], &ExecResult::Canceled);
    let told = came(&mut canceled);
    assert_eq!(status(&told), "success", "{told}");
}

/// The cancel of an order that waits for a book: it is not sent, and the rest of its batch is.
#[test]
fn a_cancel_of_an_order_that_waits_for_its_book_takes_it_out() {
    let mut desk = Paper::new();
    let bot = grant(1, BotMode::Paper);
    let asset = desk.core.universe.markets[1].asset_id;
    let order = |n| json!({ "a": asset, "b": true, "p": "9.9", "s": "2", "r": false, "c": cid(n), "t": { "limit": { "tif": "Alo" } } });
    let mut placed = send(&mut desk.core, &bot, batch(vec![order(1), order(2)]));
    pump(&mut desk.core, &mut desk.rx);
    assert!(placed.try_recv().is_err(), "it waits for the book");
    let told = desk.act(&bot, cancel(asset, &[cid(1)]));
    assert_eq!(status(&told), "success", "{told}");
    // another bot's word does not reach it, and nobody else's order is taken for it
    let told = desk.act(&grant(2, BotMode::Paper), cancel(asset, &[cid(2)]));
    assert!(why(&told, 0).contains("never placed"), "{told}");
    desk.second_market();
    tick(&mut desk, now_ms());
    let told = came(&mut placed);
    assert!(why(&told, 0).contains("canceled"), "{told}");
    assert!(
        told["response"]["data"]["statuses"][1]["resting"].is_object(),
        "{told}"
    );
    assert_eq!(desk.core.paper.orders().count(), 1);
}

/// The same for a group: without its entry it is no group, without its stop it is not the group the bot asked for.
#[test]
fn a_cancel_of_a_leg_of_a_group_that_waits_for_its_book_takes_the_group_out() {
    for leg in [1, 2] {
        let mut desk = Paper::new();
        let bot = grant(1, BotMode::Paper);
        let asset = desk.core.universe.markets[1].asset_id;
        let entry = json!({ "a": asset, "b": true, "p": "9.9", "s": "2", "r": false, "c": cid(1), "t": { "limit": { "tif": "Gtc" } } });
        let group = json!({ "type": "order", "grouping": "normalTpsl", "orders": [entry, stop(asset, "9", "sl", "2", &cid(2))] });
        let mut placed = send(&mut desk.core, &bot, group);
        assert!(placed.try_recv().is_err(), "it waits for the book");
        let told = desk.act(&bot, cancel(asset, &[cid(leg)]));
        assert_eq!(status(&told), "success", "{told}");
        desk.second_market();
        tick(&mut desk, now_ms());
        let told = came(&mut placed);
        assert!(why(&told, 0).contains("canceled"), "{told}");
        assert_eq!(desk.core.paper.orders().count(), 0);
        assert!(desk.core.bots.held.is_empty());
        assert!(desk.core.bots.wall.coins(1).is_empty());
    }
}

/// PAPER: a stop that waits in the desk for its entry was answered "never placed", and placed when the entry filled.
#[test]
fn a_cancel_of_a_stop_that_waits_for_its_entry_takes_it_out() {
    let mut desk = Paper::new();
    let bot = grant(1, BotMode::Paper);
    let asset = desk.asset;
    let entry = desk.limit(true, "9.5", "2", "Gtc", &cid(1));
    let group = json!({ "type": "order", "grouping": "normalTpsl", "orders": [entry,
        stop(asset, "12", "tp", "2", &cid(2)), stop(asset, "8", "sl", "2", &cid(3))] });
    let told = desk.act(&bot, group);
    assert!(status(&told)["resting"].is_object(), "{told}");
    let told = desk.act(&bot, cancel(asset, &[cid(3)]));
    assert_eq!(status(&told), "success", "{told}");
    let again = desk.act(&bot, cancel(asset, &[cid(3)]));
    assert!(why(&again, 0).contains("already canceled"), "{again}");
    desk.quote(9.4);
    let t = now_ms();
    tick(&mut desk, t + 1_000);
    tick(&mut desk, t + 3_000);
    let rests: Vec<Value> = desk
        .core
        .orders_view()
        .iter()
        .map(|o| desk.core.bot_order_json(o)["cloid"].clone())
        .collect();
    assert_eq!(rests, [json!(cid(2))], "the target alone");
}

// ---- no answer in 30 s ----

/// Every leg of a group is told, LIVE and PAPER: with one of them the bot waited for its answer for ever.
#[test]
fn a_group_with_no_answer_in_30_s_is_answered_whole() {
    let (mut core, _rx, _ui, _coin, asset) = live();
    let bot = grant(1, BotMode::Live);
    let entry = json!({ "a": asset, "b": true, "p": "9.9", "s": "2", "r": false, "c": cid(1), "t": { "limit": { "tif": "Gtc" } } });
    let group = json!({ "type": "order", "grouping": "normalTpsl", "orders": [entry,
        stop(asset, "12", "tp", "2", &cid(2)), stop(asset, "9", "sl", "2", &cid(3))] });
    let mut placed = send(&mut core, &bot, group.clone());
    core.bot_expire(now_ms() + 31_000);
    let told = came(&mut placed);
    for leg in 0..3 {
        assert!(why(&told, leg).starts_with("unknown"), "LIVE {leg}: {told}");
    }
    assert!(core.bots.groups.is_empty());

    // PAPER: the entry rests all the same, and its stop and target go with it when it ends with nothing filled
    let mut desk = Paper::new();
    let bot = grant(1, BotMode::Paper);
    let mut placed = send(&mut desk.core, &bot, group);
    let t = now_ms();
    desk.core.bot_expire(t + 31_000);
    let told = came(&mut placed);
    for leg in 0..3 {
        assert!(
            why(&told, leg).starts_with("unknown"),
            "PAPER {leg}: {told}"
        );
    }
    pump(&mut desk.core, &mut desk.rx);
    assert!(desk.core.bots.groups.is_empty());
    assert_eq!(desk.core.bots.held.len(), 1, "the entry rests");
    let told = desk.act(&bot, cancel(asset, &[cid(1)]));
    assert_eq!(status(&told), "success", "{told}");
    tick(&mut desk, t + 40_000);
    tick(&mut desk, t + 42_000);
    assert!(desk.core.bots.held.is_empty(), "nothing waits for ever");
}

/// What a group leaves in the limits once it is answered: its entry while it rests, and nothing that waits for an
/// answer.
#[test]
fn an_answered_group_leaves_no_request_in_the_limits() {
    let (mut core, _rx, _ui, coin, asset) = live();
    let bot = grant(1, BotMode::Live);
    let entry = json!({ "a": asset, "b": true, "p": "9.9", "s": "2", "r": false, "c": cid(1), "t": { "limit": { "tif": "Gtc" } } });
    let group = json!({ "type": "order", "grouping": "normalTpsl", "orders": [entry,
        stop(asset, "12", "tp", "2", &cid(2)), stop(asset, "9", "sl", "2", &cid(3))] });
    let before = core.next_manual_req();
    let _placed = send(&mut core, &bot, group.clone());
    let req = *core.bots.waits.keys().next().expect("on its way");
    assert!(core.bots.wall.by_request(req).is_some(), "the entry");
    let rests = |oid| ExecResult::Resting { oid };
    core.bot_answer(req, &ExecResult::Batch(vec![rests(77), rests(0), rests(0)]));
    let after = core.next_manual_req();
    for req in before..=after {
        assert_eq!(core.bots.wall.by_request(req), None, "LIVE {req}");
    }
    // the exchange says the entry ended: nothing is left of the group
    let t = now_ms();
    core.bots.wall.look(|_| false, [], t);
    core.bots.wall.look(|_| false, [], t + 60_000);
    assert!(!core.bots.wall.coins(1).contains(coin.as_str()));

    let mut desk = Paper::new();
    let bot = grant(1, BotMode::Paper);
    let before = desk.core.next_manual_req();
    let mut group = group;
    group["orders"][0]["p"] = json!("10.5");
    let told = desk.act(&bot, group);
    assert!(status(&told)["filled"].is_object(), "{told}");
    let t = now_ms();
    tick(&mut desk, t + 1_000);
    assert_eq!(desk.core.paper.triggers().count(), 2, "armed");
    let after = desk.core.next_manual_req();
    for req in before..=after {
        assert_eq!(desk.core.bots.wall.by_request(req), None, "PAPER {req}");
    }
    let coin = desk.coin.clone();
    let none = (Decimal::ZERO, Decimal::ZERO);
    assert_eq!(desk.core.bots.wall.working(1, &coin), none);
}

/// The clock of the machine jumped while an order was on its way: its answer has not been read, and the order counts.
#[test]
fn an_order_on_its_way_counts_after_a_jump_of_the_clock() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    bot.limits.max_position_usd = 50.0;
    let order = desk.limit(true, "10.5", "5", "Ioc", &cid(1));
    let mut first = send(&mut desk.core, &bot, place(order));
    let t = now_ms();
    desk.core.bot_expire(t + 31_000);
    let told = came(&mut first);
    assert!(why(&told, 0).starts_with("unknown"), "{told}");
    desk.core.bots.wall.look(|_| false, [], t + 31_001);
    desk.core.bots.wall.look(|_| false, [], t + 37_000);
    let order = desk.limit(true, "10.5", "5", "Ioc", &cid(2));
    let told = desk.act(&bot, place(order));
    assert!(why(&told, 0).starts_with("limit max_position"), "{told}");
    // and its answer sets it free as any other: what it filled is the position
    assert_eq!(desk.core.bot_v(1, &desk.coin), Decimal::from(5));
    let coin = desk.coin.clone();
    let left = desk.core.bots.wall.working(1, &coin);
    assert_eq!(left, (Decimal::ZERO, Decimal::ZERO));
}

// ---- what a bot is told of its account and its orders ----

/// One market without a price took the result of all the others out of the account's value.
#[test]
fn a_market_without_a_price_takes_no_other_result_out_of_the_value() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    bot.limits.capital_usd = 1_000.0;
    let (other, asset) = desk.second_market();
    let bought = desk.limit(true, "10.5", "5", "Ioc", &cid(1));
    assert_eq!(why(&desk.act(&bot, place(bought)), 0), "");
    let mut bought = desk.limit(true, "10.5", "1", "Ioc", &cid(2));
    bought["a"] = json!(asset);
    assert_eq!(why(&desk.act(&bot, place(bought)), 0), "");
    desk.quote(20.0);
    let value = |desk: &mut Paper| -> f64 {
        let asks = json!({ "type": "clearinghouseState", "user": WRITTEN });
        let told = desk.ask(&bot, asks).unwrap();
        let value = told["marginSummary"]["accountValue"].as_str().unwrap();
        value.parse().unwrap()
    };
    let with = value(&mut desk);
    assert!((1_045.0..1_050.5).contains(&with), "{with}");
    desk.core.books.remove(&other);
    desk.core.mids.remove(&other);
    let market = desk.core.universe.markets.iter_mut();
    market
        .filter(|m| m.coin == other)
        .for_each(|m| m.ctx = None);
    assert_eq!(desk.core.bot_mark(&other), 0.0, "no price");
    let without = value(&mut desk);
    assert!((without - with).abs() < 0.5, "{with} -> {without}");
}

/// `orderStatus` of an order the desk knows by its fills only: the whole of it, and the bot's own cloid.
#[test]
fn an_order_known_by_its_fills_is_told_whole_with_its_cloid() {
    let mut desk = Paper::new();
    let bot = grant(1, BotMode::Paper);
    let bought = desk.limit(true, "10.5", "5", "Ioc", &cid(1));
    assert_eq!(why(&desk.act(&bot, place(bought)), 0), "");
    let one = desk.core.fill_journal.back().cloned().expect("a fill");
    desk.core.fill_journal.clear();
    // an order whose end the desk has not heard, filled in three parts
    for (n, sz) in [1.0, 1.5, 2.5].into_iter().enumerate() {
        let mut part = one.clone();
        (part.oid, part.sz, part.tid) = (777, sz, 9_000 + n as u64);
        desk.core.fill_journal.push_back(part);
    }
    let asks = json!({ "type": "orderStatus", "user": WRITTEN, "oid": 777 });
    let told = desk.ask(&bot, asks).unwrap();
    assert_eq!(told["order"]["status"], "filled", "{told}");
    assert_eq!(told["order"]["order"]["origSz"], "5", "{told}");
    assert_eq!(told["order"]["order"]["cloid"], cid(1), "{told}");
}

// ---- a machine that looks for a way past the limit ----

/// To close and to turn round in one batch: the order that opens was given the room of the position the first one was
/// closing, and the bot came to twice its limit.
#[test]
fn an_order_has_no_room_of_a_position_that_is_being_closed() {
    for short in [true, false] {
        let mut desk = Paper::new();
        let mut bot = grant(1, BotMode::Paper);
        bot.limits.max_position_usd = 50.0;
        let (px, back) = if short {
            ("9.9", "10.1")
        } else {
            ("10.1", "9.9")
        };
        let first = desk.limit(!short, px, "5", "Ioc", &cid(1));
        assert_eq!(why(&desk.act(&bot, place(first)), 0), "");
        let turn = |desk: &Paper, n: u64, sz: &str| {
            let mut closes = desk.limit(short, back, "5", "Ioc", &cid(n));
            closes["r"] = json!(true);
            batch(vec![
                closes,
                desk.limit(short, back, sz, "Ioc", &cid(n + 1)),
            ])
        };
        let action = turn(&desk, 2, "10");
        let told = desk.act(&bot, action);
        assert_eq!(why(&told, 0), "", "{told}");
        assert!(why(&told, 1).starts_with("limit max_position"), "{told}");
        assert_eq!(desk.core.bot_v(1, &desk.coin), Decimal::ZERO);
        // as much as the limit is lets it turn round, both ways of saying it
        let sign = Decimal::from(if short { 1 } else { -1 });
        let again = desk.limit(!short, px, "5", "Ioc", &cid(4));
        assert_eq!(why(&desk.act(&bot, place(again)), 0), "");
        let action = turn(&desk, 5, "5");
        let told = desk.act(&bot, action);
        assert_eq!(why(&told, 0) + &why(&told, 1), "", "{told}");
        assert_eq!(desk.core.bot_v(1, &desk.coin), Decimal::from(5) * sign);
        let whole = desk.limit(!short, px, "10", "Ioc", &cid(7));
        assert_eq!(why(&desk.act(&bot, place(whole)), 0), "");
        assert_eq!(desk.core.bot_v(1, &desk.coin), Decimal::from(-5) * sign);
    }
}

/// An order that opens, changed into one that only closes, is in no limit from then on: so in PAPER too it opens
/// nothing.
#[test]
fn an_order_changed_into_one_that_only_closes_opens_nothing() {
    let mut desk = Paper::new();
    let bot = grant(1, BotMode::Paper);
    let (sold, rests) = (
        desk.limit(false, "9.9", "5", "Ioc", &cid(1)),
        desk.limit(true, "9.9", "5", "Alo", &cid(2)),
    );
    assert_eq!(why(&desk.act(&bot, place(sold)), 0), "");
    assert_eq!(why(&desk.act(&bot, place(rests)), 0), "");
    let mut only_closes = desk.limit(true, "9.9", "5", "Alo", &cid(3));
    only_closes["r"] = json!(true);
    let change =
        json!({ "type": "batchModify", "modifies": [{ "oid": cid(2), "order": only_closes }] });
    let told = desk.act(&bot, change);
    assert_eq!(why(&told, 0), "", "{told}");
    let orders = desk.core.bot_exit_orders(1, &[]);
    assert_eq!(orders.len(), 1);
    assert!(
        orders[0].reduce_only,
        "the exchange shows it as it was changed"
    );
    let mut closes = desk.limit(true, "10.1", "5", "Ioc", &cid(4));
    closes["r"] = json!(true);
    assert_eq!(why(&desk.act(&bot, place(closes)), 0), "");
    desk.quote(9.5);
    let coin = desk.coin.clone();
    assert_eq!(desk.core.bot_v(1, &coin), Decimal::ZERO);
}

/// The desk takes off what a closed position left over the limit, and what it took off has ended.
fn after_a_close(desk: &mut Paper, now: u64) {
    for _ in 0..8 {
        desk.core.bot_excess_look(now);
        pump(&mut desk.core, &mut desk.rx);
        if !desk.core.bots.excess.waits() {
            return;
        }
        tick(desk, now);
    }
}

fn taken_off(desk: &mut Paper, bot: &BotGrant) -> Vec<Value> {
    let state = desk
        .ask(bot, json!({ "type": "kerfState", "kerfGateway": true }))
        .unwrap();
    let mut events = state["events"].as_array().cloned().unwrap_or_default();
    events.retain(|e| e["event"] == "taken_off");
    events
}

/// A bot that is short 5 with a limit of 5 may rest a buy of 10, which turns it round to 5. An order that only closes
/// takes the short away: the desk takes the buy off, and tells the bot why.
#[test]
fn the_room_of_a_position_is_gone_when_it_is_closed() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    bot.limits.max_position_usd = 50.0;
    listed(&desk.core, &bot);
    let (sold, turns) = (
        desk.limit(false, "9.9", "5", "Ioc", &cid(1)),
        desk.limit(true, "9.9", "10", "Alo", &cid(2)),
    );
    assert_eq!(why(&desk.act(&bot, place(sold)), 0), "");
    assert_eq!(why(&desk.act(&bot, place(turns)), 0), "");
    let coin = desk.coin.clone();
    after_a_close(&mut desk, now_ms());
    assert_eq!(desk.core.bots.wall.working(1, &coin).0, Decimal::from(10));
    let mut closes = desk.limit(true, "10.1", "5", "Ioc", &cid(3));
    closes["r"] = json!(true);
    assert_eq!(why(&desk.act(&bot, place(closes)), 0), "");
    assert_eq!(desk.core.bot_v(1, &desk.coin), Decimal::ZERO);
    after_a_close(&mut desk, now_ms());
    assert_eq!(desk.core.bots.wall.working(1, &coin).0, Decimal::ZERO);
    assert!(desk.core.bot_exit_orders(1, &[]).is_empty());
    let told = taken_off(&mut desk, &bot);
    assert_eq!(told.len(), 1, "{told:?}");
    assert!(told[0]["why"].as_str().unwrap().contains("was closed"));
    assert_eq!(told[0]["orders"].as_array().unwrap().len(), 1);
    // and the bot has its whole limit again
    let more = desk.limit(true, "9.9", "5", "Alo", &cid(4));
    assert_eq!(why(&desk.act(&bot, place(more)), 0), "");
}

/// A stop closes a part of the position: only what is over goes, the order farthest from the price first, and what the
/// bot may still do stays.
#[test]
fn a_part_of_a_position_closed_takes_off_only_what_is_over() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    bot.limits.max_position_usd = 100.0;
    listed(&desk.core, &bot);
    let coin = desk.coin.clone();
    let sold = desk.limit(false, "9.9", "10", "Ioc", &cid(1));
    assert_eq!(why(&desk.act(&bot, place(sold)), 0), "");
    // the bids nearest the price first, 20 in all: the short turned round to 10
    for (n, px, sz) in [
        (2, "9.95", "8"),
        (3, "9.9", "6"),
        (4, "9.8", "4"),
        (5, "9.7", "2"),
    ] {
        let bid = desk.limit(true, px, sz, "Alo", &cid(n));
        assert_eq!(why(&desk.act(&bot, place(bid)), 0), "", "{px}");
    }
    let close = |desk: &mut Paper, sz: &str, n: u64| {
        let mut closes = desk.limit(true, "10.1", sz, "Ioc", &cid(n));
        closes["r"] = json!(true);
        assert_eq!(why(&desk.act(&bot, place(closes)), 0), "");
        after_a_close(desk, now_ms());
        desk.core.bots.wall.working(1, &coin).0
    };
    assert_eq!(close(&mut desk, "2", 11), Decimal::from(18), "the last one");
    assert_eq!(close(&mut desk, "2", 12), Decimal::from(14), "4 at 9.8");
    // short 6 and bids of 14: 8, within the limit, so the next one closed takes nothing off
    assert_eq!(
        close(&mut desk, "2", 13),
        Decimal::from(14),
        "just at the limit"
    );
    assert_eq!(close(&mut desk, "4", 14), Decimal::from(8), "6 at 9.9");
    assert_eq!(taken_off(&mut desk, &bot).len(), 3);
}

/// The limit of all markets together holds as well.
#[test]
fn a_position_closed_leaves_nothing_over_the_limit_of_all_markets() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    bot.limits.max_total_usd = 50.0;
    listed(&desk.core, &bot);
    let coin = desk.coin.clone();
    let sold = desk.limit(false, "9.9", "5", "Ioc", &cid(1));
    assert_eq!(why(&desk.act(&bot, place(sold)), 0), "");
    let turns = desk.limit(true, "9.9", "10", "Alo", &cid(2));
    assert_eq!(why(&desk.act(&bot, place(turns)), 0), "");
    let mut closes = desk.limit(true, "10.1", "5", "Ioc", &cid(3));
    closes["r"] = json!(true);
    assert_eq!(why(&desk.act(&bot, place(closes)), 0), "");
    after_a_close(&mut desk, now_ms());
    assert_eq!(desk.core.bots.wall.working(1, &coin).0, Decimal::ZERO);
}

/// An order that turns the position round and fills itself closes the position too: the rest of it stays. And a limit
/// a person made smaller takes nothing off, with a close after it neither.
#[test]
fn the_turn_itself_and_a_smaller_limit_take_nothing_off() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    bot.limits.max_position_usd = 50.0;
    listed(&desk.core, &bot);
    let coin = desk.coin.clone();
    let sold = desk.limit(false, "9.9", "5", "Ioc", &cid(1));
    assert_eq!(why(&desk.act(&bot, place(sold)), 0), "");
    let turns = desk.limit(true, "9.9", "10", "Alo", &cid(2));
    assert_eq!(why(&desk.act(&bot, place(turns)), 0), "");
    // 7 of the 10 trade
    let trade = hl_core::ws::Trade {
        coin: coin.clone(),
        side: "A".into(),
        px: Decimal::new(989, 2),
        sz: Decimal::from(7),
        time: now_ms(),
        tid: 1,
        users: None,
    };
    desk.core.on_ws(WsEvent::Trades(vec![trade]));
    pump(&mut desk.core, &mut desk.rx);
    after_a_close(&mut desk, now_ms());
    let v = desk.core.bot_v(1, &coin);
    assert!(v > Decimal::from(-5), "it traded: {v}");
    let left = desk.core.bots.wall.working(1, &coin).0;
    assert_eq!(v + left, Decimal::from(5), "the rest of it stays");
    // a sell of the whole room, then a smaller limit: a sell at a time closes, nothing goes
    bot.limits.max_position_usd = 20.0;
    listed(&desk.core, &bot);
    tick(&mut desk, now_ms() + 1_000);
    after_a_close(&mut desk, now_ms());
    assert_eq!(desk.core.bots.wall.working(1, &coin).0, left);
    assert!(taken_off(&mut desk, &bot).is_empty());
}

/// An intent that turns the position round is ended when the position is closed, and says why.
#[test]
fn an_intent_that_turned_a_position_round_ends_when_the_position_is_closed() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    bot.limits.max_position_usd = 50.0;
    listed(&desk.core, &bot);
    let coin = desk.coin.clone();
    let sold = desk.limit(false, "9.9", "5", "Ioc", &cid(1));
    assert_eq!(why(&desk.act(&bot, place(sold)), 0), "");
    let action = smart(&desk, "turn", 100.0);
    let answer = desk.act(&bot, action);
    assert_eq!(answer["status"], "ok", "{answer}");
    let t = now_ms();
    tick(&mut desk, t + 2_000);
    after_a_close(&mut desk, t + 2_000);
    assert!(desk.core.bot_works_open(1, &[], false), "it works");
    let mut closes = desk.limit(true, "10.1", "5", "Ioc", &cid(3));
    closes["r"] = json!(true);
    assert_eq!(why(&desk.act(&bot, place(closes)), 0), "");
    // (at the next tick, however soon after the last look at the works it comes)
    after_a_close(&mut desk, t + 2_000);
    let (v, (buys, _)) = (
        desk.core.bot_v(1, &coin),
        desk.core.bots.wall.working(1, &coin),
    );
    assert!(v + buys <= Decimal::from(5), "holds {v}, buys {buys}");
    assert!(!desk.core.bot_works_open(1, &[], false), "ended");
}

/// A stop that is not reduce-only counts on its side like an order that opens. It protects what the bot still holds, so
/// it goes when nothing else can: an intent on that side ends first, and a stop that is over by itself is taken off.
#[test]
fn a_stop_of_the_position_goes_when_nothing_else_can() {
    for (limit, sl, intent, stays) in [(100.0, "5", true, true), (50.0, "10", false, false)] {
        let mut desk = Paper::new();
        let mut bot = grant(1, BotMode::Paper);
        bot.limits.max_position_usd = limit;
        listed(&desk.core, &bot);
        let sold = desk.limit(false, "9.9", "5", "Ioc", &cid(1));
        assert_eq!(why(&desk.act(&bot, place(sold)), 0), "");
        let stop = json!({ "a": desk.asset, "b": true, "p": "12", "s": sl, "r": false, "c": cid(2),
            "t": { "trigger": { "isMarket": true, "triggerPx": "11", "tpsl": "sl" } } });
        assert_eq!(why(&desk.act(&bot, place(stop)), 0), "");
        let t = now_ms();
        if intent {
            let action = smart(&desk, "turn", 100.0);
            let answer = desk.act(&bot, action);
            assert_eq!(answer["status"], "ok", "{answer}");
            tick(&mut desk, t + 2_000);
            after_a_close(&mut desk, t + 2_000);
            assert!(desk.core.bot_works_open(1, &[], false), "it works");
        }
        let mut closes = desk.limit(true, "10.1", "2", "Ioc", &cid(3));
        closes["r"] = json!(true);
        assert_eq!(why(&desk.act(&bot, place(closes)), 0), "");
        for later in [2_000, 2_200, 2_400, 3_500] {
            after_a_close(&mut desk, t + later);
        }
        let left = desk.core.bot_exit_orders(1, &[]);
        let there = left.iter().any(|o| o.trigger_px.is_some());
        assert_eq!(there, stays, "a limit of ${limit}: {left:?}");
        assert!(!desk.core.bot_works_open(1, &[], false), "the intent ended");
        let v = desk.core.bot_v(1, &desk.coin);
        assert_eq!(v, Decimal::from(-3));
        let buys = desk.core.bots.wall.working(1, &desk.coin).0;
        let most = Decimal::from(limit as i64 / 10);
        assert!(v + buys <= most, "holds {v}, buys {buys}");
    }
}

/// Random actions of two bots and a person on one market, with answers read late, limits changed, bots stopped and
/// numbers no exchange takes. Whatever happens, what a bot holds with all its orders that open filled is never worth
/// more than its limit; a limit made smaller binds from what the bot was at when it was made smaller. What turns a
/// position round is counted from the position it was sent with, and is taken off when something else closed that.
/// (One print that fills both the order that closes and the one that turns round is the exception: the exchange does both
/// before anybody hears of the first.)
#[test]
fn nothing_a_bot_does_takes_it_past_its_limit() {
    for seed in seeds(60) {
        let mut dice = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15);
        let mut roll = move |n: u64| {
            dice ^= dice << 13;
            dice ^= dice >> 7;
            dice ^= dice << 17;
            dice % n
        };
        let mut desk = Paper::new();
        // (the feed of the process is short: so many events would push out what another test waits for)
        desk.core.bots.feed = broadcast::channel(16).0;
        let coin = desk.coin.clone();
        let asset = desk.asset;
        let mut bots = [grant(1, BotMode::Paper), grant(2, BotMode::Paper)];
        let mut most = [Decimal::from(5); 2];
        for bot in &mut bots {
            bot.limits.max_position_usd = 50.0;
            listed(&desk.core, bot);
        }
        // what each holds, and its orders that open on both sides, by what the exchange shows
        let shown = |desk: &Paper, bot: u32| -> (Decimal, Decimal, Decimal) {
            let v = desk.core.bot_v(bot, &coin);
            let (mut buys, mut sells) = (Decimal::ZERO, Decimal::ZERO);
            for o in desk.core.bot_exit_orders(bot, &[]) {
                let sz: Decimal = o.sz.parse().unwrap();
                match (o.reduce_only, o.is_buy) {
                    (true, _) => {}
                    (false, true) => buys += sz,
                    (false, false) => sells += sz,
                }
            }
            (v, buys, sells)
        };
        // the same with all of them filled
        let worst = |desk: &Paper, bot: u32| {
            let (v, buys, sells) = shown(desk, bot);
            (v + buys).max(sells - v)
        };
        let t = now_ms();
        let mut cloids = 0u64;
        let mut trace = Vec::new();
        for step in 0..120u64 {
            let who = roll(2) as usize;
            let mut order = |desk: &Paper, roll: &mut dyn FnMut(u64) -> u64| {
                cloids += 1;
                let buy = roll(2) == 0;
                let px = ["9.9", "9.98", "10", "10.02", "10.1"][roll(5) as usize];
                let sz = ["1", "2", "3", "5", "6", "-3", "-5", "0", "0.5"][roll(9) as usize];
                let tif = ["Alo", "Gtc", "Ioc"][roll(3) as usize];
                let mut one = desk.limit(buy, px, sz, tif, &cid(cloids));
                one["r"] = json!(roll(6) == 0);
                one
            };
            let known = |roll: &mut dyn FnMut(u64) -> u64| cid(1 + roll(step + 1));
            let action = match roll(12) {
                0..=2 => batch(vec![order(&desk, &mut roll)]),
                3..=4 => {
                    let n = 2 + roll(4);
                    batch((0..n).map(|_| order(&desk, &mut roll)).collect())
                }
                5..=6 => {
                    let changes: Vec<Value> = (0..1 + roll(3))
                        .map(|_| json!({ "oid": known(&mut roll), "order": order(&desk, &mut roll) }))
                        .collect();
                    json!({ "type": "batchModify", "modifies": changes })
                }
                7 => cancel(asset, &[known(&mut roll)]),
                8 => {
                    let entry = order(&desk, &mut roll);
                    let sz = entry["s"].as_str().unwrap().to_string();
                    json!({ "type": "order", "grouping": "normalTpsl", "orders": [entry, stop(asset, "9", "sl", &sz, &cid(100_000 + step))] })
                }
                9 => {
                    json!({ "type": "kerfIntent", "intent": "smart_maker", "client_id": format!("w{step}"),
                    "coin": coin, "side": if roll(2) == 0 { "buy" } else { "sell" }, "size": 1 + roll(5) })
                }
                10 => json!({ "type": "kerfExit", "flatten": roll(2) == 0 }),
                _ => {
                    // the person makes the limit smaller or larger
                    let max = [20u64, 50, 80][roll(3) as usize];
                    bots[who].limits.max_position_usd = max as f64;
                    listed(&desk.core, &bots[who]);
                    most[who] = Decimal::from(max / 10).max(worst(&desk, bots[who].id));
                    json!({ "type": "noop" })
                }
            };
            trace.push(format!("{who} {action}"));
            let _answer = send(&mut desk.core, &bots[who], action);
            let read = roll(3) > 0;
            if read {
                pump(&mut desk.core, &mut desk.rx);
            }
            if roll(3) == 0 {
                desk.core.bot_tick(t + step * 700);
            }
            pump(&mut desk.core, &mut desk.rx);
            for print in [false, true] {
                if print {
                    if !read || roll(4) > 0 {
                        break;
                    }
                    // a print through one side or the other fills what rests there
                    let trade = hl_core::ws::Trade {
                        coin: coin.clone(),
                        side: if roll(2) == 0 { "A" } else { "B" }.into(),
                        px: Decimal::new([989, 1011][roll(2) as usize], 2),
                        sz: Decimal::from(1 + roll(6)),
                        time: now_ms(),
                        tid: seed * 100_000 + step,
                        users: None,
                    };
                    trace.push(format!("print {} at {}", trade.sz, trade.px));
                    // One print can fill an order that closes and, with it, what turns the position round: there is
                    // no moment between the two in which the desk could take the second one off.
                    for at in 0..2 {
                        let v = desk.core.bot_v(bots[at].id, &coin);
                        let orders = desk.core.bot_exit_orders(bots[at].id, &[]);
                        let closers = orders
                            .iter()
                            .filter(|o| o.reduce_only && o.is_buy == v.is_sign_negative());
                        let closes: Decimal =
                            closers.map(|o| o.sz.parse::<Decimal>().unwrap()).sum();
                        if closes > Decimal::ZERO {
                            most[at] += closes.min(v.abs());
                            trace.push(format!("   bot {}: up to {closes} close", at + 1));
                        }
                    }
                    desk.core.on_ws(WsEvent::Trades(vec![trade]));
                    pump(&mut desk.core, &mut desk.rx);
                }
                after_a_close(&mut desk, t + step * 700);
                for at in 0..2 {
                    let is = worst(&desk, bots[at].id);
                    let (v, buys, sells) = shown(&desk, bots[at].id);
                    let counted = desk.core.bots.wall.working(bots[at].id, &coin);
                    trace.push(format!(
                        "   bot {}: holds {v}, buys {buys}, sells {sells}, counted {counted:?}",
                        at + 1
                    ));
                    assert!(
                        is <= most[at],
                        "seed {seed}, step {step}: bot {} at {is}, the limit is {}\n{}",
                        at + 1,
                        most[at],
                        trace[trace.len().saturating_sub(36)..].join("\n")
                    );
                    // a limit made smaller binds what the bot adds from there on
                    let limit = Decimal::from((bots[at].limits.max_position_usd / 10.0) as i64);
                    most[at] = limit.max(is.min(most[at]));
                }
            }
        }
    }
}

/// Changes that wait for a book, one of them canceled by the cloid it was to have: that order is as it was, the other
/// is changed, and the limits count what rests.
#[test]
fn a_cancel_of_a_change_that_waits_for_its_book_leaves_the_order_as_it_was() {
    let mut desk = Paper::new();
    let mut bot = grant(1, BotMode::Paper);
    // (a change counts beside the order it changes)
    bot.limits.max_position_usd = 100.0;
    listed(&desk.core, &bot);
    let (coin, asset) = desk.second_market();
    let order = |n: u64, sz: &str| json!({ "a": asset, "b": true, "p": "9.9", "s": sz, "r": false, "c": cid(n), "t": { "limit": { "tif": "Alo" } } });
    let told = desk.act(&bot, batch(vec![order(1, "2"), order(2, "2")]));
    assert_eq!(why(&told, 0) + &why(&told, 1), "", "{told}");
    desk.core.books.remove(&coin);
    let to = |old: u64, new: u64| json!({ "oid": cid(old), "order": order(new, "3") });
    let change = json!({ "type": "batchModify", "modifies": [to(1, 11), to(2, 12)] });
    let mut changed = send(&mut desk.core, &bot, change);
    pump(&mut desk.core, &mut desk.rx);
    assert!(changed.try_recv().is_err(), "it waits for the book");
    let told = desk.act(&bot, cancel(asset, &[cid(11)]));
    assert!(why(&told, 0).contains("is as it was"), "{told}");
    desk.second_market();
    tick(&mut desk, now_ms());
    let told = came(&mut changed);
    assert!(why(&told, 0).contains("canceled"), "{told}");
    assert_eq!(why(&told, 1), "", "{told}");
    let mut sizes: Vec<Decimal> = desk.core.paper.orders().map(|o| o.sz).collect();
    sizes.sort();
    assert_eq!(sizes, [Decimal::from(2), Decimal::from(3)]);
    assert_eq!(desk.core.bots.wall.working(1, &coin).0, Decimal::from(5));
    // the first one is still in reach by its own cloid
    let told = desk.act(&bot, cancel(asset, &[cid(1)]));
    assert_eq!(status(&told), "success", "{told}");
}
