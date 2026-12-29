// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The tasks of the automation API in the core (`core_intents.rs`): what an intent is noted with,
//! the same `client_id` being the same task, fills added up with their fees, the events on the
//! stream, PAUSE BOTS as a hold of its own, cancel by name, and a headless core that builds
//! nothing for a page nobody opened. Paper mode on an offline core: nothing leaves the process.

use super::*;
use hl_core::ws::Trade;

const CAP: f64 = 5_000.0;

fn maker(coin: &str, usd: f64) -> ChaseParams {
    ChaseParams {
        coin: coin.to_string(),
        is_buy: true,
        usd: Some(usd),
        size: None,
        offset_ticks: 0,
        max_chase_bps: 2_000.0,
        slice_usd: None,
        reduce_only: false,
        min_requote_ms: None,
        shield_enabled: Some(false),
        exchange_stop: None,
        stealth: false,
        split: false,
        zero_overfill: false,
        toxicity: None,
        urgency: None,
        join_best: false,
        from_bot: false,
        limit_px: None,
    }
}

fn twap(coin: &str, usd: f64) -> TwapParams {
    TwapParams {
        far_px: None,
        leave_rest: false,
        coin: coin.to_string(),
        is_buy: true,
        usd: Some(usd),
        size: None,
        duration_min: 2.0,
        slice_interval_s: Some(10.0),
        randomize: false,
        price_guard: None,
        mode: hl_engines::passive_twap::SliceMode::StrictPassive,
        max_spread_bps: None,
        split: false,
        offset_ticks: 0,
        max_chase_bps: 2_000.0,
        shield_enabled: Some(false),
        exchange_stop: None,
        adaptive: None,
    }
}

fn grid(coin: &str) -> LadderParams {
    LadderParams {
        coin: coin.to_string(),
        is_buy: true,
        total_usd: 300.0,
        orders: 3,
        start_bps: 10.0,
        end_bps: 300.0,
        start_px: None,
        end_px: None,
        profile: Profile::Flat,
        skew: 3.0,
        tp_bps: None,
        exchange_stop: None,
        max_total_usd: None,
        risk_usd: None,
        limit: false,
    }
}

type Rig = (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
    String,
);

/// A paper core with a live book on its first market.
fn ready() -> Rig {
    let (mut core, rx, ui) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
    (core, rx, ui, coin)
}

fn tag(client_id: &str, fingerprint: u64) -> IntentTag {
    IntentTag {
        intent: "smart_maker",
        client_id: client_id.to_string(),
        fingerprint,
        exit: None,
    }
}

fn intent(
    core: &mut Core,
    client_id: &str,
    fingerprint: u64,
    inner: ApiRequest,
    cap_usd: f64,
) -> Result<Value, String> {
    core.on_api(ApiRequest::ExtIntent {
        tag: tag(client_id, fingerprint),
        label: format!("test {client_id}"),
        cap_usd,
        inner: Box::new(inner),
        source: None,
    })
}

fn ext(core: &mut Core, inner: ApiRequest) -> Result<Value, String> {
    core.on_api(ApiRequest::Ext {
        label: "test".into(),
        cap_usd: CAP,
        inner: Box::new(inner),
        source: None,
    })
}

fn resting(core: &Core, coin: &str) -> Decimal {
    core.paper
        .orders()
        .filter(|o| o.coin == coin)
        .map(|o| o.sz)
        .sum()
}

/// A seller sweeps `coin` down to `px`: every bid of ours at or above it fills.
fn sell_through(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    coin: &str,
    px: f64,
    tid: u64,
) {
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: coin.to_string(),
        side: "A".into(),
        px: px::from_f64(px).round_dp(2),
        sz: Decimal::from(100_000),
        time: now_ms(),
        tid,
        users: None,
    }]));
    pump(core, rx);
}

/// Lets the settle windows of canceled orders pass.
fn settle(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) {
    pump(core, rx);
    std::thread::sleep(Duration::from_millis(320));
    core.on_tick();
    pump(core, rx);
}

/// Every intent event the stream carried so far, as `(event, data)`.
fn events(listener: &mut broadcast::Receiver<Arc<str>>) -> Vec<(String, Value)> {
    let mut out = Vec::new();
    while let Ok(text) = listener.try_recv() {
        let message: Value = serde_json::from_str(&text).unwrap();
        if message["type"] == "intent" {
            let data = message["data"].clone();
            out.push((data["event"].as_str().unwrap_or("").to_string(), data));
        }
    }
    out
}

fn stale(core: &mut Core, coin: &str) {
    let now = now_ms();
    core.book_rx.insert(coin.to_string(), now - 20_000);
    core.ctx_rx.remove(coin);
    core.refresh_stale(now);
}

fn view(core: &mut Core, name: &str) -> Value {
    core.on_api(ApiRequest::ExtTask {
        target: ExtRef::Intent(name.into()),
    })
    .unwrap()
}

/// Every task the API starts is noted, an intent with its names on top: what it is, the bot's id
/// for it, and the desk's own number. The old routes' tasks are listed too (the BOTS chip shows
/// them all), but they are no intents.
#[test]
fn every_task_of_the_api_is_noted_an_intent_with_its_names() {
    let (mut core, _rx, _ui, coin) = ready();
    ext(&mut core, ApiRequest::ChaseStart(maker(&coin, 100.0))).unwrap();
    let answer = intent(
        &mut core,
        "bot-1",
        7,
        ApiRequest::ChaseStart(maker(&coin, 150.0)),
        CAP,
    )
    .unwrap();
    assert_eq!(answer["client_id"], "bot-1");
    assert_eq!(answer["intent"], "smart_maker");
    assert_eq!(answer["state"], "working");
    assert!(answer["intent_id"].as_str().unwrap().starts_with("int-"));
    assert!(answer["task_id"].as_u64().is_some());
    assert_eq!(answer["side"], "buy");
    assert_eq!(answer["reduce_only"], false);

    let intents = core
        .on_api(ApiRequest::ExtTasks { intents_only: true })
        .unwrap();
    assert_eq!(intents["intents"].as_array().unwrap().len(), 1);
    let bots = core.ext_bots_view();
    let rows = bots["tasks"].as_array().unwrap();
    assert_eq!(
        rows.len(),
        2,
        "the older route's task is listed too: {bots}"
    );
    assert!(rows
        .iter()
        .any(|r| r["client_id"].is_null() && r["kind"] == "smart_maker"));
    // by the desk's id and by the bot's own
    let by_id = view(&mut core, answer["intent_id"].as_str().unwrap());
    let by_client = view(&mut core, "bot-1");
    assert_eq!(by_id["task_id"], by_client["task_id"]);
    assert_eq!(by_id["task_id"], answer["task_id"]);
    assert_eq!(
        core.on_api(ApiRequest::ExtTask {
            target: ExtRef::Intent("nobody".into())
        })
        .unwrap_err(),
        NO_SUCH_INTENT
    );
    // /state carries the same
    let state = core.on_api(ApiRequest::ExtState).unwrap();
    assert_eq!(state["bots"]["tasks"].as_array().unwrap().len(), 2);
    assert_eq!(state["bots"]["paused"], false);
}

/// The same `client_id` with the same body is the task it started, never a second one; with
/// another body it is a conflict; a refused intent is forgotten, so it can be sent again.
#[test]
fn the_same_client_id_is_the_same_task() {
    let (mut core, mut rx, _ui, coin) = ready();
    let first = intent(
        &mut core,
        "dup",
        1,
        ApiRequest::ChaseStart(maker(&coin, 100.0)),
        CAP,
    )
    .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(first["deduplicated"], Value::Null);
    let again = intent(
        &mut core,
        "dup",
        1,
        ApiRequest::ChaseStart(maker(&coin, 100.0)),
        CAP,
    )
    .unwrap();
    assert_eq!(again["deduplicated"], true);
    assert_eq!(again["task_id"], first["task_id"]);
    assert_eq!(again["intent_id"], first["intent_id"]);
    assert!(again["first_seen_ms"].as_u64().is_some());
    assert_eq!(core.chases.len(), 1, "one task, not two");
    assert_eq!(core.ext_book.tasks.len(), 1);

    let other = intent(
        &mut core,
        "dup",
        2,
        ApiRequest::ChaseStart(maker(&coin, 100.0)),
        CAP,
    )
    .unwrap_err();
    assert!(other.starts_with(CLIENT_ID_CONFLICT), "{other}");
    assert_eq!(core.chases.len(), 1);

    // refused by the extension cap: nothing started, nothing remembered, so a retry may go
    let refused = intent(
        &mut core,
        "later",
        3,
        ApiRequest::ChaseStart(maker(&coin, 400.0)),
        100.0,
    )
    .unwrap_err();
    assert!(refused.starts_with(EXT_CAP), "{refused}");
    assert_eq!(core.ext_book.tasks.len(), 1);
    let retried = intent(
        &mut core,
        "later",
        3,
        ApiRequest::ChaseStart(maker(&coin, 400.0)),
        CAP,
    )
    .unwrap();
    assert_ne!(retried["task_id"], first["task_id"]);
    assert_eq!(core.chases.len(), 2);
}

/// Fills are added up per task, with their fees, whatever the route started it; the stream
/// carries accepted, working, fill and done; the answer says what the engine last said.
#[test]
fn fills_fees_and_events_follow_the_task() {
    let (mut core, mut rx, _ui, coin) = ready();
    let mut stream = core.ext.subscribe();
    let started = intent(
        &mut core,
        "fill-1",
        1,
        ApiRequest::ChaseStart(maker(&coin, 100.0)),
        CAP,
    )
    .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(started["filled_usd"], 0.0);
    assert_eq!(started["avg_px"], Value::Null);
    let id = started["task_id"].as_u64().unwrap() as u32;
    core.ext_tick(now_ms());

    sell_through(&mut core, &mut rx, &coin, 9.9, 1);
    assert!(
        core.chases[&id].is_terminal(),
        "$100 at the touch fills whole"
    );
    core.ext_tick(now_ms());
    let done = view(&mut core, "fill-1");
    assert_eq!(done["state"], "done");
    assert!(done["finished_ms"].as_u64().is_some());
    let filled = done["filled_usd"].as_f64().unwrap();
    assert!((95.0..=105.0).contains(&filled), "{done}");
    let avg = done["avg_px"].as_f64().unwrap();
    assert!((9.9..=10.1).contains(&avg), "{done}");
    assert_eq!(done["fees"]["fills"], 1);
    assert_eq!(done["fees"]["maker_fills"], 1);
    let total = done["fees"]["total_usd"].as_f64().unwrap();
    let builder = done["fees"]["builder_usd"].as_f64().unwrap();
    let exchange = done["fees"]["exchange_usd"].as_f64().unwrap();
    assert!(
        builder > 0.0 && (total - builder - exchange).abs() < 1e-6,
        "{done}"
    );
    assert!(
        done["last_words"].as_array().is_some_and(|w| !w.is_empty()),
        "the engine's last words are there: {done}"
    );

    let seen = events(&mut stream);
    let names: Vec<&str> = seen.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(names.first().copied(), Some("accepted"), "{names:?}");
    assert!(
        names.contains(&"fill") && names.contains(&"done"),
        "{names:?}"
    );
    let (_, fill) = seen.iter().find(|(name, _)| name == "fill").unwrap();
    assert_eq!(fill["client_id"], "fill-1");
    assert_eq!(fill["liquidity"], "maker");
    assert!(fill["avg_px"].as_f64().is_some() && fill["trade_id"].is_number());
    let (_, last) = seen.last().unwrap();
    assert_eq!(last["state"], "done");
    // it stays readable once the engine is let go
    core.on_api(ApiRequest::Dismiss { id }).unwrap();
    let after = view(&mut core, "fill-1");
    assert_eq!(after["state"], "done");
    assert_eq!(after["filled_usd"], done["filled_usd"]);
}

/// A task that is not an intent is added up and listed all the same.
#[test]
fn a_task_of_the_older_routes_has_its_fills_added_up_too() {
    let (mut core, mut rx, _ui, coin) = ready();
    let mut stream = core.ext.subscribe();
    let started = ext(&mut core, ApiRequest::TwapStart(twap(&coin, 600.0))).unwrap();
    pump(&mut core, &mut rx);
    let id = started["id"].as_u64().unwrap() as u32;
    sell_through(&mut core, &mut rx, &coin, 9.9, 1);
    let row = core
        .ext_one(&ExtRef::Task(id))
        .expect("the task is listed by its number");
    assert_eq!(row["kind"], "twap");
    assert_eq!(row["client_id"], Value::Null);
    assert_eq!(row["fees"]["fills"], 1, "{row}");
    assert!(row["filled_usd"].as_f64().unwrap() > 49.0);
    assert!(
        events(&mut stream).is_empty(),
        "only intents publish intent events"
    );
}

/// PAUSE BOTS: the API's tasks stop quoting and pull their resting orders, nothing new starts,
/// closes and cancels still go; the stale-data guard cannot release the hold; RESUME puts the
/// quotes back. The desk's own tasks are not touched.
#[test]
fn pause_holds_the_apis_tasks_and_only_resume_releases_them() {
    let (mut core, mut rx, _ui, coin) = ready();
    let other = core.universe.markets[2].coin.clone();
    let mut stream = core.ext.subscribe();
    let bot = intent(
        &mut core,
        "p-1",
        1,
        ApiRequest::ChaseStart(maker(&coin, 100.0)),
        CAP,
    )
    .unwrap();
    // the desk's own order on another market (a click on the page); a book of a market nothing
    // follows is let go when a task starts, so it is given right before its own
    core.on_ws(WsEvent::Book(synthetic_book(&other, 12.0, 3)));
    core.on_api(ApiRequest::ChaseStart(maker(&other, 100.0)))
        .unwrap();
    pump(&mut core, &mut rx);
    assert!(resting(&core, &coin) > Decimal::ZERO && resting(&core, &other) > Decimal::ZERO);

    let held = core.on_api(ApiRequest::ExtPause { paused: true }).unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(
        (held["paused"].clone(), held["held"].clone()),
        (json!(true), json!(1))
    );
    assert!(core.ext_flags.is_paused());
    assert_eq!(resting(&core, &coin), Decimal::ZERO, "its quote is pulled");
    assert!(
        resting(&core, &other) > Decimal::ZERO,
        "the page's own task is not the bots'"
    );
    let paused = view(&mut core, "p-1");
    assert_eq!(paused["state"], "paused");
    assert_eq!(core.ext_bots_view()["paused"], true);
    assert_eq!(
        core.on_api(ApiRequest::ExtState).unwrap()["bots"]["paused"],
        true
    );

    // nothing new: an intent, a task of the older routes, a TWAP
    let refused = intent(
        &mut core,
        "p-2",
        2,
        ApiRequest::ChaseStart(maker(&coin, 100.0)),
        CAP,
    )
    .unwrap_err();
    assert!(refused.starts_with(BOTS_PAUSED), "{refused}");
    let refused = ext(&mut core, ApiRequest::TwapStart(twap(&coin, 600.0))).unwrap_err();
    assert!(refused.starts_with(BOTS_PAUSED), "{refused}");
    assert_eq!(core.ext_book.tasks.len(), 1, "a refusal leaves no trace");
    // the same intent again is still answered with the first answer
    assert_eq!(
        intent(
            &mut core,
            "p-1",
            1,
            ApiRequest::ChaseStart(maker(&coin, 100.0)),
            CAP
        )
        .unwrap()["deduplicated"],
        true
    );
    // what closes goes through
    ext(&mut core, ApiRequest::CancelAll).unwrap();
    settle(&mut core, &mut rx);
    core.on_api(ApiRequest::ExtPause { paused: true }).unwrap();

    // market data goes stale and comes back: the hold stays
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 4)));
    stale(&mut core, &coin);
    pump(&mut core, &mut rx);
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 5)));
    core.ctx_rx.insert(coin.clone(), now_ms());
    core.refresh_stale(now_ms());
    pump(&mut core, &mut rx);
    assert_eq!(
        resting(&core, &coin),
        Decimal::ZERO,
        "fresh data does not release PAUSE BOTS"
    );

    let seen: Vec<String> = {
        let mut names = Vec::new();
        while let Ok(text) = stream.try_recv() {
            let message: Value = serde_json::from_str(&text).unwrap();
            names.push(message["type"].as_str().unwrap_or("").to_string());
        }
        names
    };
    assert!(
        seen.iter().any(|n| n == "bots"),
        "the pause is on the stream: {seen:?}"
    );
    // pausing twice is one pause
    assert_eq!(seen.iter().filter(|n| *n == "bots").count(), 1);
    let _ = bot;
}

/// RESUME brings a held Smart Maker back to the book, and a TWAP's clock runs again; a ladder
/// cannot be put back, so the pause pulls it and says so.
#[test]
fn resume_brings_the_quotes_back_and_a_ladder_is_pulled() {
    let (mut core, mut rx, _ui, coin) = ready();
    let ladder_coin = core.universe.markets[2].coin.clone();
    let maker_task = intent(
        &mut core,
        "r-1",
        1,
        ApiRequest::ChaseStart(maker(&coin, 100.0)),
        CAP,
    )
    .unwrap();
    let twap_task = ext(&mut core, ApiRequest::TwapStart(twap(&coin, 600.0))).unwrap();
    core.on_ws(WsEvent::Book(synthetic_book(&ladder_coin, 12.0, 3)));
    let grid_task = ext(&mut core, ApiRequest::LadderStart(grid(&ladder_coin))).unwrap();
    pump(&mut core, &mut rx);
    assert!(resting(&core, &coin) > Decimal::ZERO);
    assert!(resting(&core, &ladder_coin) > Decimal::ZERO);

    let held = core.on_api(ApiRequest::ExtPause { paused: true }).unwrap();
    settle(&mut core, &mut rx);
    assert_eq!(held["held"], 3);
    assert_eq!(held["pulled_ladders"], 1);
    assert_eq!(resting(&core, &coin), Decimal::ZERO);
    assert_eq!(
        resting(&core, &ladder_coin),
        Decimal::ZERO,
        "the ladder's entries are pulled"
    );
    let twap_id = twap_task["id"].as_u64().unwrap() as u32;
    assert_eq!(core.twaps[&twap_id].snapshot().phase, "paused");

    core.on_api(ApiRequest::ExtPause { paused: false }).unwrap();
    settle(&mut core, &mut rx);
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 6)));
    pump(&mut core, &mut rx);
    assert!(resting(&core, &coin) > Decimal::ZERO, "the quotes are back");
    assert_eq!(view(&mut core, "r-1")["state"], "working");
    assert_ne!(core.twaps[&twap_id].snapshot().phase, "paused");
    assert_eq!(
        resting(&core, &ladder_coin),
        Decimal::ZERO,
        "a pulled ladder stays pulled"
    );
    core.ext_tick(now_ms());
    let rows = core.ext_bots_view();
    let ladder_row = rows["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["task_id"] == grid_task["id"])
        .unwrap()
        .clone();
    assert_eq!(ladder_row["state"], "canceled", "{ladder_row}");
    assert!(ladder_row["reason"]
        .as_str()
        .unwrap()
        .contains("PAUSE BOTS"));
    assert_eq!(maker_task["state"], "working");
    // the API takes intents again
    assert!(intent(
        &mut core,
        "r-2",
        2,
        ApiRequest::ChaseStart(maker(&coin, 100.0)),
        CAP
    )
    .is_ok());
}

/// Cancel by the desk's id, by `client_id` and by the task's number; a second cancel is the
/// same answer; a name nobody has is "no such intent".
#[test]
fn cancel_by_name_pulls_the_resting_orders() {
    let (mut core, mut rx, _ui, coin) = ready();
    intent(
        &mut core,
        "c-1",
        1,
        ApiRequest::ChaseStart(maker(&coin, 100.0)),
        CAP,
    )
    .unwrap();
    pump(&mut core, &mut rx);
    assert!(resting(&core, &coin) > Decimal::ZERO);
    let answer = core
        .on_api(ApiRequest::ExtCancel {
            target: ExtRef::Intent("c-1".into()),
        })
        .unwrap();
    assert_eq!(answer["cancel_requested"], true);
    settle(&mut core, &mut rx);
    assert_eq!(resting(&core, &coin), Decimal::ZERO);
    core.ext_tick(now_ms());
    let ended = view(&mut core, "c-1");
    assert_eq!(ended["state"], "canceled");
    let again = core
        .on_api(ApiRequest::ExtCancel {
            target: ExtRef::Intent("c-1".into()),
        })
        .unwrap();
    assert_eq!(again["state"], "canceled");
    assert_eq!(again["cancel_requested"], false);
    assert_eq!(
        core.on_api(ApiRequest::ExtCancel {
            target: ExtRef::Intent("missing".into())
        })
        .unwrap_err(),
        NO_SUCH_INTENT
    );
    // by the task's number, the way the chip does it
    let second = intent(
        &mut core,
        "c-2",
        2,
        ApiRequest::ChaseStart(maker(&coin, 100.0)),
        CAP,
    )
    .unwrap();
    pump(&mut core, &mut rx);
    let number = second["task_id"].as_u64().unwrap() as u32;
    core.on_api(ApiRequest::ExtCancel {
        target: ExtRef::Task(number),
    })
    .unwrap();
    settle(&mut core, &mut rx);
    assert_eq!(resting(&core, &coin), Decimal::ZERO);
}

/// An exit: reduce-only, passive, sized by the position; the intent is noted as a chase exit.
#[test]
fn a_chase_exit_intent_closes_what_the_position_says() {
    let (mut core, mut rx, _ui, coin) = ready();
    // a position to close: a buy that fills
    ext(&mut core, ApiRequest::ChaseStart(maker(&coin, 500.0))).unwrap();
    pump(&mut core, &mut rx);
    sell_through(&mut core, &mut rx, &coin, 9.9, 1);
    let held = core
        .on_api(ApiRequest::ExtPosition { coin: coin.clone() })
        .unwrap();
    assert!(held["size"].as_f64().unwrap() > 40.0, "{held}");
    assert!(held["mid"].as_f64().unwrap() > 0.0);
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 8)));
    let tag = IntentTag {
        intent: "chase_exit",
        client_id: "x-1".into(),
        fingerprint: 1,
        exit: None,
    };
    let answer = core
        .on_api(ApiRequest::ExtIntent {
            tag,
            label: "exit".into(),
            cap_usd: CAP,
            inner: Box::new(ApiRequest::ChaseExit(ChaseExitParams {
                coin: coin.clone(),
                fraction: 0.5,
                max_chase_bps: Some(100.0),
            })),
            source: None,
        })
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(answer["kind"], "chase_exit");
    assert_eq!(answer["side"], "sell");
    assert_eq!(answer["reduce_only"], true);
    let order = core
        .paper
        .orders()
        .find(|o| o.coin == coin)
        .cloned()
        .unwrap();
    assert!(!order.is_buy && order.reduce_only, "{order:?}");
    // nothing to exit on a market with no position
    let other = core.universe.markets[2].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&other, 12.0, 3)));
    let refused = core
        .on_api(ApiRequest::ExtIntent {
            tag: IntentTag {
                intent: "chase_exit",
                client_id: "x-2".into(),
                fingerprint: 2,
                exit: None,
            },
            label: "exit".into(),
            cap_usd: CAP,
            inner: Box::new(ApiRequest::ChaseExit(ChaseExitParams {
                coin: other,
                fraction: 1.0,
                max_chase_bps: None,
            })),
            source: None,
        })
        .unwrap_err();
    assert!(refused.contains("no position"), "{refused}");
}

/// 1.2.2 (the live run of 2026-12-08): a `chase_exit` intent that filled kept `exits` at zero
/// fills, although its fill is an exit and the exchange listed it. Every fill of a Chase Exit
/// closes: `exits` carries them, the `fill` event says `exit`, and `filled_usd` / `avg_px` /
/// `fees` still say what the intent did.
#[test]
fn a_chase_exit_intent_counts_its_fills_as_exits() {
    let (mut core, mut rx, _ui, coin) = ready();
    let mut stream = core.ext.subscribe();
    // a position to close: a buy that fills
    ext(&mut core, ApiRequest::ChaseStart(maker(&coin, 500.0))).unwrap();
    pump(&mut core, &mut rx);
    sell_through(&mut core, &mut rx, &coin, 9.9, 1);
    let held = core.paper.position(&coin);
    assert!(held > Decimal::from(40), "{held}");
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 8)));
    let answer = core
        .on_api(ApiRequest::ExtIntent {
            tag: IntentTag {
                intent: "chase_exit",
                client_id: "x-9".into(),
                fingerprint: 9,
                exit: None,
            },
            label: "exit".into(),
            cap_usd: CAP,
            inner: Box::new(ApiRequest::ChaseExit(ChaseExitParams {
                coin: coin.clone(),
                fraction: 1.0,
                max_chase_bps: Some(100.0),
            })),
            source: None,
        })
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(answer["exits"]["fills"], 0, "nothing filled yet: {answer}");
    let _ = events(&mut stream);

    // a buyer lifts the offer: the exit fills
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: coin.clone(),
        side: "B".into(),
        px: px::from_f64(10.5).round_dp(2),
        sz: Decimal::from(100_000),
        time: now_ms(),
        tid: 2,
        users: None,
    }]));
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.position(&coin), Decimal::ZERO, "closed");

    let after = view(&mut core, "x-9");
    let exits = &after["exits"];
    let fills = exits["fills"].as_u64().unwrap();
    assert!(fills >= 1, "the exit's fills are exits: {after}");
    assert_eq!(exits["fills"], after["fees"]["fills"], "{after}");
    let closed = exits["sz"].as_f64().unwrap();
    assert!((closed - to_f64(held)).abs() < 1e-9, "{closed} of {held}");
    let px = exits["avg_px"].as_f64().expect("an average exit price");
    assert!((9.9..10.2).contains(&px), "{px}");
    // the intent's own progress says the same fills
    assert_eq!(after["avg_px"], exits["avg_px"]);
    assert!(after["filled_usd"].as_f64().unwrap() > 400.0, "{after}");
    assert_eq!(after["reduce_only"], true);
    // on the stream every fill of it is an exit
    let filled: Vec<Value> = events(&mut stream)
        .into_iter()
        .filter(|(event, _)| event == "fill")
        .map(|(_, data)| data)
        .collect();
    assert_eq!(filled.len() as u64, fills, "{filled:?}");
    assert!(filled.iter().all(|data| data["exit"] == true), "{filled:?}");

    // an entry's fills are still no exits
    let entry = intent(
        &mut core,
        "in-1",
        11,
        ApiRequest::ChaseStart(maker(&coin, 200.0)),
        CAP,
    )
    .unwrap();
    assert_eq!(entry["intent"], "smart_maker");
    pump(&mut core, &mut rx);
    sell_through(&mut core, &mut rx, &coin, 9.9, 3);
    let entry = view(&mut core, "in-1");
    assert!(entry["fees"]["fills"].as_u64().unwrap() >= 1, "{entry}");
    assert_eq!(entry["exits"]["fills"], 0, "{entry}");
    assert_eq!(entry["exits"]["avg_px"], Value::Null);
}

/// The desk's refusals reach an intent as they reach a click: stale data and the $10 minimum.
#[test]
fn an_intent_meets_the_desks_own_checks() {
    let (mut core, mut rx, _ui, coin) = ready();
    let small = intent(
        &mut core,
        "s-1",
        1,
        ApiRequest::ChaseStart(maker(&coin, 4.0)),
        CAP,
    )
    .unwrap_err();
    assert!(small.contains("$10"), "{small}");
    stale(&mut core, &coin);
    pump(&mut core, &mut rx);
    let refused = intent(
        &mut core,
        "s-2",
        2,
        ApiRequest::ChaseStart(maker(&coin, 100.0)),
        CAP,
    )
    .unwrap_err();
    assert!(
        refused.to_lowercase().contains("stale") || refused.contains("market data"),
        "{refused}"
    );
    assert!(core.ext_book.tasks.is_empty());
}

/// A headless core builds nothing for a page nobody opened, and gives a page that attaches the
/// whole picture again.
#[test]
fn a_headless_core_is_quiet_until_a_page_attaches() {
    let (mut core, mut rx, ui, coin) = ready();
    assert!(
        core.page_attached(),
        "a desk that shows something always counts as attached"
    );
    let selected = core.selected.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&selected, 17.3, 3)));
    core.quiet = true;
    assert!(core.page_attached(), "the page's receiver is there");
    drop(ui);
    assert!(!core.page_attached());
    // a working task, a long run of ticks: no page message is built or kept
    ext(&mut core, ApiRequest::ChaseStart(maker(&coin, 100.0))).unwrap();
    pump(&mut core, &mut rx);
    core.state_dirty = true;
    core.markets_dirty = true;
    core.last_state_ms = 0;
    core.on_tick();
    assert!(core.ext_book.pushed.is_none(), "no bots message was built");
    assert_eq!(core.ui.receiver_count(), 0);

    // a page attaches: it subscribes, and asks for the static payloads
    let mut page = core.ui.subscribe();
    assert!(core.page_attached());
    core.on_api(ApiRequest::Resync).unwrap();
    core.last_state_ms = 0;
    core.state_dirty = true;
    core.on_tick();
    let mut seen = Vec::new();
    while let Ok(text) = page.try_recv() {
        let message: Value = serde_json::from_str(&text).unwrap();
        seen.push(message["t"].as_str().unwrap_or("").to_string());
    }
    for kind in ["hello", "markets", "book", "state", "bots"] {
        assert!(
            seen.iter().any(|k| k == kind),
            "{kind} missing from {seen:?}"
        );
    }
    // and the BOTS message has the task the engine runs
    core.ext_book.pushed = None;
    core.ext_bots_push(true);
    let mut bots = None;
    while let Ok(text) = page.try_recv() {
        let message: Value = serde_json::from_str(&text).unwrap();
        if message["t"] == "bots" {
            bots = Some(message);
        }
    }
    let bots = bots.expect("a bots message");
    assert_eq!(bots["tasks"].as_array().map(Vec::len), Some(1));
    // unchanged: not sent again
    core.ext_bots_push(false);
    assert!(page.try_recv().is_err());
}

/// KERF's fee on a Smart Maker: none on a person's order, the market's rate on a bot's task. The
/// task accounts with what its orders carry on the wire.
#[test]
fn kerf_charges_the_smart_maker_of_a_bot_and_not_of_a_person() {
    let (mut core, _rx, _ui, coin) = ready();
    core.builder = hl_core::builder::BuilderConfig::new(Address([7; 20]));
    let by_hand = core
        .on_api(ApiRequest::ChaseStart(maker(&coin, 100.0)))
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    let by_bot = intent(
        &mut core,
        "fee",
        1,
        ApiRequest::ChaseStart(maker(&coin, 100.0)),
        CAP,
    )
    .unwrap()["task_id"]
        .as_u64()
        .unwrap() as u32;
    let sent = |core: &Core, id: u32| {
        let chase = &core.chases[&id];
        let cmd = ExecCmd::Place {
            req_id: 1,
            coin: coin.clone(),
            asset: 0,
            is_buy: true,
            px: Decimal::from(100),
            sz: Decimal::ONE,
            tif: Tif::Alo,
            reduce_only: false,
            cloid: make_cloid(id, 0, 9),
        };
        let field = match core.build_action(Owner::Chase(id), &cmd).unwrap() {
            hl_core::actions::Action::Order { builder, .. } => builder.map(|b| b.f),
            other => panic!("{other:?}"),
        };
        (field, chase.config().fee.rate())
    };
    assert_eq!(sent(&core, by_hand), (None, 0.0));
    let (field, rate) = sent(&core, by_bot);
    let tenths = core.fee_stamp(&coin).tenths_bps();
    assert_eq!(field, Some(tenths));
    assert!((rate - f64::from(tenths) / 100_000.0).abs() < 1e-12);
    // what takes carries none, a bot's too; and a request cannot name itself a bot's
    let body: ChaseParams = serde_json::from_value(serde_json::json!({
        "coin": coin, "is_buy": true, "usd": 100.0, "from_bot": true
    }))
    .unwrap();
    assert!(!body.from_bot && !body.join_best);
}
