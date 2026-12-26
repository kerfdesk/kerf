// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! No number a bot sends may end the process: in the released build a panic of the core is the end of KERF for every
//! bot and for the person, with whatever the desk guarded in software. Every number of every action and question of
//! the gateway is replaced by numbers no market has; the desk answers, goes on, and holds what it held.

use super::core_bot_asks_tests::{grant, place, Paper};
use super::*;
use crate::bot_wall::Limits;
use crate::bots::{BotGrant, BotMode};

const TEXTS: [&str; 24] = [
    "0",
    "-1",
    "-0",
    "1e3",
    "1E-3",
    "0.00000001",
    "0.0000000000001",
    "0.0000000000000000000000000001",
    "10000000000000",
    "10000000000001",
    "99999999999999999999",
    "7922816251426433759354395033.5",
    "79228162514264337593543950335",
    "-79228162514264337593543950335",
    "792281625142643375935439503350",
    "NaN",
    "inf",
    "-Infinity",
    " 5 ",
    "5.",
    "0x10",
    "1_000",
    "",
    "5,5",
];

fn numbers() -> Vec<Value> {
    let whole = [
        0,
        1,
        u64::from(u32::MAX),
        u64::from(u32::MAX) + 1,
        9_007_199_254_740_993,
        i64::MAX as u64,
        u64::MAX,
    ];
    let floats = [
        -0.0,
        0.5,
        1e-30,
        1e-7,
        1e13,
        1e14,
        1e28,
        7.9e28,
        1e29,
        1e300,
        f64::MAX,
        -1e28,
    ];
    let mut out: Vec<Value> = TEXTS.iter().map(|t| json!(t)).collect();
    out.extend(whole.iter().map(|n| json!(n)));
    out.extend([json!(-1), json!(i64::MIN), json!(null)]);
    out.extend(floats.iter().map(|n| json!(n)));
    out
}

/// The paths of every number in a body: JSON numbers, and texts that read as one.
fn paths(v: &Value, at: String, out: &mut Vec<String>) {
    match v {
        Value::Object(m) => m
            .iter()
            .for_each(|(k, v)| paths(v, format!("{at}/{k}"), out)),
        Value::Array(a) => a
            .iter()
            .enumerate()
            .for_each(|(i, v)| paths(v, format!("{at}/{i}"), out)),
        Value::Number(_) => out.push(at),
        Value::String(s) if s.parse::<f64>().is_ok() => out.push(at),
        _ => {}
    }
}

fn me() -> BotGrant {
    BotGrant {
        limits: Limits {
            max_position_usd: 100.0,
            max_total_usd: 200.0,
            max_day_loss_usd: 50.0,
            max_orders_min: 0,
            ..Limits::default()
        },
        max_order_usd: 100.0,
        ..grant(17, BotMode::Paper)
    }
}

/// A desk where the bot holds 3 and has a bid at 9.5 (its number is the answer).
fn desk() -> (Paper, u64) {
    let mut desk = Paper::new();
    let me = me();
    desk.core.bots.watch.roster.lock().unwrap().push(me.clone());
    let id = |n: u64| format!("0x{n:032x}");
    let held = desk.limit(true, "10.2", "3", "Ioc", &id(1));
    desk.act(&me, place(held));
    let bid = desk.limit(true, "9.5", "2", "Gtc", &id(2));
    let answer = desk.act(&me, place(bid));
    let oid = answer["response"]["data"]["statuses"][0]["resting"]["oid"]
        .as_u64()
        .unwrap_or_else(|| panic!("the bid rests: {answer}"));
    (desk, oid)
}

fn actions(desk: &Paper, oid: u64, now: u64) -> Vec<Value> {
    let a = desk.asset;
    let coin = &desk.coin;
    let mut order = desk.limit(true, "9.6", "2", "Gtc", &format!("0x{:032x}", 9));
    let trigger = json!({ "a": a, "b": false, "p": "8.9", "s": "3", "r": true,
        "t": { "trigger": { "isMarket": true, "triggerPx": "9", "tpsl": "sl" } } });
    let mut opens = trigger.clone();
    opens["r"] = json!(false);
    let mut full = place(order.clone());
    full["builder"] = json!({ "b": format!("0x{}", "1".repeat(40)), "f": 10 });
    full["grouping"] = json!({ "p": 100 });
    full["expiresAfter"] = json!(now + 60_000);
    full["kerfWaitedMs"] = json!(12);
    let close = {
        order["b"] = json!(false);
        order["r"] = json!(true);
        order["p"] = json!("9.8");
        order.clone()
    };
    order["r"] = json!(false);
    order["b"] = json!(true);
    vec![
        full,
        place(trigger),
        place(opens),
        place(close),
        json!({ "type": "modify", "oid": oid, "order": order }),
        json!({ "type": "batchModify", "modifies": [{ "oid": oid, "order": order }], "expiresAfter": now + 60_000 }),
        json!({ "type": "cancel", "cancels": [{ "a": a, "o": oid }] }),
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": a, "cloid": format!("0x{:032x}", 2) }] }),
        json!({ "type": "updateLeverage", "asset": a, "isCross": true, "leverage": 3 }),
        json!({ "type": "updateIsolatedMargin", "asset": a, "isBuy": true, "ntli": 1_000_000 }),
        json!({ "type": "scheduleCancel", "time": now + 60_000 }),
        json!({ "type": "kerfIntent", "intent": "smart_maker", "client_id": "m", "a": a, "side": "buy", "size": 2,
            "limit_px": 10.5, "deadline_s": 60, "on_deadline": "take", "sl_pct": 1.5, "tp_pct": 3 }),
        json!({ "type": "kerfIntent", "intent": "smart_maker", "client_id": "u", "coin": coin, "side": "buy", "usd": 25 }),
        json!({ "type": "kerfIntent", "intent": "slice", "client_id": "s", "coin": coin, "side": "sell", "usd": "60",
            "duration_s": 600, "min_px": 9, "max_px": 11, "end": "take" }),
        json!({ "type": "kerfIntentCancel", "id": 1 }),
        json!({ "type": "kerfExit", "coins": [coin], "flatten": true, "expiresAfter": now + 60_000 }),
        json!({ "type": "twapOrder", "twap": { "a": a, "b": true, "s": "3", "r": false, "m": 5, "t": false } }),
        json!({ "type": "usdSend", "amount": "5", "time": now }),
    ]
}

fn questions(desk: &Paper, oid: u64, now: u64) -> Vec<Value> {
    let user = format!("0x{}", "a".repeat(40));
    let coin = &desk.coin;
    let mut all = vec![
        json!({ "type": "orderStatus", "user": user, "oid": oid }),
        json!({ "type": "userFillsByTime", "user": user, "startTime": 1, "endTime": now, "aggregateByTime": true }),
        json!({ "type": "userFunding", "user": user, "startTime": 1, "endTime": now }),
        json!({ "type": "candleSnapshot", "req": { "coin": coin, "interval": "1m", "startTime": now - 60_000, "endTime": now } }),
        json!({ "type": "l2Book", "coin": coin, "nSigFigs": 5, "mantissa": 2 }),
        json!({ "type": "fundingHistory", "coin": coin, "startTime": 1, "endTime": now }),
        json!({ "type": "kerfReceipts", "limit": 10 }),
        json!({ "type": "kerfIntent", "id": 1 }),
        json!({ "type": "kerfHistory", "subscription": { "type": "trades", "coin": coin }, "minutes": 5 }),
    ];
    // what has no number is asked after the numbers went in: the desk still answers
    for kind in ["clearinghouseState", "openOrders", "userFills", "kerfState"] {
        all.push(json!({ "type": kind, "user": user }));
    }
    all
}

/// One body on a desk of its own; what panicked, or what was left past the limit of the position.
fn one(action: bool, body: &Value) -> Option<String> {
    let who = me();
    let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let (mut desk, _) = desk();
        if action {
            // some answers come later (a schedule, a work's cancel): only that the desk goes on counts here
            let (reply, _answer) = oneshot::channel();
            desk.core.bot_action(who.clone(), body.clone(), 0.0, reply);
        } else {
            let (reply, _answer) = oneshot::channel();
            desk.core.bot_info(who.clone(), body.clone(), reply);
        }
        pump(&mut desk.core, &mut desk.rx);
        // the clock goes on, the price moves, and the desk is read
        let now = now_ms();
        desk.core.bot_watch(now + 1_000);
        desk.core.on_tick();
        desk.quote(10.1);
        desk.core.bot_watch(now + 90_000);
        for kind in [
            "clearinghouseState",
            "openOrders",
            "kerfState",
            "kerfIntents",
            "kerfLimits",
        ] {
            let (reply, _answer) = oneshot::channel();
            desk.core
                .bot_info(who.clone(), json!({ "type": kind }), reply);
        }
        let worst = desk
            .core
            .bots
            .wall
            .worst(17, &desk.coin, desk.core.bot_v(17, &desk.coin));
        to_f64(worst) * 10.1
    }));
    match ran {
        Err(e) => {
            let why = e
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string()))
                .unwrap_or_default();
            Some(format!("panicked: {why}"))
        }
        // $100 at the mark of the order, 1% more after the price moved
        Ok(worst) => (worst > 101.5).then(|| format!("past max_position_usd: ${worst:.2}")),
    }
}

/// Runs the bodies on four threads (a desk is made for each) and tells what went wrong.
fn run(bodies: Vec<(bool, String, Value)>) {
    let count = bodies.len();
    let next = std::sync::atomic::AtomicUsize::new(0);
    let bad = std::sync::Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap();
                let _in = runtime.enter();
                loop {
                    let at = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let Some((action, label, body)) = bodies.get(at) else {
                        return;
                    };
                    if let Some(why) = one(*action, body) {
                        bad.lock().unwrap().push(format!("{label}: {why}"));
                    }
                }
            });
        }
    });
    let bad = bad.into_inner().unwrap();
    assert!(
        bad.is_empty(),
        "{} of {count} requests; the first of them:\n{}",
        bad.len(),
        bad.iter().take(12).cloned().collect::<Vec<_>>().join("\n")
    );
    assert!(count > 100, "{count} requests only");
}

fn replaced(body: &Value, spots: &[&String], value: &Value) -> Value {
    let mut body = body.clone();
    for spot in spots {
        *body.pointer_mut(spot).unwrap() = value.clone();
    }
    body
}

fn one_at_a_time(action: bool, bodies: Vec<Value>) -> Vec<(bool, String, Value)> {
    let mut out = Vec::new();
    for body in bodies {
        let mut spots = Vec::new();
        paths(&body, String::new(), &mut spots);
        for value in numbers() {
            for spot in &spots {
                let label = format!("{} {spot} = {value}", body["type"]);
                out.push((action, label, replaced(&body, &[spot], &value)));
            }
            let every: Vec<&String> = spots.iter().collect();
            let label = format!("{} every number = {value}", body["type"]);
            out.push((action, label, replaced(&body, &every, &value)));
        }
    }
    out
}

#[test]
fn no_number_of_an_action_ends_the_desk() {
    let (desk, oid) = desk();
    run(one_at_a_time(true, actions(&desk, oid, now_ms())));
}

#[test]
fn no_number_of_a_question_ends_the_desk() {
    let (desk, oid) = desk();
    run(one_at_a_time(false, questions(&desk, oid, now_ms())));
}

/// What is refused is told apart from what is no number, and what the exchange takes still goes.
#[test]
fn a_number_out_of_range_is_refused_in_words() {
    use super::bots_desk::number;
    let say = |v: Value| number(Some(&v), "the size (`s`)");
    assert_eq!(
        say(json!("x")).unwrap_err(),
        "the size (`s`) is not a number"
    );
    assert_eq!(
        number(None, "the size (`s`)").unwrap_err(),
        "the size (`s`) is not a number"
    );
    for far in [
        json!("10000000000001"),
        json!("-10000000000001"),
        json!(1e28),
        json!("0.0000000000001"),
    ] {
        let said = say(far.clone()).unwrap_err();
        assert!(said.contains("out of range"), "{far}: {said}");
    }
    let good = [
        (json!("10000000000000"), "10000000000000"),
        (json!("0.00000001"), "0.00000001"),
        (json!("1.500000000000000000000"), "1.5"),
        (json!(1e-7), "0.0000001"),
        (json!(12.25), "12.25"),
    ];
    for (value, reads) in good {
        assert_eq!(say(value).unwrap().to_string(), reads);
    }
    // an asset past 32 bits is no market, and not another one
    let asset = |v: Value| super::bots_desk::asset_of(Some(&v));
    assert_eq!(asset(json!(3)), Some(3));
    assert_eq!(asset(json!(4_294_967_299u64)), None);
}
