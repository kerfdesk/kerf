// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Audit of 1.3.0, part B (a33653c, RC9.3): the fixes of findings 1-22 asked again, each by another way than the proof
//! it was fixed against. A child module of `core`.
//!
//! `bNN_*` asks finding NN again. A test that FAILS is a way round the fix (or a neighbour the fix broke); one that
//! passes says that way is closed. Wiring and run: tests2/README-B.md.

use super::audit130b_limits_tests::revenge_limit;
use super::core_bot_asks_tests::{grant, place, status, Live, Paper, ASSET};
use super::mock_chaos_tests::{d, desk_on, stop};
use super::mock_exchange_tests::wait_for;
use super::*;
use crate::bot_wall::Limits;
use crate::bots::{BotGrant, BotMode};
use crate::mock_exchange::{MockExchange, MockOrder, PERP_COIN};

fn cloid(n: usize) -> String {
    format!("0x{:032x}", 0xB130_0000usize + n)
}

/// The refusal of an order (its status) or of an action (the whole answer), in words; empty: it was taken.
fn refusal(answer: &Value) -> String {
    if let Some(text) = status(answer)["error"].as_str() {
        return text.to_string();
    }
    if answer["status"] == "err" {
        return answer["response"].as_str().unwrap_or("err").to_string();
    }
    answer["core_error"].as_str().unwrap_or("").to_string()
}

fn limits() -> Limits {
    // the defaults of a token (max_price_bps 200), without the count of orders a minute
    Limits {
        max_orders_min: 0,
        ..Limits::default()
    }
}

async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

async fn within(ms: u64, what: impl Fn() -> bool) -> bool {
    let until = tokio::time::Instant::now() + Duration::from_millis(ms);
    while tokio::time::Instant::now() < until {
        if what() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    what()
}

fn from<T: serde::de::DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("the request parses")
}

fn quote(core: &mut Core, coin: &str, px: f64) {
    core.on_ws(WsEvent::Book(synthetic_book(coin, px, 3)));
    core.on_ws(WsEvent::AssetCtx {
        coin: coin.to_string(),
        ctx: AssetCtx {
            mark_px: px,
            oracle_px: px,
            mid_px: Some(px),
            ..AssetCtx::default()
        },
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 1: the largest order of a bot
// ---------------------------------------------------------------------------------------------------------------

/// The proofs of finding 1 sent an IOC sell and a sell stop priced under the market. Here: an order that was taken
/// under the cap and is then made larger by `modify` and `batchModify`, a BUY that waits for a trigger with a tiny
/// price behind it, a sell that turns a long into a short, and a `kerfIntent` sized in coins. The cap is $100, the
/// mark 10.
#[test]
fn b01_the_largest_order_is_not_got_past_by_a_modify_a_buy_trigger_a_flip_or_an_intent() {
    let me = BotGrant {
        max_order_usd: 100.0,
        limits: limits(),
        ..grant(101, BotMode::Paper)
    };
    let mut desk = Paper::new();
    let coin = desk.coin.clone();
    // 6 offered at 15 is $90: it rests. Made 50 priced at 2 it would be filled at the market, $500.
    let rests = desk.act(&me, place(desk.limit(false, "15", "6", "Gtc", &cloid(1))));
    assert!(refusal(&rests).is_empty(), "6 at 15 is $90: {rests}");
    let moved = desk.act(
        &me,
        json!({ "type": "modify", "oid": cloid(1), "order": desk.limit(false, "2", "50", "Ioc", &cloid(2)) }),
    );
    assert!(
        refusal(&moved).starts_with("limit max_order") && desk.core.position_of(&coin).is_zero(),
        "modify to 50 at 2: {moved}; the position is {}",
        desk.core.position_of(&coin)
    );
    let moved = desk.act(
        &me,
        json!({ "type": "batchModify", "modifies": [{ "oid": cloid(1), "order": desk.limit(false, "2", "50", "Gtc", &cloid(3)) }] }),
    );
    assert!(
        refusal(&moved).starts_with("limit max_order") && desk.core.position_of(&coin).is_zero(),
        "batchModify to 50 at 2: {moved}; the position is {}",
        desk.core.position_of(&coin)
    );
    // a buy that waits above the market with 0.5 written behind its trigger: 50 at the market is $500
    let mut entry = desk.limit(true, "0.5", "50", "Gtc", &cloid(4));
    entry["t"] = json!({ "trigger": { "isMarket": true, "triggerPx": "10.05", "tpsl": "sl" } });
    let waits = desk.act(&me, place(entry));
    assert!(
        refusal(&waits).starts_with("limit max_order"),
        "a buy stop of 50: {waits}"
    );
    // long 9 ($91.80 at its price), then a sell of 59 priced at 2: it closes 9 and opens a short of 50, $590
    let mut desk = Paper::new();
    let long = desk.act(&me, place(desk.limit(true, "10.2", "9", "Ioc", &cloid(5))));
    assert!(refusal(&long).is_empty(), "{long}");
    let flip = desk.act(&me, place(desk.limit(false, "2", "59", "Ioc", &cloid(6))));
    assert!(
        refusal(&flip).starts_with("limit max_order") && desk.core.position_of(&coin) == d("9"),
        "a sell of 59 priced at 2 over a long of 9: {flip}; the position is {}",
        desk.core.position_of(&coin)
    );
    // the same size as a work of the desk
    let work = desk.act(
        &me,
        json!({ "type": "kerfIntent", "intent": "smart_maker", "client_id": "b01", "coin": coin, "side": "sell", "size": "50" }),
    );
    assert!(
        refusal(&work).starts_with("limit max_order"),
        "a smart_maker of 50: {work}"
    );
}

/// The neighbours of the fix: what is worth exactly the cap still goes, a cent more does not, and an order that only
/// closes is never held by the cap.
#[test]
fn b01_an_order_worth_exactly_the_cap_goes_and_a_close_is_not_held() {
    let me = BotGrant {
        max_order_usd: 100.0,
        limits: limits(),
        ..grant(102, BotMode::Paper)
    };
    let mut desk = Paper::new();
    let coin = desk.coin.clone();
    // buys with a price of their own count at it: 10 at 9.99 rests ($99.90), 10 at 10.01 is $100.10
    let at = desk.act(
        &me,
        place(desk.limit(true, "9.99", "10", "Alo", &cloid(10))),
    );
    assert!(refusal(&at).is_empty(), "10 at 9.99: {at}");
    let over = desk.act(
        &me,
        place(desk.limit(true, "10.01", "10", "Ioc", &cloid(11))),
    );
    assert!(
        refusal(&over).starts_with("limit max_order"),
        "10 at 10.01: {over}"
    );
    // a sell is worth the market at least: 10 offered at 10.01 is $100.10, 10 priced at 9.9 is $100 at the mark
    let mut desk = Paper::new();
    let over = desk.act(
        &me,
        place(desk.limit(false, "10.01", "10", "Alo", &cloid(12))),
    );
    assert!(
        refusal(&over).starts_with("limit max_order"),
        "10 offered at 10.01: {over}"
    );
    let at = desk.act(
        &me,
        place(desk.limit(false, "9.9", "10", "Ioc", &cloid(13))),
    );
    assert!(
        refusal(&at).is_empty(),
        "a sell of 10 priced at 9.9 at a mark of 10 is $100, the cap: {at}"
    );
    // a close larger than the cap: the bot is short 10 now, and buys them back reduce-only at any price
    let held = desk.core.position_of(&coin);
    assert_eq!(held, d("-10"));
    let mut close = desk.limit(true, "12", "10", "Ioc", &cloid(14));
    close["r"] = json!(true);
    let closed = desk.act(&me, place(close));
    assert!(
        refusal(&closed).is_empty() && desk.core.position_of(&coin).is_zero(),
        "a close of 10 priced at 12 ($120): {closed}"
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 2: the daily loss between two looks
// ---------------------------------------------------------------------------------------------------------------

/// The proof lost its limit in fills (round trips at the market). Here the loss comes from the mark alone: the bot
/// is long, the market falls, and there is no fill and no look of the second in between. Whatever opens next is
/// refused: an order, a `modify` that makes a resting order larger, a `batchModify`, a `kerfIntent`.
#[test]
fn b02_a_loss_the_mark_made_holds_the_next_order_modify_and_intent() {
    let mut desk = Paper::new();
    let me = BotGrant {
        limits: Limits {
            max_day_loss_usd: 5.0,
            ..limits()
        },
        ..grant(103, BotMode::Paper)
    };
    desk.core.bots.watch.roster.lock().unwrap().push(me.clone());
    let t = now_ms();
    desk.core.bot_watch(t + 1_000);
    let long = desk.act(
        &me,
        place(desk.limit(true, "10.2", "20", "Ioc", &cloid(20))),
    );
    assert!(refusal(&long).is_empty(), "{long}");
    let rests = desk.act(&me, place(desk.limit(true, "9", "2", "Gtc", &cloid(21))));
    assert!(refusal(&rests).is_empty(), "{rests}");
    let before = -desk.core.bot_day_pnl(103, now_ms()).unwrap_or(0.0);
    assert!(
        before < 5.0,
        "the day is ${before:.2} down before the market moves"
    );
    desk.quote(9.5);
    let lost = -desk.core.bot_day_pnl(103, now_ms()).unwrap_or(0.0);
    assert!(lost > 5.0, "the day is ${lost:.2} down");
    let coin = desk.coin.clone();
    let tries = [
        (
            "an order",
            desk.act(&me, place(desk.limit(true, "9.2", "5", "Gtc", &cloid(22)))),
        ),
        (
            "a modify",
            desk.act(
                &me,
                json!({ "type": "modify", "oid": cloid(21), "order": desk.limit(true, "9.1", "50", "Gtc", &cloid(23)) }),
            ),
        ),
        (
            "a batchModify",
            desk.act(
                &me,
                json!({ "type": "batchModify", "modifies": [{ "oid": cloid(21), "order": desk.limit(true, "9.1", "50", "Gtc", &cloid(24)) }] }),
            ),
        ),
        (
            "a kerfIntent",
            desk.act(
                &me,
                json!({ "type": "kerfIntent", "intent": "smart_maker", "client_id": "b02", "coin": coin, "side": "buy", "usd": 50 }),
            ),
        ),
    ];
    let passed: Vec<String> = tries
        .iter()
        .filter(|(_, answer)| !refusal(answer).contains("day_loss"))
        .map(|(name, answer)| format!("{name}: {answer}"))
        .collect();
    assert!(
        passed.is_empty(),
        "max_day_loss_usd is $5 and the day is ${lost:.2} down; not refused for it:\n{}",
        passed.join("\n")
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 3: a number that ends the desk
// ---------------------------------------------------------------------------------------------------------------

const BIG: &str = "10000000000000";

/// The fix bounds one number (10^13, 12 digits). Here many of the largest numbers at once: batches of 300 orders
/// of the largest size and price, resting, taking, waiting for a trigger and closing, for a bot with every limit
/// and for one with none. The desk's arithmetic adds what a bot has working; nothing of it may end the process
/// (a panic fails this test; in a release build it ends KERF).
///
/// The orders of one desk, the largest of all first: what it leaves working is there for every number after it. (Every
/// check of an order goes over all that rests, so one desk with all five numbers took minutes: here each of the other
/// four has a desk of its own, beside the largest.)
fn largest_numbers(with_limits: bool, next: (&str, &str)) {
    let mut desk = Paper::new();
    let me = if with_limits {
        BotGrant {
            max_order_usd: 100.0,
            limits: Limits {
                max_position_usd: 100.0,
                max_total_usd: 100.0,
                max_day_loss_usd: 5.0,
                ..limits()
            },
            ..grant(104, BotMode::Paper)
        }
    } else {
        BotGrant {
            limits: Limits {
                max_position_usd: 0.0,
                max_total_usd: 0.0,
                max_day_loss_usd: 0.0,
                max_price_bps: 0.0,
                max_orders_min: 0,
                ..Limits::default()
            },
            ..grant(105, BotMode::Paper)
        }
    };
    desk.core.bots.watch.roster.lock().unwrap().push(me.clone());
    let mut unanswered: Vec<String> = Vec::new();
    for (px, sz) in [(BIG, BIG), next] {
        for is_buy in [true, false] {
            for kind in ["Gtc", "Alo", "Ioc", "trigger", "close"] {
                let orders: Vec<Value> = (0..300)
                    .map(|_| {
                        let tif = if kind == "Alo" || kind == "Ioc" { kind } else { "Gtc" };
                        let mut order = json!({ "a": desk.asset, "b": is_buy, "p": px, "s": sz, "r": kind == "close",
                            "t": { "limit": { "tif": tif } } });
                        if kind == "trigger" {
                            order["t"] = json!({ "trigger": { "isMarket": true, "triggerPx": px, "tpsl": "sl" } });
                        }
                        order
                    })
                    .collect();
                // a live book for every batch: one that is refused for a stale book adds nothing up
                desk.quote(10.0);
                let (reply, mut answer) = oneshot::channel();
                let action = json!({ "type": "order", "grouping": "na", "orders": orders });
                desk.core.bot_action(me.clone(), action, 0.0, reply);
                let mut answered = false;
                // An order the book is too short for waits for a whole one (half a second), and one with a stale
                // book for a live one (`BOOK_WAIT_MS`). The wait is the clock's, not the test's: each look is
                // half a second later than the one before, two seconds past the longest wait.
                for look in 0..(super::bots_desk::BOOK_WAIT_MS / 500 + 4) {
                    pump(&mut desk.core, &mut desk.rx);
                    if !matches!(answer.try_recv(), Err(oneshot::error::TryRecvError::Empty)) {
                        answered = true;
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(1));
                    desk.core.bot_tick(now_ms() + look * 500);
                    desk.core.on_tick();
                }
                if !answered {
                    unanswered.push(format!(
                        "{kind} {} {sz} at {px}",
                        if is_buy { "buy" } else { "sell" }
                    ));
                }
                let now = now_ms();
                desk.core.bot_tick(now);
                desk.core.bot_watch(now + 1_000);
                desk.core.on_tick();
                pump(&mut desk.core, &mut desk.rx);
            }
        }
    }
    for kind in ["clearinghouseState", "openOrders", "kerfHeld"] {
        let answer = desk.ask(&me, json!({ "type": kind, "user": "0x0" }));
        assert!(answer.is_ok(), "{kind} (limits: {with_limits}): {answer:?}");
    }
    assert!(
        unanswered.is_empty(),
        "batches the desk gave no answer to (limits: {with_limits}): {unanswered:?}"
    );
}

#[test]
fn b03_batches_of_the_largest_numbers_do_not_end_the_desk() {
    // each on a thread of its own: a panic of any is a failure of the test
    std::thread::scope(|all| {
        for next in [("10", BIG), (BIG, "1"), ("9.5", BIG), ("10.5", BIG)] {
            all.spawn(move || largest_numbers(true, next));
        }
    });
}

#[test]
fn b03_batches_of_the_largest_numbers_do_not_end_the_desk_of_a_bot_with_no_limits() {
    std::thread::scope(|all| {
        for next in [("10", BIG), (BIG, "1"), ("9.5", BIG), ("10.5", BIG)] {
            all.spawn(move || largest_numbers(false, next));
        }
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 9: an order whose answer was lost
// ---------------------------------------------------------------------------------------------------------------

fn eth(buy: bool, px: &str, sz: &str, tif: &str, n: usize) -> Value {
    json!({ "a": ASSET, "b": buy, "p": px, "s": sz, "r": false, "c": cloid(n), "t": { "limit": { "tif": tif } } })
}

/// Everything the desk sends is one account's, and an account does not trade with itself: an order that would take
/// one of the account's own takes that one off the book (`selfTradeCanceled`) and fills on the next. The mock filled
/// both sides under one trade id, which the exchange never does, and the random walk took the second fill the desk
/// dropped for a lost one. The desk knows the order as ended and the bot as holding what it bought.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_order_against_one_of_the_accounts_own_takes_it_off_the_book_and_the_desk_knows() {
    let live = Live::start().await;
    let me = BotGrant {
        coins: vec!["ETH".into()],
        ..grant(120, BotMode::Live)
    };
    let (bid, ask) = live.mock.bbo("ETH");
    let between = ((bid.unwrap() + ask.unwrap()) / Decimal::TWO).normalize();
    let resting = live
        .act(
            &me,
            place(eth(false, &between.to_string(), "0.01", "Alo", 201)),
        )
        .await;
    let oid = status(&resting)["resting"]["oid"].as_u64();
    let oid = oid.unwrap_or_else(|| panic!("the scenario did not build: {resting}"));
    let bought = live
        .act(&me, place(eth(true, "2100", "0.02", "Ioc", 202)))
        .await;
    assert_eq!(status(&bought)["filled"]["totalSz"], "0.02", "{bought}");
    let fills = live.mock.fills();
    println!("PPV_REACHED fills after an order against the account's own: {fills:?}");
    assert!(
        fills.iter().all(|f| f.oid != oid),
        "the account traded with itself: {fills:?}"
    );
    assert!(live.mock.orders().iter().all(|o| o.oid != oid));
    wait_for("the desk knows both", || async {
        let state = live.desk.state();
        let rests = state["orders"].as_array()?.iter().any(|o| o["oid"] == oid);
        let holds = state["positions"]
            .as_array()?
            .iter()
            .any(|p| p["coin"] == "ETH" && p["szi"].as_str().map(d) == Some(d("0.02")));
        (!rests && holds).then_some(())
    })
    .await;
}

/// The proof lost the answer of an order that did rest. Here the request itself is lost: the exchange never had
/// the order. "Unknown" must not stay for ever: the desk learns that the order is not there, tells the bot, and
/// gives the room under `max_position_usd` back (the order was $19 of a limit of $30, so a second one fits only
/// once the first is known to be gone).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b09_an_order_that_never_arrived_does_not_stay_unknown_and_gives_its_room_back() {
    let live = Live::start().await;
    let me = BotGrant {
        coins: vec!["ETH".into()],
        limits: Limits {
            max_position_usd: 30.0,
            max_day_loss_usd: 1_000.0,
            ..limits()
        },
        ..grant(109, BotMode::Live)
    };
    live.mock.fail_exchange(502, 1, false);
    let lost = live
        .act(&me, place(eth(true, "1900", "0.01", "Gtc", 90)))
        .await;
    assert!(
        refusal(&lost).starts_with("unknown"),
        "an answer that was lost: {lost}"
    );
    // while nobody knows, the order is counted: a second one of the same size does not fit
    let early = live
        .act(&me, place(eth(true, "1900", "0.01", "Gtc", 91)))
        .await;
    let mut later = early.clone();
    let mut waited = 0;
    while !refusal(&later).is_empty() && waited < 20_000 {
        pause(1_000).await;
        waited += 1_000;
        later = live
            .act(
                &me,
                place(eth(true, "1900", "0.01", "Gtc", 92 + waited / 1_000)),
            )
            .await;
    }
    let told = live
        .ask(
            &me,
            json!({ "type": "orderStatus", "user": "0x0", "oid": cloid(90) }),
        )
        .await;
    assert!(
        refusal(&later).is_empty() && live.mock.open_orders() <= 2,
        "the exchange never had the first order; {waited} ms later the bot is still held by it: {later}\nat once it was told: {early}\norderStatus of the lost one: {told:?}\nresting on the exchange: {}",
        live.mock.open_orders()
    );
    assert!(
        !told.as_ref().map_or(String::new(), Value::to_string).contains("unknown: "),
        "orderStatus of an order the exchange never had still says unknown after {waited} ms: {told:?}"
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 13: a clean quit and what the bots leave on the exchange
// ---------------------------------------------------------------------------------------------------------------

/// The proof had a plain resting buy. Here the order that can open is one that waits for a trigger: a buy stop
/// above the market, not reduce-only. No deadline covers it (the dead man's switch is off while a stop rests), so
/// the quit itself must take it off.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b13_a_clean_quit_takes_off_a_bots_trigger_that_opens() {
    let mut live = Live::start().await;
    let me = BotGrant {
        coins: vec!["ETH".into()],
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            ..limits()
        },
        ..grant(113, BotMode::Live)
    };
    let entry = json!({ "a": ASSET, "b": true, "p": "2200", "s": "0.01", "r": false, "c": cloid(130),
        "t": { "trigger": { "isMarket": true, "triggerPx": "2100", "tpsl": "sl" } } });
    let waits = live.act(&me, place(entry)).await;
    assert!(refusal(&waits).is_empty(), "{waits}");
    assert!(
        within(5_000, || live.mock.open_triggers() == 1).await,
        "the buy stop waits on the exchange"
    );
    pause(1_500).await;
    live.desk.handle.stop_everything().await;
    live.desk.handle.shutdown().await;
    let (_, deadline, _) = live.mock.dead_mans_switch();
    let left = live.mock.open_triggers();
    assert!(
        left == 0,
        "KERF has quit: {left} buy stop of the bot waits on the exchange and would open a long of 0.01 ETH with nobody to cancel it (the deadline on the exchange: {deadline:?})"
    );
}

/// The same quit with a `kerfIntent` of the bot quoting (the order on the book is the work's, not one the bot
/// placed) and a deadline the bot was told of.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b13_a_clean_quit_takes_off_the_quote_of_a_bots_work() {
    let mut live = Live::start().await;
    let me = BotGrant {
        coins: vec!["ETH".into()],
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            ..limits()
        },
        ..grant(114, BotMode::Live)
    };
    let work = json!({ "type": "kerfIntent", "intent": "smart_maker", "client_id": "b13", "coin": "ETH", "side": "buy", "size": "0.01" });
    let started = live.act(&me, work).await;
    assert_eq!(started["status"], "ok", "{started}");
    assert!(
        within(8_000, || live.mock.open_orders() == 1).await,
        "the work quotes"
    );
    live.desk
        .handle
        .request(ApiRequest::DmsEnable { on: true })
        .await
        .expect("the switch is on");
    let armed = live
        .act(
            &me,
            json!({ "type": "scheduleCancel", "time": now_ms() + 60_000 }),
        )
        .await;
    live.desk.handle.stop_everything().await;
    live.desk.handle.shutdown().await;
    let (_, deadline, fired) = live.mock.dead_mans_switch();
    let resting = live.mock.open_orders();
    assert!(
        resting == 0 || deadline.is_some(),
        "KERF has quit: {resting} order(s) of the bot's work rest on the exchange, the deadline is {deadline:?} (fired {fired}); scheduleCancel was answered {armed}"
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 14: an order whose answer was lost, on the path the fix does not name (a breakout's IOC)
// ---------------------------------------------------------------------------------------------------------------

fn triggers(mock: &MockExchange, coin: &str) -> Vec<MockOrder> {
    mock.orders()
        .into_iter()
        .filter(|o| o.coin == coin && o.trigger_px.is_some())
        .collect()
}

fn entry_of(state: &Value, id: u64) -> Value {
    state["entries"]
        .as_array()
        .and_then(|entries| entries.iter().find(|e| e["id"] == id))
        .cloned()
        .unwrap_or(Value::Null)
}

/// A breakout: buy $200 of HYPE when the mark crosses 40.06, an IOC, with an exchange stop 2 % under the fill. The
/// IOC's answer is lost (503) and the order did fill; the account's streams say nothing and the REST read of the
/// fills fails for `dark_ms`. A breakout waits ten seconds for the fills of an IOC it has no answer for
/// (`DOUBT_WAIT_MS`) and then gives the entry up; it is not among the orders the desk asks the exchange about
/// (`core_order_fate.rs`: Smart Maker, pair, iceberg, TWAP and router, bots). What the exchange holds in the end.
async fn breakout_after_a_lost_answer(dark_ms: u64) -> (Decimal, Decimal, String) {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let params = EntryParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        level: 40.06,
        cross: None,
        usd: Some(200.0),
        size: None,
        risk_usd: None,
        style: hl_engines::breakout::EntryStyle::Ioc,
        trigger: hl_engines::breakout::TriggerMode::Local,
        cap_bps: None,
        rest_s: None,
        expires_in_s: None,
        exchange_stop: Some(BracketConfig {
            stop_pct: Some(2.0),
            ..BracketConfig::default()
        }),
        protect: None,
    };
    let handle = &desk.handle;
    let id = wait_for("the entry armed", || {
        let params = params.clone();
        async move {
            handle
                .request(ApiRequest::EntryStart(params))
                .await
                .ok()
                .and_then(|answer| answer["id"].as_u64())
        }
    })
    .await;
    mock.fail_exchange(503, 1, true);
    // the order takes 1.5 s to reach the exchange: the streams go silent while it is on its way
    mock.delay_arrival(1_500);
    mock.set_book(
        PERP_COIN,
        &[("40.065", "3"), ("40.055", "3"), ("40.045", "3")],
        &[
            ("40.07", "2"),
            ("40.08", "2"),
            ("40.09", "2"),
            ("40.1", "2"),
        ],
    );
    desk.state_where("the entry fired", |s| {
        let state = entry_of(s, id)["state"].clone();
        state != "waiting" && !state.is_null()
    })
    .await;
    mock.stall_streams(true);
    mock.fail_info("userFillsByTime", None, 502, 100_000);
    pause(dark_ms).await;
    mock.delay_arrival(0);
    mock.stall_streams(false);
    mock.heal_info();
    // the exchange is as usual again: how long until what filled has its stop
    let stops_of = |mock: &MockExchange| -> Decimal {
        triggers(mock, PERP_COIN)
            .iter()
            .filter(|o| !o.is_buy && o.reduce_only)
            .map(|o| o.sz)
            .sum()
    };
    let mut waited_s = 0;
    while waited_s < 40
        && (mock.position(PERP_COIN).is_zero() || stops_of(&mock) != mock.position(PERP_COIN))
    {
        pause(1_000).await;
        waited_s += 1;
    }
    let state = desk.state();
    let card = entry_of(&state, id);
    let held = mock.position(PERP_COIN);
    let stops = stops_of(&mock);
    let said = format!(
        "{waited_s} s after the exchange was itself again the entry says {} ({}); alerts: {:?}; requests: {:?}",
        card["state"],
        card["reason"],
        super::mock_chaos_tests::critical_alerts(&state),
        mock.requests()
            .iter()
            .map(|r| format!("{}:{}", r.kind(), r.status))
            .collect::<Vec<_>>()
    );
    stop(desk).await;
    (held, stops, said)
}

/// The fills are four seconds late: inside the ten the breakout waits.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b14_a_breakout_whose_answer_is_lost_and_fills_are_4_s_late_has_its_stop() {
    let (held, stops, said) = breakout_after_a_lost_answer(4_000).await;
    assert!(
        held > Decimal::ZERO && stops == held,
        "the account holds {held} HYPE bought by the breakout, with exchange stops for {stops}; {said}"
    );
}

/// Late by twelve seconds: past the ten the breakout waits.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b14_a_breakout_whose_answer_is_lost_and_fills_are_12_s_late_has_its_stop() {
    let (held, stops, said) = breakout_after_a_lost_answer(12_000).await;
    assert!(
        held > Decimal::ZERO && stops == held,
        "the account holds {held} HYPE bought by the breakout, with exchange stops for {stops}; {said}"
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 17: what Tilt Guard is told an entry is worth
// ---------------------------------------------------------------------------------------------------------------

/// After a loss the size limit is about $400. The fix counts a pair by both its legs and a split order by its
/// total. A basket is one press and one total too: two markets, $350 each, $700 in all.
#[test]
fn b17_the_size_limit_after_a_loss_reads_a_basket_by_its_total() {
    let (mut core, mut rx, _ui) = offline_core(4);
    let (_, cap) = revenge_limit(&mut core, &mut rx);
    let others: Vec<String> = core.universe.markets[2..4]
        .iter()
        .map(|m| m.coin.clone())
        .collect();
    for coin in &others {
        quote(&mut core, coin, 100.0);
    }
    pump(&mut core, &mut rx);
    // the control: one order of $700 is refused, and so is a pair of $350 a leg
    let one: MarketOrderParams = from(json!({ "coin": others[0], "is_buy": true, "size": 7.0 }));
    let refused = core.on_api(ApiRequest::MarketOrder(one));
    assert!(
        refused.as_ref().is_err_and(|e| e.starts_with("Tilt Guard")),
        "one order of $700: {refused:?}"
    );
    let pair: PairParams = from(json!({
        "leg_a": others[0], "leg_b": others[1], "long_spread": true, "usd_per_leg": 350, "beta": 1.0
    }));
    let refused = core.on_api(ApiRequest::PairStart(pair));
    assert!(
        refused.as_ref().is_err_and(|e| e.starts_with("Tilt Guard")),
        "a pair of $350 a leg: {refused:?}"
    );
    let basket: BasketParams = from(json!({
        "legs": [{ "coin": others[0], "is_buy": true }, { "coin": others[1], "is_buy": true }],
        "total_usd": 700.0
    }));
    let answer = core.on_api(ApiRequest::Basket(basket));
    for _ in 0..5 {
        pump(&mut core, &mut rx);
        core.on_tick();
    }
    let opened: f64 = others
        .iter()
        .map(|coin| to_f64(core.paper.position(coin)).abs() * 100.0)
        .sum();
    assert!(
        answer.is_err() && opened == 0.0,
        "the size limit after a loss is ${cap:.2}; a basket of $700 opened ${opened:.2}: {answer:?}"
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 19: a follower's `Largest position` and the copies the desk has not seen filled
// ---------------------------------------------------------------------------------------------------------------

/// Two copies of 1 HYPE for a follower with a largest position of $60 (1.49 HYPE at 40), `apart_ms` apart. The
/// proof had the first copy still on its way to the exchange. Here it is answered at once ("filled"), and it is
/// its fill that is late: the account's streams say nothing (`silent`), as they do when the exchange's fan-out
/// lags. With `lost` the answer is lost as well. What the follower holds in the end, and what it was told.
async fn follower_after_two_copies(apart_ms: u64, silent: bool, lost: bool) -> (Decimal, String) {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let order = CopyOrderParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        reduce_sz: 0.0,
        open_sz: 1.0,
        slippage_bps: 100.0,
        max_order_usd: None,
        max_position_usd: Some(60.0),
        source: "the leader's own order".into(),
    };
    if silent {
        mock.stall_streams(true);
    }
    if lost {
        mock.fail_exchange(502, 1, true);
    }
    let first = desk
        .handle
        .request(ApiRequest::CopyOrder(order.clone()))
        .await;
    pause(apart_ms).await;
    let second = desk.handle.request(ApiRequest::CopyOrder(order)).await;
    pause(1_000).await;
    mock.stall_streams(false);
    pause(2_000).await;
    let held = mock.position(PERP_COIN);
    let said = format!("the first copy: {first:?}\nthe second, {apart_ms} ms later: {second:?}");
    stop(desk).await;
    (held, said)
}

/// Control: with the streams at work the second copy is cut to the room.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b19_a_second_copy_is_cut_to_the_room_when_the_first_was_seen() {
    let (held, said) = follower_after_two_copies(3_600, false, false).await;
    assert!(
        held > d("1") && held * d("40.03") <= d("60.5"),
        "largest position $60; the follower holds {held} HYPE\n{said}"
    );
}

/// The first copy was answered "filled" and the stream has not shown its fill 3.6 s later (a copy answered and
/// not seen stops counting after `COPY_SETTLE_MS`, 3 s).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b19_a_copy_answered_filled_and_not_yet_on_the_stream_still_takes_its_room() {
    let (held, said) = follower_after_two_copies(3_600, true, false).await;
    assert!(
        held * d("40.03") <= d("60.5"),
        "largest position $60 (1.49 HYPE); the follower holds {held} HYPE (${})\n{said}",
        held * d("40.03")
    );
}

/// The first copy's answer was lost (it did fill) and the stream is late as well.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b19_a_copy_whose_answer_was_lost_and_fill_is_late_still_takes_its_room() {
    let (held, said) = follower_after_two_copies(3_600, true, true).await;
    assert!(
        held * d("40.03") <= d("60.5"),
        "largest position $60 (1.49 HYPE); the follower holds {held} HYPE (${})\n{said}",
        held * d("40.03")
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 16: orders against the position under a Tilt Guard lock
// ---------------------------------------------------------------------------------------------------------------

fn ioc(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    coin: &str,
    is_buy: bool,
    sz: i64,
) {
    core.send_ioc(Owner::Manual, coin, is_buy, Decimal::from(sz), false)
        .unwrap();
    pump(core, rx);
}

/// Tilt Guard locked after one losing trade on the first market; a long of 6 on the second (at 50) stays open.
fn locked_with_a_long_of_6(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) -> String {
    use hl_engines::tilt::{TiltConfig, TiltMode};
    core.on_api(ApiRequest::TiltConfig(TiltConfig {
        mode: TiltMode::Hard,
        max_consecutive_losses: Some(1),
        cooldown_min: 15,
        ..TiltConfig::default()
    }))
    .unwrap();
    let a = core.universe.markets[0].coin.clone();
    let b = core.universe.markets[1].coin.clone();
    quote(core, &a, 100.0);
    quote(core, &b, 50.0);
    ioc(core, rx, &a, true, 2);
    ioc(core, rx, &b, true, 6);
    quote(core, &a, 99.0);
    core.on_api(ApiRequest::ClosePosition {
        coin: a.clone(),
        fraction: 1.0,
        maker: false,
    })
    .unwrap();
    pump(core, rx);
    assert!(core.paper.position(&a).is_zero());
    assert_eq!(core.paper.position(&b), Decimal::from(6));
    let view = core.on_api(ApiRequest::TiltView).unwrap();
    assert_eq!(view["lock"]["enforced"], true, "{view}");
    b
}

/// The proof sent two Smart Makers sized in coins from the desk. Here the two sells of 6 against the long of 6 come
/// from a bot (resting limit orders), from the automation API, and from the desk sized in dollars. A buyer lifts
/// every offer. Under the lock the desk must not end up short.
#[test]
fn b16_under_the_lock_two_sells_from_a_bot_the_automation_api_or_sized_in_dollars_open_no_short() {
    for way in ["a bot", "the automation API", "sized in dollars"] {
        let (mut core, mut rx, _ui) = offline_core(4);
        let b = locked_with_a_long_of_6(&mut core, &mut rx);
        let asset = core.universe.markets[1].asset_id;
        let mut answers = Vec::new();
        for n in 0..2 {
            let answer = match way {
                "a bot" => {
                    let me = grant(116, BotMode::Paper);
                    let (reply, mut answer) = oneshot::channel();
                    let order = json!({ "a": asset, "b": false, "p": "50.2", "s": "6", "r": false, "c": cloid(160 + n),
                        "t": { "limit": { "tif": "Gtc" } } });
                    core.bot_action(me, place(order), 0.0, reply);
                    pump(&mut core, &mut rx);
                    format!("{:?}", answer.try_recv())
                }
                "the automation API" => {
                    let sell: ChaseParams =
                        from(json!({ "coin": b, "is_buy": false, "size": 6.0 }));
                    format!(
                        "{:?}",
                        core.on_api(ApiRequest::Ext {
                            label: "audit".into(),
                            cap_usd: 5_000.0,
                            inner: Box::new(ApiRequest::ChaseStart(sell)),
                            source: None,
                        })
                    )
                }
                _ => {
                    let sell: ChaseParams =
                        from(json!({ "coin": b, "is_buy": false, "usd": 300.0 }));
                    format!("{:?}", core.on_api(ApiRequest::ChaseStart(sell)))
                }
            };
            answers.push(answer);
            pump(&mut core, &mut rx);
        }
        for tid in 0..4 {
            core.on_ws(WsEvent::Trades(vec![hl_core::ws::Trade {
                coin: b.clone(),
                side: "B".into(),
                px: d("51"),
                sz: Decimal::from(100_000),
                time: now_ms(),
                tid: 9_100 + tid,
                users: None,
            }]));
            pump(&mut core, &mut rx);
            std::thread::sleep(Duration::from_millis(120));
            core.on_tick();
            pump(&mut core, &mut rx);
        }
        let position = core.paper.position(&b);
        assert!(
            position >= Decimal::ZERO,
            "{way}: new entries are locked; the desk was long 6 and is now {position}; the two sells were answered {answers:?}"
        );
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 20: a bot's fill in the first moments of a session
// ---------------------------------------------------------------------------------------------------------------

const ETH: &str = "ETH";
const MINE: &str = "0x000000000000000000000000000000b2";

fn eth_bot() -> BotGrant {
    BotGrant {
        coins: vec![ETH.into()],
        max_order_usd: 1_000.0,
        ..grant(1, BotMode::Live)
    }
}

async fn bot_act(desk: &super::mock_exchange_tests::LiveDesk, action: Value) -> Value {
    let request = ApiRequest::BotAction {
        grant: eth_bot(),
        action,
        cap_usd: 1_000.0,
        request: None,
    };
    desk.handle
        .request(request)
        .await
        .unwrap_or_else(|e| json!({ "core_error": e }))
}

/// A bot's buy of 0.05 ETH at 1900 rests; KERF is closed and started again on the same folder. `closed` of it is
/// sold into while KERF is closed, `begins` with the new core built (its start time taken) and not running yet;
/// the exchange's clock is `skew_ms` ahead of this machine's (negative: this machine is ahead) for the second.
/// What the bot is told it holds, what its exit with flatten reports, and what the exchange holds after it.
async fn bot_after_a_restart(closed: &str, begins: &str, skew_ms: i64) -> (Value, Value, Decimal) {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let key = agent.expose_private_key_hex();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let mut first = super::mock_exchange_tests::LiveDesk::start(&mock, user, agent);
    super::mock_chaos_tests::ready(&mock, &first, &[ETH]).await;
    let order = json!({ "type": "order", "grouping": "na", "orders": [
        { "a": ASSET, "b": true, "p": "1900", "s": "0.05", "r": false, "c": MINE, "t": { "limit": { "tif": "Alo" } } }
    ] });
    let placed = bot_act(&first, order).await;
    assert_eq!(mock.open_orders(), 1, "{placed}");
    let dir = first.dir.clone();
    first.handle.shutdown().await;
    mock.set_book(ETH, &[("1890", "5")], &[("1910", "5")]);
    if closed != "0" {
        mock.taker(ETH, false, "1900", closed);
    }
    pause(50).await;
    let desk = super::mock_exchange_tests::LiveDesk::start_tweaked(
        &mock,
        user,
        Wallet::from_hex(&key).unwrap(),
        dir,
        |_core| {
            if begins != "0" {
                std::thread::sleep(Duration::from_millis(20));
                mock.skew_clock(skew_ms);
                mock.taker(ETH, false, "1900", begins);
                mock.skew_clock(0);
            }
        },
    );
    assert_eq!(mock.position(ETH), d("0.05"), "the bot's order filled");
    mock.set_book(ETH, &[("1999", "50")], &[("2001", "50")]);
    super::mock_chaos_tests::ready(&mock, &desk, &[ETH]).await;
    pause(4_000).await;
    let told = desk
        .handle
        .request(ApiRequest::BotInfo {
            grant: eth_bot(),
            body: json!({ "type": "kerfLimits" }),
        })
        .await
        .expect("an answer");
    let report = bot_act(&desk, json!({ "type": "kerfExit", "flatten": true })).await;
    pause(2_000).await;
    let left = mock.position(ETH);
    stop(desk).await;
    (told, report, left)
}

/// The proofs had this machine's clock right, or behind. Here it is 3 s ahead of the exchange's: a fill made as the
/// session begins carries a time before the session's start.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b20_a_fill_as_the_session_begins_is_the_bots_when_this_machines_clock_is_ahead() {
    let (told, report, left) = bot_after_a_restart("0", "0.05", -3_000).await;
    assert!(
        told["markets"][0]["position"] == "0.05" && left.is_zero(),
        "the bot's buy of 0.05 ETH filled as the session began, stamped 3 s behind this machine's clock. The bot is told {}; its exit with flatten reported {report}; the exchange still holds {left} ETH",
        told["markets"]
    );
}

/// One order, two fills: 0.02 while KERF was closed, 0.03 as the session begins.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b20_an_order_filled_partly_while_closed_and_partly_as_the_session_begins_is_counted_whole()
{
    let (told, report, left) = bot_after_a_restart("0.02", "0.03", 0).await;
    assert!(
        told["markets"][0]["position"] == "0.05" && left.is_zero(),
        "0.02 filled while KERF was closed and 0.03 as the session began. The bot is told {}; its exit with flatten reported {report}; the exchange still holds {left} ETH",
        told["markets"]
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 14 on the pair itself: nothing of the exchange is heard, the question about the order included
// ---------------------------------------------------------------------------------------------------------------

/// The fix asks the exchange what became of the hedge (`orderStatus`). Here that question is not answered either
/// (502), for eight seconds, with the streams silent and the read of the fills failing. Until the word is there
/// the pair must send nothing in the hedge's place.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b14_a_pair_does_not_hedge_again_while_the_exchange_says_nothing_of_the_hedge_at_all() {
    use super::mock_chaos_tests::{critical_alerts, resting_where};
    use super::mock_exchange_tests::pair;
    let (mock, desk) = desk_on(&[ETH, PERP_COIN]).await;
    let spread: PairParams = from(json!({
        "leg_a": PERP_COIN, "leg_b": ETH, "long_spread": true, "usd_per_leg": 100.0, "beta": 1.0,
        "hedge_slippage_bps": 50.0, "offset_ticks": 0, "max_chase_bps": 300.0, "shield_enabled": false
    }));
    let id = desk
        .handle
        .request(ApiRequest::PairStart(spread))
        .await
        .expect("the pair starts")["id"]
        .as_u64()
        .unwrap();
    resting_where(&mock, PERP_COIN, "leg A at the best bid", |o| {
        o.is_buy && o.px == d("40.01")
    })
    .await;
    desk.state_where("leg A resting", |s| !pair(s, id)["state"].is_null())
        .await;
    pause(300).await;
    mock.fail_exchange(502, 1, true);
    mock.taker(PERP_COIN, false, "40.01", "50");
    mock.stall_streams(true);
    mock.fail_info("userFillsByTime", None, 502, 100_000);
    mock.fail_info("orderStatus", None, 502, 100_000);
    pause(8_000).await;
    let dark = (mock.position(PERP_COIN), mock.position(ETH));
    let hedges_of = |mock: &MockExchange| {
        mock.requests()
            .iter()
            .filter(|r| r.kind() == "order" && r.action["orders"][0]["a"] == mock.asset(ETH))
            .count()
    };
    let hedges_dark = hedges_of(&mock);
    mock.stall_streams(false);
    mock.heal_info();
    pause(8_000).await;
    let state = desk.state();
    let card = pair(&state, id);
    let (a, b) = (mock.position(PERP_COIN), mock.position(ETH));
    let hedges = hedges_of(&mock);
    let alerts = critical_alerts(&state);
    stop(desk).await;
    assert!(
        hedges <= 1 && (b.abs() * d("2000") - a * d("40.01")).abs() < d("8"),
        "leg A {a} HYPE (${}), leg B {b} ETH (${}) in {hedges} hedge orders ({hedges_dark} while nothing was heard, positions then {dark:?}); the pair shows leg B {} and state {}; alerts: {alerts:?}",
        a * d("40.01"),
        b.abs() * d("2000"),
        card["leg_b"]["position"],
        card["state"]
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 10: the last tenth of the minute's weight
// ---------------------------------------------------------------------------------------------------------------

/// The proof canceled one order by its client id at 91 %. Here the weight is at 97 % and the bot cancels two orders
/// in one action by their order ids, then asks for what it holds, and leaves.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b10_at_97_percent_of_the_weight_a_batch_of_cancels_by_order_id_goes_and_the_exit_closes() {
    let live = Live::start().await;
    let me = BotGrant {
        coins: vec!["ETH".into()],
        limits: Limits {
            max_day_loss_usd: 1_000.0,
            ..limits()
        },
        ..grant(141, BotMode::Live)
    };
    let long = live
        .act(&me, place(eth(true, "2100", "0.01", "Ioc", 100)))
        .await;
    assert!(status(&long).get("filled").is_some(), "{long}");
    let mut oids = Vec::new();
    for (n, px) in [(101, "1900"), (102, "1890")] {
        let rests = live.act(&me, place(eth(true, px, "0.01", "Gtc", n))).await;
        oids.push(status(&rests)["resting"]["oid"].clone());
        assert!(oids.last().unwrap().is_u64(), "{rests}");
    }
    let host = live.mock.api_url.clone();
    let cap = hl_core::client::ip_weight::cap();
    let used = hl_core::client::ip_weight::used(&host, now_ms());
    hl_core::client::ip_weight::note(&host, (cap * 97 / 100).saturating_sub(used), now_ms());
    let cancel = live
        .act(&me, json!({ "type": "cancel", "cancels": [{ "a": ASSET, "o": oids[0] }, { "a": ASSET, "o": oids[1] }] }))
        .await;
    assert!(
        live.mock.open_orders() == 0,
        "97 % of the weight is spent; two cancels by order id: {cancel}; the exchange still holds {} orders",
        live.mock.open_orders()
    );
    let began = std::time::Instant::now();
    let exit = live
        .act(&me, json!({ "type": "kerfExit", "flatten": true }))
        .await;
    assert!(
        live.mock.position("ETH").is_zero() && began.elapsed().as_secs() < 8,
        "kerfExit at 97 %: {exit} after {:?}; the exchange holds {} ETH",
        began.elapsed(),
        live.mock.position("ETH")
    );
}

// ---------------------------------------------------------------------------------------------------------------
// What part A only read: Rules
// ---------------------------------------------------------------------------------------------------------------

fn lean(core: &mut Core, coin: &str, bids_heavy: bool) {
    let mut book = synthetic_book(coin, 100.0, 5);
    let side = if bids_heavy {
        &mut book.bids
    } else {
        &mut book.asks
    };
    for level in side.iter_mut() {
        level.sz *= Decimal::from(20);
    }
    core.on_ws(WsEvent::Book(book));
}

fn fire(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, coin: &str) {
    lean(core, coin, false);
    core.on_tick();
    lean(core, coin, true);
    core.on_tick();
    pump(core, rx);
}

/// A rule's order has no price or size of the caller's: it is `usd` at the desk's price. $600 on a market at 100
/// is 6 coins, whichever side; the rule's own `Max notional` holds the second fire; and after a loss Tilt Guard's
/// size limit (about $400) holds a rule's entry of $600 as it holds a person's.
#[test]
fn b_rules_a_rules_order_is_its_dollars_at_the_desks_price_and_asks_its_cap_and_tilt_guard() {
    use hl_engines::rules::{Action as RuleAction, Match, Rule, Side as RuleSide, Trigger};
    let rule = |coin: &str, side: RuleSide, usd: f64, cap: f64| Rule {
        id: String::new(),
        name: "audit".into(),
        enabled: true,
        coin: coin.into(),
        match_: Match::All,
        triggers: vec![Trigger::ObiAbove { value: 0.3 }],
        actions: vec![RuleAction::SmartMaker {
            side,
            usd,
            offset_ticks: 0,
            stop_pct: None,
            reduce_only: false,
        }],
        cooldown_s: 0,
        max_fires_per_hour: 60,
        max_notional_usd: Some(cap),
        live: false,
    };
    for side in [RuleSide::Buy, RuleSide::Sell] {
        let (mut core, mut rx, _ui) = offline_core(4);
        let coin = core.universe.markets[2].coin.clone();
        quote(&mut core, &coin, 100.0);
        core.on_api(ApiRequest::RulesSave(Box::new(rule(
            &coin, side, 600.0, 1_000.0,
        ))))
        .unwrap();
        fire(&mut core, &mut rx, &coin);
        let tasks: Vec<(bool, Decimal)> = core
            .chases
            .values()
            .filter(|c| c.coin() == coin)
            .map(|c| {
                let s = c.snapshot();
                (s.is_buy, Decimal::from_str(&s.total_sz).unwrap_or_default())
            })
            .collect();
        assert!(
            tasks.len() == 1 && tasks[0].1 <= d("6.01") && tasks[0].1 >= d("5.9"),
            "a rule's Smart Maker of $600 on a market at 100: {tasks:?}; {}",
            core.rules_view(now_ms())["log"]
        );
        // the second fire would make $1,200 under a Max notional of $1,000
        fire(&mut core, &mut rx, &coin);
        let view = core.rules_view(now_ms());
        assert!(
            view["log"][0]["actions"][0]["ok"] == false
                && core.chases.values().filter(|c| c.coin() == coin).count() == 1,
            "the second fire: {}",
            view["log"]
        );
    }
    let (mut core, mut rx, _ui) = offline_core(4);
    let (_, cap) = revenge_limit(&mut core, &mut rx);
    let coin = core.universe.markets[2].coin.clone();
    quote(&mut core, &coin, 100.0);
    core.on_api(ApiRequest::RulesSave(Box::new(rule(
        &coin,
        RuleSide::Buy,
        600.0,
        5_000.0,
    ))))
    .unwrap();
    fire(&mut core, &mut rx, &coin);
    let view = core.rules_view(now_ms());
    let said = view["log"][0]["actions"][0].clone();
    assert!(
        said["ok"] == false
            && said["detail"]
                .as_str()
                .is_some_and(|t| t.contains("Tilt Guard"))
            && core.chases.values().all(|c| c.coin() != coin),
        "the size limit after a loss is ${cap:.2}; a rule's entry of $600: {said}"
    );
}

// ---------------------------------------------------------------------------------------------------------------
// What part A could not start: an order split over two deployers (PAPER, the product's own fixture of listings)
// ---------------------------------------------------------------------------------------------------------------

/// Three HIP-3 listings named SOAK1: xyz and io trade the same contract, km quotes it in another unit.
fn deployers() -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
) {
    let (mut core, rx, ui) = offline_core(4);
    let mut markets = core.universe.markets.clone();
    let base = markets[1].clone();
    let listing = |dex: &str, index: u32| hip3::Market {
        coin: format!("{dex}:SOAK1"),
        dex: dex.into(),
        dex_index: index,
        asset_id: 100_000 + index * 10_000 + 1,
        growth_mode: false,
        ..base.clone()
    };
    markets.push(listing("io", 2));
    markets.push(listing("km", 3));
    core.universe = Universe::from_markets(markets);
    core.rebuild_radar();
    core.on_ws(WsEvent::Book(synthetic_book("xyz:SOAK1", 17.3, 3)));
    core.on_ws(WsEvent::Book(synthetic_book("io:SOAK1", 17.3, 3)));
    core.on_ws(WsEvent::Book(synthetic_book("km:SOAK1", 173.0, 3)));
    (core, rx, ui)
}

fn split(usd: f64) -> ChaseParams {
    from(
        json!({ "coin": "xyz:SOAK1", "is_buy": true, "usd": usd, "split": true, "max_chase_bps": 2000.0,
        "shield_enabled": false, "exchange_stop": { "stop_pct": 2.0 } }),
    )
}

/// A split order of $2,000 over xyz and io. A seller sweeps both venues again and again while the books move, and
/// each venue's order is asked for again. In the end both venues together hold no more than the order's size, each
/// venue has an exchange stop for what it holds, and the listing in another unit holds nothing.
#[test]
fn b_split_an_order_split_over_two_deployers_buys_no_more_than_its_size_and_every_venue_has_its_stop(
) {
    let (mut core, mut rx, _ui) = deployers();
    let started = core.on_api(ApiRequest::ChaseStart(split(2_000.0))).unwrap();
    pump(&mut core, &mut rx);
    let id = started["id"].as_u64().unwrap() as u32;
    let total = core.routers[&id].budget();
    let held = |core: &Core| core.paper.position("xyz:SOAK1") + core.paper.position("io:SOAK1");
    let rests = |core: &Core| -> Decimal {
        core.paper
            .orders()
            .filter(|o| o.is_buy && !o.reduce_only)
            .map(|o| o.sz)
            .sum()
    };
    let mut worst = Decimal::ZERO;
    for round in 0..8u64 {
        let venue = if round % 2 == 0 {
            "io:SOAK1"
        } else {
            "xyz:SOAK1"
        };
        // a part of what rests on the venue fills, then the venue's book moves and comes back
        core.on_ws(WsEvent::Trades(vec![hl_core::ws::Trade {
            coin: venue.to_string(),
            side: "A".into(),
            px: d("17"),
            sz: Decimal::from(if round < 2 { 20 } else { 100_000 }),
            time: now_ms(),
            tid: 7_000 + round,
            users: None,
        }]));
        pump(&mut core, &mut rx);
        worst = worst.max(held(&core) + rests(&core));
        for px in [17.2, 17.3] {
            core.on_ws(WsEvent::Book(synthetic_book("xyz:SOAK1", px, 4 + round)));
            core.on_ws(WsEvent::Book(synthetic_book("io:SOAK1", px, 4 + round)));
            pump(&mut core, &mut rx);
            std::thread::sleep(Duration::from_millis(330));
            core.on_tick();
            pump(&mut core, &mut rx);
            worst = worst.max(held(&core) + rests(&core));
        }
    }
    let stops = |coin: &str| -> Decimal {
        core.paper
            .triggers()
            .filter(|t| t.coin == coin)
            .map(|t| t.sz)
            .sum()
    };
    let (xyz, io) = (
        core.paper.position("xyz:SOAK1"),
        core.paper.position("io:SOAK1"),
    );
    assert!(
        xyz + io <= total && worst <= total && xyz + io > Decimal::ZERO,
        "the order is {total} coins; xyz holds {xyz}, io {io}; the most held and resting together at any moment: {worst}"
    );
    assert!(
        stops("xyz:SOAK1") == xyz
            && stops("io:SOAK1") == io
            && core.paper.position("km:SOAK1").is_zero(),
        "xyz holds {xyz} with stops for {}, io holds {io} with stops for {}; km holds {}",
        stops("xyz:SOAK1"),
        stops("io:SOAK1"),
        core.paper.position("km:SOAK1")
    );
}

/// A split is one entry by its total: the automation cap and Tilt Guard's size limit after a loss read the whole
/// order, not a venue's share of it.
#[test]
fn b_split_the_automation_cap_and_tilt_guard_read_a_split_order_by_its_total() {
    let (mut core, mut rx, _ui) = deployers();
    let over = core.on_api(ApiRequest::Ext {
        label: "audit".into(),
        cap_usd: 500.0,
        inner: Box::new(ApiRequest::ChaseStart(split(700.0))),
        source: None,
    });
    assert!(
        over.as_ref()
            .is_err_and(|e| e.contains("above the $500.00 limit"))
            && core.routers.is_empty(),
        "a split of $700 under an automation cap of $500: {over:?}"
    );
    // a losing trade of 2 coins at 100 on the first market: nothing above about $400 after it
    use hl_engines::tilt::{TiltConfig, TiltMode};
    core.on_api(ApiRequest::TiltConfig(TiltConfig {
        mode: TiltMode::Hard,
        revenge_multiplier: Some(2.0),
        revenge_window_min: 30,
        ..TiltConfig::default()
    }))
    .unwrap();
    let a = core.universe.markets[0].coin.clone();
    quote(&mut core, &a, 100.0);
    ioc(&mut core, &mut rx, &a, true, 2);
    quote(&mut core, &a, 99.0);
    core.on_api(ApiRequest::ClosePosition {
        coin: a.clone(),
        fraction: 1.0,
        maker: false,
    })
    .unwrap();
    pump(&mut core, &mut rx);
    let view = core.on_api(ApiRequest::TiltView).unwrap();
    let cap = view["revenge"]["max_entry_usd"].as_f64().unwrap_or(0.0);
    assert!((399.0..=402.0).contains(&cap), "{view}");
    let over = core.on_api(ApiRequest::ChaseStart(split(700.0)));
    assert!(
        over.as_ref().is_err_and(|e| e.starts_with("Tilt Guard")) && core.routers.is_empty(),
        "the size limit after a loss is ${cap:.2}; a split of $700: {over:?}"
    );
    let under = core.on_api(ApiRequest::ChaseStart(split(300.0)));
    assert!(under.is_ok(), "a split of $300: {under:?}");
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 18: a close an agent proposed, confirmed after the position changed
// ---------------------------------------------------------------------------------------------------------------

fn exit_proposal(coin: &str, usd: f64, is_buy: bool) -> ProposeParams {
    ProposeParams {
        origin: Origin {
            source: ProposalSource::Mcp,
            name: "audit-agent-b".into(),
        },
        coin: coin.to_string(),
        is_buy,
        size_usd: usd,
        method: ProposalMethod::ChaseExit,
        limit_px: None,
        stop_px: None,
        reason: "audit".into(),
        ttl_s: Some(45),
        urgency: None,
    }
}

fn trade(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    coin: &str,
    is_buy: bool,
    sz: &str,
) {
    core.send_ioc(Owner::Manual, coin, is_buy, d(sz), false)
        .unwrap();
    pump(core, rx);
}

/// The proof turned a long into a short before the confirm. Here: the same on the other side (a short that became
/// a long), a position that turned and came back, one closed to nothing, and one that shrank under the card's
/// size. A confirmed close never goes out on the side the card did not say and never sells more than is held.
#[test]
fn b18_a_proposed_close_confirmed_after_the_position_changed_goes_out_as_the_card_said_or_not_at_all(
) {
    // (the position at the proposal, what happens to it before the confirm, whether the confirm may send)
    type Case = (&'static str, bool, &'static [(bool, &'static str)], bool);
    let cases: [Case; 5] = [
        ("a short that became a long", false, &[(true, "3")], false),
        (
            "a long that turned short and came back",
            true,
            &[(false, "3"), (true, "2")],
            true,
        ),
        ("a long closed to nothing", true, &[(false, "2")], false),
        ("a long that shrank to 0.3", true, &[(false, "1.7")], true),
        ("a long that grew to 5", true, &[(true, "3")], true),
    ];
    for (what, long, moves, may_send) in cases {
        let (mut core, mut rx, _ui) = offline_core(8);
        let coin = core
            .universe
            .markets
            .iter()
            .find(|m| !m.is_hip3)
            .unwrap()
            .coin
            .clone();
        quote(&mut core, &coin, 100.0);
        trade(&mut core, &mut rx, &coin, long, "2");
        // the close of a long is a SELL, of a short a BUY: $60 of it
        let answer = core
            .on_api(ApiRequest::McpProposal(McpProposalOp::Propose(
                exit_proposal(&coin, 60.0, !long),
            )))
            .unwrap();
        for (is_buy, sz) in moves {
            trade(&mut core, &mut rx, &coin, *is_buy, sz);
        }
        let before = core.paper.position(&coin);
        let confirmed = core.on_api(ApiRequest::Proposal(ProposalOp::Confirm {
            id: answer["proposal_id"].as_str().unwrap().to_string(),
            double: true,
        }));
        pump(&mut core, &mut rx);
        let orders: Vec<(bool, Decimal, bool)> = core
            .orders_view()
            .iter()
            .filter(|o| o.coin == coin)
            .map(|o| (o.is_buy, o.sz.parse().unwrap_or_default(), o.reduce_only))
            .collect();
        let card_side_is_buy = !long;
        let on_the_cards_side = orders
            .iter()
            .all(|(is_buy, _, _)| *is_buy == card_side_is_buy);
        let within = orders.iter().all(|(_, sz, reduce_only)| {
            *reduce_only && *sz <= before.abs() && *sz * d("100") <= d("60.5")
        });
        assert!(
            on_the_cards_side
                && within
                && (may_send || (orders.is_empty() && core.chases.values().all(|c| c.is_terminal())))
                && (may_send == confirmed.is_ok())
                && (!may_send || !orders.is_empty()),
            "{what}: the card said {} $60; the position at the confirm is {before}; the confirm answered {:?}; orders (buy, size, reduce-only): {orders:?}",
            if card_side_is_buy { "BUY" } else { "SELL" },
            confirmed.as_ref().map(|v| v["status"].clone())
        );
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 22 on the other side: a strategy's short whose stop the exchange refuses
// ---------------------------------------------------------------------------------------------------------------

/// The proof was a long and a fall of 3 %. Here a strategy goes short ($20, IOC) with a stop of 1 %, and the market
/// jumps 3 % before the stop is on the exchange. In the end the short is closed or it has a stop of its size.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b22_a_strategys_short_whose_stop_is_past_the_price_is_closed_or_has_its_stop() {
    use crate::script_runner::{self, Clock, EntryMode, ExitMode, StartBody, Strategies};
    use std::sync::atomic::{AtomicU64, Ordering};
    const MINUTE: u64 = 60_000;
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let strategies: Strategies = Arc::default();
    let open = now_ms() / MINUTE * MINUTE;
    let time = Arc::new(AtomicU64::new(open + 30_000));
    let clock: Clock = {
        let time = time.clone();
        Arc::new(move || time.load(Ordering::SeqCst))
    };
    let flat = |t: u64| (t, 40.0, 40.05, 39.95, 40.0, 10.0);
    let first = open - 40 * MINUTE;
    let bars: Vec<_> = (first..=open).step_by(MINUTE as usize).map(flat).collect();
    mock.set_candles(PERP_COIN, &bars);
    let body = StartBody {
        name: "audit".into(),
        source: "enter_short(close > 0)\nstop_loss_pct(1)".into(),
        coin: PERP_COIN.into(),
        interval: Interval::M1,
        inputs: Default::default(),
        limits: Some(script_runner::Limits {
            max_notional_usd: 30.0,
            max_trades_per_hour: 4,
            kill_on_drawdown_usd: 50.0,
        }),
        entry: EntryMode::Ioc,
        exit: ExitMode::Flatten,
        order_usd: Some(20.0),
        urgency: None,
    };
    let started = script_runner::start_with_clock(&strategies, desk.handle.link(""), body, clock)
        .await
        .unwrap();
    let id = started["id"].as_u64().unwrap() as u32;
    pause(5_500).await;
    let bars: Vec<_> = (first..=open + MINUTE)
        .step_by(MINUTE as usize)
        .map(flat)
        .collect();
    mock.set_candles(PERP_COIN, &bars);
    time.store(open + MINUTE + 3_000, Ordering::SeqCst);
    wait_for("the strategy's short", || {
        let held = mock.position(PERP_COIN);
        async move { (held < Decimal::ZERO).then_some(()) }
    })
    .await;
    mock.shock(PERP_COIN, "3");
    pause(6_000).await;
    let view = script_runner::views(&strategies)
        .await
        .into_iter()
        .find(|v| v.id == id)
        .unwrap();
    let held = mock.position(PERP_COIN);
    let stops: Decimal = triggers(&mock, PERP_COIN)
        .iter()
        .filter(|o| o.is_buy)
        .map(|o| o.sz)
        .sum();
    let said = format!(
        "the script's stop is 1 %; the strategy holds {held} HYPE with {stops} under a stop on the exchange (bid/ask now {:?}); status {}, actions: {:?}",
        mock.bbo(PERP_COIN),
        view.status,
        view.actions
    );
    let _ = script_runner::stop(&strategies, id, true).await;
    pause(500).await;
    stop(desk).await;
    assert!(held.is_zero() || stops == held.abs(), "{said}");
}

// ---------------------------------------------------------------------------------------------------------------
// Finding 5: a token read from the file of a pre-release build
// ---------------------------------------------------------------------------------------------------------------

/// The proof raised the leverage. Here the same token tries everything that opens: an order that fills, one that
/// rests, a trigger, a Smart Maker intent. It opens nothing in LIVE, the mark stays on it when its record is
/// written and read again, and a person's saved limits (the mark taken off) let it trade.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b05_a_token_of_a_pre_release_file_opens_nothing_in_live_until_its_limits_are_saved() {
    let old = r#"{ "id": 15, "name": "old", "mode": "live", "coins": ["ETH"], "max_order_usd": 0.0, "max_leverage": 0,
        "limits": { "max_position_usd": 500.0, "max_total_usd": 0.0, "max_day_loss_usd": 50.0, "day_loss": "cancel",
            "capital_usd": 0.0, "max_price_bps": 200.0, "max_orders_min": 120, "hours": [], "hours_end": "stay",
            "silence_s": 0, "silence": "cancel" },
        "strip_builder": false, "created_ms": 1797379200000, "world_epoch": 1, "token_sha256": "" }"#;
    let me: BotGrant = serde_json::from_str(old).expect("the file of an older build is read");
    let again: BotGrant = serde_json::from_str(&serde_json::to_string(&me).unwrap()).unwrap();
    assert!(
        me.limits.unchecked && again.limits.unchecked,
        "the mark is kept when the record is written again"
    );
    let live = Live::start().await;
    let tries = [
        (
            "an order that fills",
            place(eth(true, "2010", "0.01", "Ioc", 150)),
        ),
        (
            "an order that rests",
            place(eth(true, "1900", "0.01", "Gtc", 151)),
        ),
        (
            "a trigger",
            place(
                json!({ "a": ASSET, "b": true, "p": "2100", "s": "0.01", "r": false, "c": cloid(152),
                "t": { "trigger": { "isMarket": true, "triggerPx": "2050", "tpsl": "sl" } } }),
            ),
        ),
        (
            "an intent",
            json!({ "type": "kerfIntent", "intent": "smart_maker", "client_id": "b05", "coin": "ETH", "side": "buy", "size": "0.01" }),
        ),
    ];
    for (what, action) in tries {
        let answer = live.act(&again, action).await;
        pause(300).await;
        assert!(
            !refusal(&answer).is_empty() && live.mock.orders().is_empty() && live.mock.position("ETH").is_zero(),
            "{what} of a token with unchecked limits: {answer}; the exchange holds {} orders and {} ETH",
            live.mock.orders().len(),
            live.mock.position("ETH")
        );
    }
    let saved = BotGrant {
        limits: Limits {
            unchecked: false,
            ..me.limits.clone()
        },
        ..me
    };
    let answer = live
        .act(&saved, place(eth(true, "2010", "0.01", "Ioc", 153)))
        .await;
    assert!(
        status(&answer).get("filled").is_some(),
        "the same token with its limits saved by a person: {answer}"
    );
}
