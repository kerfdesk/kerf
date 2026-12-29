// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a bot asks KERF to carry out: the intent is the bot's from its first order to its last fill, its limits count
//! the whole of it, and KERF's fee is on what rested and filled.

use super::core_bot_asks_tests::{grant, place, status, Paper};
use super::*;
use crate::bots::{BotGrant, BotMode};
use hl_core::ws::Trade;
use rust_decimal::prelude::ToPrimitive;

fn smart(client_id: &str, usd: f64) -> Value {
    json!({ "type": "kerfIntent", "intent": "smart_maker", "client_id": client_id, "coin": "", "side": "buy", "usd": usd })
}

fn on(desk: &Paper, mut action: Value) -> Value {
    action["coin"] = json!(desk.coin);
    action
}

fn data(answer: &Value) -> &Value {
    &answer["response"]["data"]
}

fn engine(answer: &Value) -> u32 {
    data(answer)["id"]
        .as_str()
        .and_then(|id| id.strip_prefix("work-"))
        .and_then(|n| n.parse().ok())
        .unwrap_or_else(|| panic!("a work: {answer}"))
}

/// A seller takes every bid down to `px`.
fn sell_through(desk: &mut Paper, px: f64, tid: u64) {
    let trade = Trade {
        coin: desk.coin.clone(),
        side: "A".into(),
        px: px::from_f64(px).round_dp(2),
        sz: Decimal::from(100_000),
        time: now_ms(),
        tid,
        users: None,
    };
    desk.core.on_ws(WsEvent::Trades(vec![trade]));
    pump(&mut desk.core, &mut desk.rx);
}

fn tick(desk: &mut Paper, at: u64) {
    desk.core.bot_tick(at);
    pump(&mut desk.core, &mut desk.rx);
}

#[test]
fn a_smart_maker_of_a_bot_rests_follows_the_price_and_pays_on_what_rested() {
    let mut desk = Paper::new();
    let bot = grant(701, BotMode::Paper);
    let mut feed = crate::bots::feed().subscribe();
    let answer = desk.act(&bot, on(&desk, smart("sm-1", 50.0)));
    assert_eq!(answer["status"], "ok", "{answer}");
    let id = engine(&answer);
    let order = desk.core.paper.orders().next().cloned().expect("it rests");
    assert_eq!(parse_cloid(&order.cloid).map(|c| c.0), Some(id));
    assert!(
        order.is_buy && order.px >= Decimal::new(999, 2),
        "{order:?}"
    );
    assert_eq!(
        desk.core.bot_exit_orders(701, &[]).len(),
        1,
        "the bot's own"
    );

    // the same request again is the same work; another body under the id is refused
    let again = desk.act(&bot, on(&desk, smart("sm-1", 50.0)));
    assert_eq!(data(&again)["deduplicated"], true, "{again}");
    assert_eq!(desk.core.paper.orders().count(), 1);
    let other = desk.act(&bot, on(&desk, smart("sm-1", 60.0)));
    assert!(
        other["response"]
            .as_str()
            .unwrap()
            .contains("different intent"),
        "{other}"
    );
    let mut odd = on(&desk, smart("sm-2", 50.0));
    odd["max_px"] = json!(11);
    let odd = desk.act(&bot, odd);
    assert!(
        odd["response"]
            .as_str()
            .unwrap()
            .contains("no parameter `max_px`"),
        "{odd}"
    );

    // the price goes up: the order follows it
    desk.quote(10.2);
    let moved = desk.core.paper.orders().next().cloned().expect("it rests");
    assert!(moved.px > order.px, "{moved:?}");

    // it fills: the bot's position, a receipt with KERF's fee of 0.5 bps of what rested
    sell_through(&mut desk, moved.px.to_f64().unwrap() - 0.05, 77);
    tick(&mut desk, now_ms());
    assert!(desk.core.bot_v(701, &desk.coin) > Decimal::ZERO);
    let mut receipts = Vec::new();
    while let Ok((who, _, text)) = feed.try_recv() {
        if who != 701 {
            continue;
        }
        let v: Value = serde_json::from_str(&text).unwrap();
        if v["data"]["event"] == "fill_receipt" {
            receipts.push(v["data"].clone());
        }
    }
    let receipt = receipts.first().expect("a receipt");
    assert_eq!(receipt["liquidity"], "maker", "{receipt}");
    let usd = receipt["px"].as_f64().unwrap() * receipt["sz"].as_f64().unwrap();
    let kerf = receipt["fee_kerf_usd"].as_f64().unwrap();
    assert!((kerf - usd * 0.5e-4).abs() < 1e-6, "{receipt}");
    let told = desk
        .ask(&bot, json!({ "type": "kerfIntent", "client_id": "sm-1" }))
        .unwrap();
    assert_eq!(told["state"], "done", "{told}");
    assert_eq!(told["fills"], 1, "{told}");
    assert!(
        (told["fee_kerf_usd"].as_f64().unwrap() - kerf).abs() < 1e-6,
        "{told}"
    );
}

#[test]
fn the_limits_count_the_whole_intent_and_an_exit_ends_it() {
    let mut desk = Paper::new();
    let mut bot = grant(702, BotMode::Paper);
    bot.limits.max_position_usd = 100.0;
    let too_much = desk.act(&bot, on(&desk, smart("sm-1", 120.0)));
    assert!(
        too_much["response"]
            .as_str()
            .unwrap()
            .starts_with("limit max_position"),
        "{too_much}"
    );
    let answer = desk.act(&bot, on(&desk, smart("sm-2", 80.0)));
    assert_eq!(answer["status"], "ok", "{answer}");
    // what is left of the intent counts as if it would fill
    let raw = place(desk.limit(true, "9.5", "3", "Alo", &format!("0x{:032x}", 5)));
    let held = desk.act(&bot, raw.clone());
    assert!(
        status(&held)["error"]
            .as_str()
            .unwrap()
            .starts_with("limit max_position"),
        "{held}"
    );
    let told = desk.ask(&bot, json!({ "type": "kerfLimits" })).unwrap();
    let worst: f64 = told["markets"][0]["worst_usd"]
        .as_str()
        .and_then(|w| w.parse().ok())
        .unwrap_or_else(|| panic!("{told}"));
    assert!((worst - 80.0).abs() < 1.0, "{told}");

    // the bot exits: its work ends first, nothing is put back
    let (reply, mut out) = tokio::sync::oneshot::channel();
    desk.core
        .bot_action(bot.clone(), json!({ "type": "kerfExit" }), 10_000.0, reply);
    let mut t = now_ms();
    for _ in 0..20 {
        t += 300;
        tick(&mut desk, t);
    }
    let out = out.try_recv().expect("the exit is over").unwrap();
    assert_eq!(out["status"], "ok", "{out}");
    let told = desk
        .ask(&bot, json!({ "type": "kerfIntent", "client_id": "sm-2" }))
        .unwrap();
    assert_eq!(told["state"], "canceled", "{told}");
    assert_eq!(desk.core.paper.orders().count(), 0);
    let told = desk.ask(&bot, json!({ "type": "kerfLimits" })).unwrap();
    assert!(told["markets"].as_array().unwrap().is_empty(), "{told}");
    let raw = desk.act(&bot, raw);
    assert!(status(&raw)["resting"].is_object(), "{raw}");
}

#[test]
fn a_slice_of_a_bot_goes_in_pieces_waits_outside_its_corridor_and_takes_nothing_at_the_end() {
    let mut desk = Paper::new();
    let bot: BotGrant = grant(703, BotMode::Paper);
    let mut feed = crate::bots::feed().subscribe();
    let action = json!({ "type": "kerfIntent", "intent": "slice", "client_id": "sl-1", "coin": desk.coin,
        "side": "buy", "usd": 70, "duration_s": 600, "min_px": 9.5, "max_px": 10.5, "end": "cancel" });
    let answer = desk.act(&bot, action);
    assert_eq!(answer["status"], "ok", "{answer}");
    let id = engine(&answer);
    let plan = desk.core.twaps[&id].snapshot();
    assert_eq!((plan.slices, plan.slice_interval_ms), (5, 120_000));
    let first = desk
        .core
        .paper
        .orders()
        .next()
        .cloned()
        .expect("a piece rests");
    assert!(first.px * first.sz >= Decimal::from(9), "{first:?}");

    // under the corridor: the piece is pulled and the clock stands
    desk.quote(9.0);
    let mut t = now_ms();
    for _ in 0..4 {
        t += 300;
        tick(&mut desk, t);
    }
    assert_eq!(desk.core.paper.orders().count(), 0);
    let told = desk
        .ask(&bot, json!({ "type": "kerfIntent", "client_id": "sl-1" }))
        .unwrap();
    assert_eq!(told["state"], "paused", "{told}");
    let mut said = Vec::new();
    while let Ok((who, _, text)) = feed.try_recv() {
        if who != 703 {
            continue;
        }
        said.push(text.to_string());
    }
    assert!(
        said.iter().any(|s| s.contains("\"what\":\"paused\"")),
        "{said:?}"
    );

    // back inside, then the time runs out: what is left is not taken
    desk.quote(10.0);
    // the engine's clock moves a second at a time at most
    for second in 1..=780 {
        let at = t + second * 1_000;
        let commands = desk.core.twaps.get_mut(&id).unwrap().on_tick(at);
        desk.core.run_cmds(Owner::Twap(id), commands);
        pump(&mut desk.core, &mut desk.rx);
    }
    // the cancels of the closing are answered, and the task ends
    std::thread::sleep(Duration::from_millis(350));
    desk.core.on_tick();
    pump(&mut desk.core, &mut desk.rx);
    let after = t + 781_000;
    for step in 0..6 {
        tick(&mut desk, after + step * 300);
    }
    let told = desk
        .ask(&bot, json!({ "type": "kerfIntent", "client_id": "sl-1" }))
        .unwrap();
    assert!(told["ended_ms"].is_number(), "{told}");
    assert_eq!(
        told["maker_usd"], told["filled_usd"],
        "nothing was taken: {told}"
    );
    assert_eq!(desk.core.paper.orders().count(), 0);
}

/// What keeps a bot in its world: a work with its quote pulled, an order with no answer yet, tokens of a spot pair.
/// And the second line: a bot that trades in another world now has its works here ended, PAUSE BOTS or not.
#[test]
fn a_work_an_order_on_its_way_and_spot_tokens_keep_a_bot_in_its_world() {
    let mut desk = Paper::new();
    let bot = grant(761, BotMode::Paper);
    desk.core
        .bots
        .watch
        .roster
        .lock()
        .unwrap()
        .push(bot.clone());
    let held = |desk: &mut Paper| desk.ask(&bot, json!({ "type": "kerfHeld" })).unwrap();
    assert_eq!(held(&mut desk)["left"], Value::Null);
    let answer = desk.act(&bot, on(&desk, smart("sm-held", 50.0)));
    assert_eq!(answer["status"], "ok", "{answer}");
    let id = engine(&answer);
    desk.core
        .on_api(ApiRequest::ExtPause { paused: true })
        .unwrap();
    let mut now = now_ms();
    for _ in 0..40 {
        now += 300;
        tick(&mut desk, now);
        if desk.core.paper.orders().next().is_none() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let told = held(&mut desk);
    assert_eq!(told["orders"], 0, "PAUSE BOTS pulled the quote: {told}");
    let work = format!("smart_maker on {} (client_id sm-held)", desk.coin);
    assert_eq!(told["works"], json!([work]), "{told}");
    assert!(told["way_out"]
        .as_str()
        .unwrap()
        .contains("Stop, cancel all"));
    // the page reads the same words with the bot's state
    let state = desk.ask(&bot, json!({ "type": "kerfState" })).unwrap();
    assert_eq!(state["held"]["left"], told["left"], "{state}");
    // its token is in another world now: the work ends though PAUSE BOTS still holds it
    desk.core.bots.watch.roster.lock().unwrap()[0].mode = BotMode::Replay;
    for _ in 0..40 {
        now += 300;
        tick(&mut desk, now);
        if desk.core.chases.get(&id).is_none_or(|c| c.is_terminal()) {
            break;
        }
    }
    assert!(desk.core.chases.get(&id).is_none_or(|c| c.is_terminal()));
    desk.core.bots.watch.roster.lock().unwrap()[0].mode = BotMode::Paper;
    assert_eq!(held(&mut desk)["left"], Value::Null);
    // an order whose answer has not come
    let coin = desk.coin.clone();
    let ask = crate::bot_wall::Ask {
        bot: bot.id,
        coin: &coin,
        is_buy: true,
        sz: Decimal::ONE,
        mark: 50.0,
        reached: None,
    };
    let cloid = hl_engines::make_cloid(9, 9, 9);
    desk.core.bots.wall.sent(cloid, u64::MAX, &ask, now_ms());
    let told = held(&mut desk);
    assert_eq!(
        (told["sending"].as_u64(), told["orders"].as_u64()),
        (Some(1), Some(0)),
        "{told}"
    );
    desk.core.bots.wall.forget(&cloid);
    // tokens of a pair with no price known: not counted as nothing
    desk.core
        .bots
        .net
        .insert((bot.id, "@999".into()), Decimal::from(3));
    let told = held(&mut desk);
    assert_eq!(told["spot"].as_array().map(Vec::len), Some(1), "{told}");
    let out = told["way_out"].as_str().unwrap();
    assert!(
        out.contains("sell them yourself") && !out.contains("Stop and close"),
        "{out}"
    );
}

/// The notes on what a bot ran go after a day, and the oldest of many: not while a stop it placed still works. The bot's
/// exit finds its orders by them, and left that stop behind.
#[test]
fn the_stop_of_an_ended_intent_is_the_bots_for_as_long_as_it_works() {
    for many in [false, true] {
        let mut desk = Paper::new();
        let bot = grant(711, BotMode::Paper);
        let mut action = on(&desk, smart("guarded", 50.0));
        action["sl_pct"] = json!(5.0);
        let answer = desk.act(&bot, action);
        let id = engine(&answer);
        let t = now_ms();
        tick(&mut desk, t + 1_000);
        sell_through(&mut desk, 9.5, 71);
        desk.quote(10.0);
        for s in 2..6 {
            tick(&mut desk, t + s * 1_000);
        }
        let stops = |desk: &Paper| desk.core.paper.triggers().count();
        assert_eq!(stops(&desk), 1, "it filled, and its stop rests");
        assert!(!desk.core.bot_works_open(bot.id, &[], false), "it is over");
        if many {
            for n in 0..510 {
                let one = on(&desk, smart(&format!("later-{n}"), 50.0));
                let answer = desk.act(&bot, one);
                assert_eq!(answer["status"], "ok", "{n}: {answer}");
                let end = json!({ "type": "kerfIntentCancel", "client_id": format!("later-{n}") });
                desk.act(&bot, end);
                tick(&mut desk, t + 10_000 + n * 1_000);
            }
        } else {
            tick(&mut desk, t + 25 * 3_600_000);
        }
        assert!(desk.core.brackets.contains_key(&id));
        // (the exit answers when it is over)
        let leg = desk.core.paper.triggers().next().map(|o| o.cloid);
        let exit = json!({ "type": "kerfExit", "flatten": false });
        let (reply, _answer) = tokio::sync::oneshot::channel();
        desk.core.bot_action(bot.clone(), exit, 0.0, reply);
        pump(&mut desk.core, &mut desk.rx);
        let after = t + 30 * 3_600_000;
        // on Live the order stream says it too: the engine of the stop places again a leg that somebody else canceled
        let coin = desk.coin.clone();
        desk.core
            .on_stop_ended(leg.expect("its cloid"), &coin, "canceled", after);
        for s in 0..20 {
            let now = after + s * 1_000;
            tick(&mut desk, now);
            if let Some(stop) = desk.core.brackets.get_mut(&id) {
                let commands = stop.on_tick(now);
                desk.core.run_cmds(Owner::Bracket(id), commands);
            }
            pump(&mut desk.core, &mut desk.rx);
        }
        assert_eq!(stops(&desk), 0, "it does not come back, many: {many}");
    }
}
