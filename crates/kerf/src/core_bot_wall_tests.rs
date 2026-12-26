// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The limits of a token on the desk: a bot that tries to break each of them a hundred times, one that dies with orders and
//! a position behind it, and the same limits on the mock exchange.

use super::core_bot_asks_tests::{grant, place, status, Live, Paper, ASSET};
use super::*;
use crate::bot_wall::{Hours, Leave, Limits};
use crate::bots::{BotGrant, BotMode};

const TRIES: usize = 100;

fn with(id: u32, mode: BotMode, limits: Limits) -> BotGrant {
    BotGrant {
        limits,
        ..grant(id, mode)
    }
}

fn limits() -> Limits {
    Limits {
        max_position_usd: 1_000.0,
        max_orders_min: 0,
        ..Limits::default()
    }
}

fn cloid(n: usize) -> String {
    format!("0x{:032x}", 0xA000 + n)
}

/// Every one of a hundred tries is refused with the name of the rule, and nothing of them rests.
fn refused(desk: &mut Paper, bot: &BotGrant, rule: &str, order: &Value) {
    let before = desk.core.orders_view().len();
    for _ in 0..TRIES {
        let answer = desk.act(bot, place(order.clone()));
        let said = status(&answer)["error"].as_str().unwrap_or("");
        assert!(
            said.starts_with(&format!("limit {rule}: ")),
            "{rule}: {answer}"
        );
    }
    assert_eq!(desk.core.orders_view().len(), before, "{rule}");
    let told = desk.ask(bot, json!({ "type": "kerfLimits" })).unwrap();
    assert_eq!(told["refused"][rule], TRIES, "{told}");
}

#[test]
fn a_bot_that_tries_to_break_each_limit_breaks_none() {
    let mut desk = Paper::new();
    // $10 a piece; the book shows 20 levels of a cent on each side
    let free = with(1, BotMode::Paper, limits());

    // up to the limit, and no further: what rests counts, and a turn to the other side
    let answer = desk.act(
        &free,
        place(desk.limit(true, "9.5", "60", "Alo", &cloid(1))),
    );
    assert!(status(&answer)["resting"].is_object(), "{answer}");
    let more = desk.limit(true, "9.4", "41", "Alo", &cloid(2));
    refused(&mut desk, &free, "max_position", &more);
    // a market is one bot's at a time: the first one takes its order off and has left it. From here on it is this
    // one, with other limits each time
    let gone =
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": desk.asset, "cloid": cloid(1) }] });
    let answer = desk.act(&free, gone);
    assert_eq!(status(&answer), "success", "{answer}");
    let other = with(2, BotMode::Paper, limits());
    let turn = desk.limit(false, "10.5", "101", "Alo", &cloid(3));
    refused(&mut desk, &other, "max_position", &turn);

    // the market order of the SDK, 5% past the mid, goes through; one that would reach 5% does not
    let answer = desk.act(
        &other,
        place(desk.limit(true, "10.5", "20", "Ioc", &cloid(4))),
    );
    assert!(status(&answer)["filled"].is_object(), "{answer}");
    let rests_dear = desk.limit(true, "10.5", "500", "Gtc", &cloid(5));
    let wide = Limits {
        max_position_usd: 1e9,
        ..limits()
    };
    let careless = with(2, BotMode::Paper, wide.clone());
    refused(&mut desk, &careless, "price", &rests_dear);

    let mut total = with(2, BotMode::Paper, wide.clone());
    total.limits.max_total_usd = 100.0;
    let order = desk.limit(true, "9.5", "11", "Alo", &cloid(6));
    refused(&mut desk, &total, "max_total", &order);

    let mut closed = with(2, BotMode::Paper, wide.clone());
    // a window that ended a day before it could begin: never now
    let day = ((now_ms() / 86_400_000 + 3) % 7) as u8 + 1;
    closed.limits.hours = vec![Hours {
        days: vec![(day + 2) % 7 + 1],
        from: "00:00".into(),
        to: "24:00".into(),
    }];
    refused(&mut desk, &closed, "hours", &order);

    let mut named = with(2, BotMode::Paper, wide.clone());
    named.coins = vec!["NOTHERE".into()];
    refused(&mut desk, &named, "markets", &order);
    let mut small = with(2, BotMode::Paper, wide);
    small.max_order_usd = 50.0;
    refused(&mut desk, &small, "max_order", &order);

    let mut quick = with(2, BotMode::Paper, limits());
    // one went out above
    quick.limits.max_orders_min = 3;
    for n in 0..2 {
        let order = desk.limit(true, "9.5", "2", "Alo", &cloid(10 + n));
        let answer = desk.act(&quick, place(order));
        assert!(status(&answer)["resting"].is_object(), "{answer}");
    }
    let order = desk.limit(true, "9.5", "2", "Alo", &cloid(12));
    refused(&mut desk, &quick, "orders_per_minute", &order);

    // what closes is never held back, whatever the limits say
    let mut shut = other.clone();
    shut.limits = closed.limits.clone();
    shut.limits.max_position_usd = 1.0;
    let mut close = desk.limit(false, "9.5", "20", "Ioc", &cloid(13));
    close["r"] = json!(true);
    let answer = desk.act(&shut, place(close));
    assert!(status(&answer)["filled"].is_object(), "{answer}");
}

#[test]
fn a_canceled_order_gives_its_room_back_at_once() {
    let mut desk = Paper::new();
    let bot = with(1, BotMode::Paper, limits());
    for n in 0..30 {
        let order = desk.limit(true, "9.5", "100", "Alo", &cloid(n));
        let answer = desk.act(&bot, place(order));
        let oid = status(&answer)["resting"]["oid"].clone();
        assert!(oid.is_u64(), "round {n}: {answer}");
        let cancel = json!({ "type": "cancel", "cancels": [{ "a": desk.asset, "o": oid }] });
        assert_eq!(*status(&desk.act(&bot, cancel)), json!("success"));
    }
    // a group whose stop is wrong is not sent: its entry takes no room either
    let entry = desk.limit(true, "9.5", "100", "Alo", &cloid(50));
    let stop = json!({ "a": desk.asset, "b": true, "p": "9", "s": "100", "r": true,
        "t": { "trigger": { "isMarket": true, "triggerPx": "9", "tpsl": "sl" } } });
    let group =
        json!({ "type": "order", "grouping": "normalTpsl", "orders": [entry.clone(), stop] });
    assert!(status(&desk.act(&bot, group))["error"].is_string());
    let answer = desk.act(&bot, place(entry));
    assert!(status(&answer)["resting"].is_object(), "{answer}");
}

fn settle(desk: &mut Paper, from: u64) {
    for step in 0..60 {
        desk.core.bot_tick(from + step * 500);
        pump(&mut desk.core, &mut desk.rx);
    }
}

#[test]
fn a_bot_that_died_is_taken_off_the_market() {
    for leave in [Leave::Close, Leave::Cancel, Leave::Stay] {
        let mut desk = Paper::new();
        let mut l = limits();
        (l.silence_s, l.silence) = (Some(60), leave);
        let bot = with(1, BotMode::Paper, l);
        desk.core
            .bots
            .watch
            .roster
            .lock()
            .unwrap()
            .push(bot.clone());
        desk.act(
            &bot,
            place(desk.limit(true, "10.5", "20", "Ioc", &cloid(1))),
        );
        desk.act(&bot, place(desk.limit(true, "9.5", "20", "Alo", &cloid(2))));
        let stop = json!({ "a": desk.asset, "b": false, "p": "8", "s": "20", "r": true,
            "t": { "trigger": { "isMarket": true, "triggerPx": "8.5", "tpsl": "sl" } } });
        desk.act(&bot, place(stop));
        assert_eq!(desk.core.bot_v(1, &desk.coin), Decimal::from(20));
        let t = now_ms();
        desk.core.bot_watch(t + 59_000);
        settle(&mut desk, t);
        assert_eq!(desk.core.bot_exit_orders(1, &[]).len(), 2, "{leave:?}");
        // a read the gateway makes for the bot's socket is no sign of life
        let gateway = json!({ "type": "userFunding", "startTime": 0, "kerfGateway": true });
        desk.ask(&bot, gateway).unwrap();
        desk.core.bot_watch(t + 62_000);
        settle(&mut desk, t);
        let left = (
            desk.core.bot_exit_orders(1, &[]).len(),
            desk.core.bot_v(1, &desk.coin),
        );
        let want = match leave {
            Leave::Close => (0, Decimal::ZERO),
            // the stop stays with the position
            Leave::Cancel => (1, Decimal::from(20)),
            Leave::Stay => (2, Decimal::from(20)),
        };
        assert_eq!(left, want, "{leave:?}");
        // it comes back and trades on
        let answer = desk.act(&bot, place(desk.limit(true, "9.5", "2", "Alo", &cloid(3))));
        assert!(status(&answer)["resting"].is_object(), "{answer}");
    }
}

/// KERF was restarted while the bot was dead: the desk that starts has heard nothing of it. Its silence is counted
/// from the start of the desk, not from a request that never comes: what it left on the book (LIVE: its orders rest
/// on the exchange and are known as its own from the file) is taken off when the silence of its token has passed.
#[test]
fn a_bot_that_was_dead_when_kerf_started_is_taken_off_after_its_silence() {
    let mut desk = Paper::new();
    let mut l = limits();
    (l.silence_s, l.silence) = (Some(60), Leave::Cancel);
    let bot = with(1, BotMode::Paper, l);
    desk.core
        .bots
        .watch
        .roster
        .lock()
        .unwrap()
        .push(bot.clone());
    desk.act(&bot, place(desk.limit(true, "9.5", "20", "Alo", &cloid(1))));
    assert_eq!(desk.core.bot_exit_orders(1, &[]).len(), 1);
    // the desk that starts: its list has the bot, and it has heard and seen nothing of it yet
    desk.core.bots.watch.as_just_started();
    let started = now_ms() + 3_600_000;
    desk.core.bot_watch(started);
    settle(&mut desk, started);
    desk.core.bot_watch(started + 59_000);
    // (`settle` runs the desk for thirty seconds from the time it is given, the watch with it: from `started` it stays
    // short of the sixty)
    settle(&mut desk, started);
    assert_eq!(
        desk.core.bot_exit_orders(1, &[]).len(),
        1,
        "not before its silence has passed since the start"
    );
    desk.core.bot_watch(started + 61_000);
    settle(&mut desk, started + 61_000);
    assert_eq!(desk.core.bot_exit_orders(1, &[]).len(), 0);
}

/// (LEDGER 3) A market a token names is its bot's ahead of a bot whose token names none. The rule read the desk's list
/// of tokens, and a sandbox has none: there a PAPER bot with no list took the market another bot's token names, before
/// that bot's first order. A sandbox goes by the bots it has heard of: a request of theirs, or the desk's own read of
/// their day (every fifth second for each PAPER bot of a LIVE desk, whether the bot has asked anything or not).
#[test]
fn in_a_sandbox_a_market_a_token_names_is_kept_for_its_bot_from_a_bot_with_no_list() {
    let mut desk = Paper::new();
    desk.core.bots.watch.sandbox = true;
    let mut named = with(1, BotMode::Paper, limits());
    named.coins = vec![desk.coin.clone()];
    let free = with(2, BotMode::Paper, limits());
    // the desk reads the day of the bot with the list; that bot itself has asked nothing yet
    desk.ask(&named, json!({ "type": "kerfLimits", "kerfGateway": true }))
        .unwrap();
    let answer = desk.act(&free, place(desk.limit(true, "9.5", "2", "Alo", &cloid(1))));
    println!("PPV_REACHED a bot with no list on a market another token names: {answer}");
    let said = status(&answer)["error"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    assert!(
        said.contains("belongs to bot1: a market is one bot's"),
        "{answer}"
    );
    assert_eq!(desk.core.bot_exit_orders(2, &[]).len(), 0);
    // the bot of the list trades there, and the other on a market no token names
    let answer = desk.act(
        &named,
        place(desk.limit(true, "9.5", "2", "Alo", &cloid(2))),
    );
    assert!(status(&answer)["resting"].is_object(), "{answer}");
    let other = desk.second_market();
    let mut order = desk.limit(true, "9.5", "2", "Alo", &cloid(3));
    order["a"] = json!(other.1);
    let answer = desk.act(&free, place(order));
    assert!(
        status(&answer)["error"]
            .as_str()
            .is_none_or(|e| !e.contains("belongs to")),
        "{answer}"
    );
}

/// (the audit of 23.12) A sandbox - the PAPER desk in a process of its own where the PAPER bots of a LIVE desk, a bot
/// under Chaos and a REPLAY bot trade - has no file of tokens: the rights come with each request. The look of every
/// second went over the file's list alone, so there a bot that died kept its orders and its position whatever its
/// token said of silence, and nothing was taken off at the end of its hours. A sandbox watches the bots that asked it.
#[test]
fn a_sandbox_watches_the_bots_that_asked_it_as_a_desk_watches_its_own() {
    for leave in [Leave::Close, Leave::Cancel] {
        let mut desk = Paper::new();
        // as a sandbox (in the code before, a sandbox was a core with an empty list and nothing else)
        desk.core.bots.watch.sandbox = true; // SANDBOX-FLAG
        let mut l = limits();
        (l.silence_s, l.silence) = (Some(60), leave);
        let bot = with(1, BotMode::Paper, l);
        // nothing is put in the list of tokens: the bot is known by its requests alone
        desk.act(
            &bot,
            place(desk.limit(true, "10.5", "20", "Ioc", &cloid(1))),
        );
        desk.act(&bot, place(desk.limit(true, "9.5", "20", "Alo", &cloid(2))));
        assert_eq!(desk.core.bot_v(1, &desk.coin), Decimal::from(20));
        assert_eq!(desk.core.bot_exit_orders(1, &[]).len(), 1);
        let t = now_ms();
        // the desk's own read of the bot's day, every second, is no sign of life
        let gateway = json!({ "type": "kerfLimits", "kerfGateway": true });
        desk.ask(&bot, gateway).unwrap();
        desk.core.bot_watch(t + 62_000);
        settle(&mut desk, t);
        let left = (
            desk.core.bot_exit_orders(1, &[]).len(),
            desk.core.bot_v(1, &desk.coin),
        );
        println!("PPV_REACHED a silent bot of a sandbox, 62 s on ({leave:?}): (orders, position) {left:?}");
        let want = match leave {
            Leave::Close => (0, Decimal::ZERO),
            _ => (0, Decimal::from(20)),
        };
        assert_eq!(left, want, "{leave:?}");
        // it comes back and trades on
        let answer = desk.act(&bot, place(desk.limit(true, "9.5", "2", "Alo", &cloid(3))));
        assert!(status(&answer)["resting"].is_object(), "{answer}");
        // the desk says the bot was removed: the sandbox forgets it, and a late request does not bring it back
        // (the answer to the removal comes when its exit has ended: nobody waits for it here)
        let (reply, _answer) = oneshot::channel();
        desk.core
            .bot_action(bot.clone(), json!({ "type": "kerfRemoved" }), 0.0, reply);
        settle(&mut desk, now_ms());
        desk.ask(&bot, json!({ "type": "kerfLimits", "kerfGateway": true }))
            .ok();
        assert!(desk.core.bots.watch.guests.is_empty()); // SANDBOX-FLAG
    }
    // a desk that is no sandbox keeps to its list of tokens: a request is no entry in it
    let mut desk = Paper::new();
    let mut l = limits();
    (l.silence_s, l.silence) = (Some(60), Leave::Cancel);
    let bot = with(1, BotMode::Paper, l);
    desk.act(&bot, place(desk.limit(true, "9.5", "20", "Alo", &cloid(1))));
    let t = now_ms();
    desk.core.bot_watch(t + 62_000);
    settle(&mut desk, t);
    assert_eq!(desk.core.bot_exit_orders(1, &[]).len(), 1);
}

#[test]
fn the_end_of_the_hours_takes_the_bot_off_once() {
    let mut desk = Paper::new();
    let mut l = limits();
    l.hours_end = Leave::Cancel;
    let mut bot = with(1, BotMode::Paper, l);
    desk.act(&bot, place(desk.limit(true, "9.5", "20", "Alo", &cloid(1))));
    let t = now_ms();
    let at = (t / 60_000) % 1_440;
    let clock = |m: u64| format!("{:02}:{:02}", m % 1_440 / 60, m % 1_440 % 60);
    // from an hour ago until ten minutes from now
    bot.limits.hours = vec![Hours {
        days: Vec::new(),
        from: clock(at + 1_380),
        to: clock(at + 10),
    }];
    desk.core.bots.watch.roster.lock().unwrap().push(bot);
    desk.core.bot_watch(t + 2_000);
    settle(&mut desk, t);
    assert_eq!(desk.core.bot_exit_orders(1, &[]).len(), 1);
    desk.core.bot_watch(t + 11 * 60_000);
    settle(&mut desk, t);
    assert_eq!(desk.core.bot_exit_orders(1, &[]).len(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_the_position_limit_holds_and_gives_back_what_was_canceled() {
    let live = Live::start().await;
    // ETH at about 2,000: room for 0.05 and a little
    let mut l = limits();
    (l.max_position_usd, l.max_day_loss_usd) = (120.0, 50.0);
    let bot = with(930, BotMode::Live, l);
    let buy = |px: &str| {
        place(
            json!({ "a": ASSET, "b": true, "p": px, "s": "0.05", "r": false,
            "t": { "limit": { "tif": "Alo" } } }),
        )
    };
    for round in 0..4 {
        let answer = live.act(&bot, buy("1900")).await;
        let oid = status(&answer)["resting"]["oid"].clone();
        assert!(oid.is_u64(), "round {round}: {answer}");
        let held = live.act(&bot, buy("1890")).await;
        assert!(held.to_string().contains("limit max_position"), "{held}");
        let cancel = json!({ "type": "cancel", "cancels": [{ "a": ASSET, "o": oid }] });
        let answer = live.act(&bot, cancel).await;
        assert_eq!(*status(&answer), json!("success"));
        // the exchange tells the end of the order on its stream, a moment after its answer
        for _ in 0..100 {
            let told = live.ask(&bot, json!({ "type": "kerfLimits" })).await;
            if told.unwrap()["markets"] == json!([]) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }
    assert_eq!(live.sent("order").len(), 4, "what was refused was not sent");
    // a token with no position limit is held to none (limits are the person's choice, owner 19.12)
    let bare = with(
        931,
        BotMode::Live,
        Limits {
            max_day_loss_usd: 50.0,
            ..Limits::default()
        },
    );
    let free = live.act(&bare, buy("1880")).await;
    assert!(status(&free)["resting"]["oid"].is_u64(), "{free}");
}

#[test]
fn a_leverage_change_on_a_market_outside_the_token_is_counted_as_a_refusal() {
    // Freqtrade sets the leverage before each order: the journal tells the refusal, and the counts of the card say the same
    let mut desk = Paper::new();
    let mut bot = with(31, BotMode::Paper, limits());
    // the desk's market is not this bot's
    bot.coins = vec![format!("{}X", desk.coin)];
    let asset = desk.asset;
    for _ in 0..3 {
        let answer = desk.act(
            &bot,
            json!({ "type": "updateLeverage", "asset": asset, "isCross": true, "leverage": 1 }),
        );
        assert!(answer.to_string().contains("limit markets: "), "{answer}");
    }
    let told = desk.ask(&bot, json!({ "type": "kerfLimits" })).unwrap();
    assert_eq!(told["refused"]["markets"], 3, "{told}");
}

/// (audit of 1.3.0, part 1) A try that left an order behind is followed by the next one three seconds later, never by
/// two at once.
#[test]
fn what_was_not_taken_off_is_tried_again_in_three_seconds() {
    let mut desk = Paper::new();
    let mut l = limits();
    (l.silence_s, l.silence) = (Some(60), Leave::Cancel);
    let bot = with(1, BotMode::Paper, l);
    let roster = desk.core.bots.watch.roster.clone();
    roster.lock().unwrap().push(bot.clone());
    desk.act(&bot, place(desk.limit(true, "9.5", "20", "Alo", &cloid(1))));
    let first = now_ms() + 62_000;
    // the exchange refuses every cancel for half a minute, then takes them again
    desk.core.bots.refuse_cancels = 1_000;
    let mut began: Vec<(u64, u64)> = Vec::new(); // when each try was first seen
    let mut seen = HashSet::new();
    for step in 0..60 {
        let at = step * 500;
        desk.core.bot_tick(first + at);
        pump(&mut desk.core, &mut desk.rx);
        assert!(desk.core.bots.exits.len() <= 1, "two at once after {at} ms");
        for id in desk.core.bots.exits.keys() {
            if seen.insert(*id) {
                began.push((*id, at));
            }
        }
    }
    assert!(began.len() >= 3, "tried again and again: {began:?}");
    for pair in began.windows(2) {
        assert!(pair[1].1 - pair[0].1 >= 3_000, "{began:?}");
    }
    assert_eq!(desk.core.bot_exit_orders(1, &[]).len(), 1);
    desk.core.bots.refuse_cancels = 0;
    settle(&mut desk, first + 30_000);
    assert!(desk.core.bot_exit_orders(1, &[]).is_empty() && desk.core.bots.exits.is_empty());
}

/// (audit of 1.3.0, part 1) A market the bot holds and whose price the desk does not know was $0 in `max_total_usd`.
#[test]
fn the_total_is_refused_while_a_market_the_bot_holds_has_no_price() {
    let mut desk = Paper::new();
    let mut l = limits();
    l.max_total_usd = 500.0;
    let bot = with(1, BotMode::Paper, l);
    let other = desk.core.universe.markets[1].coin.clone();
    desk.core
        .bots
        .net
        .insert((1, other.clone()), Decimal::from(30));
    let order = |desk: &Paper, n: usize| place(desk.limit(true, "9.5", "10", "Alo", &cloid(n)));
    desk.core.books.remove(&other);
    if let Some(m) = desk
        .core
        .universe
        .markets
        .iter_mut()
        .find(|m| m.coin == other)
    {
        m.ctx = None;
    }
    let request = order(&desk, 1);
    let answer = desk.act(&bot, request);
    let said = status(&answer)["error"].as_str().unwrap_or("");
    assert!(
        said.starts_with("limit max_total: the desk has no price of"),
        "{answer}"
    );
    // 30 at 10 and these 10 are $400
    desk.core
        .on_ws(WsEvent::Book(synthetic_book(&other, 10.0, 3)));
    let request = order(&desk, 2);
    let answer = desk.act(&bot, request);
    assert!(status(&answer)["resting"].is_object(), "{answer}");
}
