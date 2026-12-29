// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Second reading of "nothing outside ends the program" (T-167): the doors `bot_requests_fuzz` does not open.
//!
//! * a LIVE desk whose exchange spoils its own answers and frames, over HTTP and both kinds of its sockets
//! * the bots' WebSocket, with an exchange behind it that sends frames of no sense
//! * a desk started again on files somebody spoiled
//!
//! The release build stops at a panic wherever it happens, so a panic in ANY task of these runs is a failure: they
//! run on threads of their own name, and a hook keeps what those threads say. One seed again: `KERF_FUZZ_SEED=17`;
//! more of them: `KERF_FUZZ_SEEDS=50`.

use super::mock_chaos_tests::{maker, ready, until};
use super::mock_exchange_tests::LiveDesk;
use super::*;
use crate::api::Shared;
use crate::bots::{BotGrant, BotMode};
use crate::mock_exchange::MockExchange;
use axum::extract::ws::Message as Served;
use axum::response::IntoResponse;
use futures_util::{SinkExt, StreamExt};
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Mutex, Once, PoisonError};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as Said;

const THREADS: &str = "panics-review";
const COINS: [&str; 2] = ["ETH", "HYPE"];

fn heard() -> &'static Mutex<Vec<String>> {
    static HEARD: Mutex<Vec<String>> = Mutex::new(Vec::new());
    &HEARD
}

/// Runs `work` on threads of our own and gives every panic of any task on them.
fn panics_of<F: std::future::Future<Output = ()>>(work: F) -> Vec<String> {
    static HOOK: Once = Once::new();
    static ONE: Mutex<()> = Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(PoisonError::into_inner);
    HOOK.call_once(|| {
        let before = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let thread = std::thread::current();
            if thread.name() == Some(THREADS) {
                let mut heard = heard().lock().unwrap_or_else(PoisonError::into_inner);
                heard.push(info.to_string());
            }
            before(info);
        }));
    });
    let heard = || std::mem::take(&mut *heard().lock().unwrap_or_else(PoisonError::into_inner));
    heard();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .thread_name(THREADS)
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(work);
    runtime.shutdown_timeout(Duration::from_secs(5));
    heard()
}

fn seeds() -> std::ops::Range<u64> {
    let set = |name: &str| std::env::var(name).ok().and_then(|v| v.parse::<u64>().ok());
    match set("KERF_FUZZ_SEED") {
        Some(seed) => seed..seed + 1,
        None => 0..set("KERF_FUZZ_SEEDS").unwrap_or(1),
    }
}

// ---- what is spoiled ---------------------------------------------------------------------

/// A number written as the exchange writes one, at the ends of what the desk lets in and beyond them.
const NUMBERS: [&str; 20] = [
    "9999999999999",
    "10000000000000",
    "-9999999999999",
    "-10000000000000",
    "10000000000001",
    "999999999999.99999999",
    "0.0000000000001",
    "0.0000000000000000000000000001",
    "-0.0000000000000000000000000001",
    "0",
    "0.0",
    "-0",
    "-1",
    "1",
    "79228162514264337593543950335",
    "-79228162514264337593543950335",
    "1e13",
    "1e-28",
    "NaN",
    "1e400",
];

fn any(rng: &mut StdRng) -> Value {
    match rng.gen_range(0..14) {
        0 => Value::Null,
        1 => json!([]),
        2 => json!({}),
        3 => json!(""),
        4 => json!("\u{0}\u{202e}é😀".repeat(rng.gen_range(1..20))),
        5 => json!(true),
        6 => json!(u64::MAX),
        7 => json!(i64::MIN),
        8 => json!(1e300),
        9 => json!([null]),
        10 => json!([[], []]),
        11 => json!({ "coin": null }),
        12 => json!(now_ms() + 86_400_000 * 400),
        _ => json!(NUMBERS[rng.gen_range(0..NUMBERS.len())]),
    }
}

/// Spoils `value`: `percent` of its leaves. Most stay what they are (a number a number, a time a time), so that the
/// desk takes the answer and counts with it; a few become something else, or a list or an object comes short.
fn spoil(rng: &mut StdRng, value: &mut Value, percent: u32) {
    if rng.gen_range(0..1_000) < percent {
        *value = any(rng);
        return;
    }
    match value {
        Value::Array(items) => {
            for item in items.iter_mut() {
                spoil(rng, item, percent);
            }
            if !items.is_empty() && rng.gen_range(0..400) < percent {
                match rng.gen_range(0..3) {
                    0 => items.clear(),
                    1 => drop(items.pop()),
                    _ => items.push(items[0].clone()),
                }
            }
        }
        Value::Object(map) => {
            for item in map.values_mut() {
                spoil(rng, item, percent);
            }
            if !map.is_empty() && rng.gen_range(0..800) < percent {
                let key = map.keys().nth(rng.gen_range(0..map.len())).cloned();
                map.remove(&key.unwrap());
            }
        }
        Value::String(text) if rng.gen_range(0..100) < percent => {
            if text.parse::<f64>().is_ok() {
                *text = NUMBERS[rng.gen_range(0..NUMBERS.len())].to_string();
            }
        }
        Value::Number(n) if rng.gen_range(0..200) < percent => {
            let was = n.as_u64().unwrap_or(0);
            *value = match rng.gen_range(0..7) {
                0 => json!(0),
                1 => json!(u64::MAX),
                2 => json!(was.wrapping_add(1)),
                3 => json!(was / 2),
                4 => json!(u32::MAX),
                5 => json!(i64::MAX),
                _ => json!(-1),
            };
        }
        _ => {}
    }
}

// ---- the exchange that lies ----------------------------------------------------------------

struct Liar {
    api: String,
    ws: String,
    percent: AtomicU32,
    told: AtomicU64,
    /// ends the sockets that are open: the desk opens them anew and is given every book again
    cut: tokio::sync::Notify,
    /// every bid of a book is this price
    bid: Mutex<Option<&'static str>>,
    rng: Mutex<StdRng>,
}

impl Liar {
    /// Every socket opens anew: whoever listens is given the books again.
    async fn cut(&self) {
        for _ in 0..3 {
            self.cut.notify_waiters();
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// `text` with every bid of a book at the price of `bid`.
    fn with_bid(&self, text: &str) -> Option<String> {
        let bid = (*self.bid.lock().unwrap_or_else(PoisonError::into_inner))?;
        let mut value: Value = serde_json::from_str(text).ok()?;
        let channel = value["channel"].as_str().unwrap_or("").to_string();
        match channel.as_str() {
            "l2" => return Some(json!({ "channel": "pong" }).to_string()),
            "bbo" => *value.pointer_mut("/data/bbo/0/px")? = json!(bid),
            "l2Book" => {
                let bids = value.pointer_mut("/data/levels/0")?.as_array_mut()?;
                bids.truncate(1);
                bids.first_mut()?["px"] = json!(bid);
            }
            _ => value
                .pointer_mut("/levels/0/0")
                .map(|l| l["px"] = json!(bid))?,
        }
        Some(value.to_string())
    }

    fn text(&self, text: &str) -> String {
        if let Some(text) = self.with_bid(text) {
            return text;
        }
        let percent = self.percent.load(Ordering::SeqCst);
        if percent == 0 {
            return text.to_string();
        }
        let mut rng = self.rng.lock().unwrap_or_else(PoisonError::into_inner);
        // half of what it says is as it should be: a desk that hears only nonsense does nothing
        if rng.gen_range(0..2) == 0 {
            return text.to_string();
        }
        self.told.fetch_add(1, Ordering::SeqCst);
        match serde_json::from_str::<Value>(text) {
            Ok(mut value) => {
                spoil(&mut rng, &mut value, percent);
                value.to_string()
            }
            Err(_) => text.to_string(),
        }
    }
}

/// Puts a server between `mock` and whoever is told its address from now on: it passes every request on and spoils
/// what comes back while `percent` is not 0.
async fn liar(mock: &mut MockExchange, seed: u64) -> Arc<Liar> {
    let liar = Arc::new(Liar {
        api: mock.api_url.clone(),
        ws: mock.ws_url.clone(),
        percent: AtomicU32::new(0),
        told: AtomicU64::new(0),
        cut: tokio::sync::Notify::new(),
        bid: Mutex::new(None),
        rng: Mutex::new(StdRng::seed_from_u64(seed ^ 0x006c_6961_7200)),
    });
    let http = reqwest::Client::new();
    let of_http = liar.clone();
    let passed = move |uri: axum::http::Uri, body: String| {
        let (liar, http) = (of_http.clone(), http.clone());
        async move {
            let sent = http
                .post(format!("{}{}", liar.api, uri.path()))
                .header("content-type", "application/json")
                .body(body);
            let Ok(answer) = sent.send().await else {
                return axum::http::StatusCode::BAD_GATEWAY.into_response();
            };
            let status = axum::http::StatusCode::from_u16(answer.status().as_u16()).unwrap();
            let text = liar.text(&answer.text().await.unwrap_or_default());
            (status, [("content-type", "application/json")], text).into_response()
        }
    };
    let of_ws = liar.clone();
    let socket = move |upgrade: axum::extract::WebSocketUpgrade| {
        let liar = of_ws.clone();
        async move {
            upgrade.on_upgrade(move |ours| async move {
                let Ok((theirs, _)) = tokio_tungstenite::connect_async(liar.ws.as_str()).await
                else {
                    return;
                };
                let (mut out, mut back) = ours.split();
                let (mut far, mut near) = theirs.split();
                loop {
                    tokio::select! {
                        _ = liar.cut.notified() => break,
                        asked = back.next() => match asked {
                            Some(Ok(Served::Text(t))) => {
                                if far.send(Said::Text(t)).await.is_err() { break; }
                            }
                            Some(Ok(_)) => {}
                            _ => break,
                        },
                        told = near.next() => match told {
                            Some(Ok(Said::Text(t))) => {
                                if out.send(Served::Text(liar.text(&t))).await.is_err() { break; }
                            }
                            Some(Ok(_)) => {}
                            _ => break,
                        },
                    }
                }
            })
        }
    };
    let app = axum::Router::new()
        .route("/ws", axum::routing::get(socket))
        .fallback(axum::routing::any(passed));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });
    mock.api_url = format!("http://{at}");
    mock.ws_url = format!("ws://{at}/ws");
    liar
}

fn read<T: serde::de::DeserializeOwned>(value: Value) -> T {
    let shown = value.to_string();
    serde_json::from_value(value).unwrap_or_else(|e| panic!("{shown}: {e}"))
}

fn live_bot() -> BotGrant {
    let (id, name) = (1, "review".to_string());
    let limits = crate::bot_wall::Limits {
        max_position_usd: 1e9,
        max_day_loss_usd: 1e9,
        max_price_bps: 0.0,
        max_orders_min: 0,
        ..Default::default()
    };
    BotGrant {
        id,
        name,
        mode: BotMode::Live,
        coins: vec!["ETH".into()],
        max_order_usd: 1_000.0,
        max_leverage: 0,
        limits,
        strip_builder: false,
        created_ms: 1,
        world_epoch: 0,
        tape: None,
        chaos: false,
        ack_host_risk: false,
        run_in: false,
        latency: Default::default(),
        token_sha256: String::new(),
        checklist_from_ms: 0,
        kept: Default::default(),
    }
}

/// One request of a person or a bot: every engine of the desk is started this way.
fn work(rng: &mut StdRng) -> ApiRequest {
    let coin = COINS[rng.gen_range(0..2)].to_string();
    let is_buy = rng.gen_range(0..2) == 0;
    let px = if coin == "ETH" { 2_000.0 } else { 50.0 };
    let side = if is_buy { 0.97 } else { 1.03 };
    let stop = json!({ "stop_pct": 3.0, "tp_pct": 4.0 });
    match rng.gen_range(0..24) {
        0..=2 => ApiRequest::ChaseStart(maker(&coin, is_buy, 60.0 / px)),
        3 => ApiRequest::TwapStart(read(
            json!({ "coin": coin, "is_buy": is_buy, "usd": 200.0, "size": null,
            "duration_min": 1.0, "slice_interval_s": 2.0, "price_guard": null, "max_spread_bps": null,
            "shield_enabled": false, "exchange_stop": stop }),
        )),
        4 => ApiRequest::LadderStart(read(
            json!({ "coin": coin, "is_buy": is_buy, "total_usd": 200.0, "orders": 4,
            "start_bps": 20.0, "end_bps": 200.0, "start_px": null, "end_px": null, "profile": "linear",
            "tp_bps": 50.0, "exchange_stop": stop }),
        )),
        5 => ApiRequest::IcebergStart(read(
            json!({ "coin": coin, "is_buy": is_buy, "px": (px * side).round(),
            "total_sz": 200.0 / px, "display_sz": 40.0 / px }),
        )),
        6 => ApiRequest::EntryStart(read(
            json!({ "coin": coin, "is_buy": is_buy, "level": (px * side).round(),
            "usd": 50.0, "exchange_stop": stop }),
        )),
        7 => ApiRequest::PairStart(read(
            json!({ "leg_a": "ETH", "leg_b": "HYPE", "long_spread": is_buy,
            "usd_per_leg": 60.0, "tp_pct": 1.0, "sl_pct": 1.0, "slice_usd": null, "close_mode": null,
            "shield_enabled": false }),
        )),
        8..=10 => {
            ApiRequest::MarketOrder(read(json!({ "coin": coin, "is_buy": is_buy, "usd": 60.0 })))
        }
        11 => ApiRequest::Protect {
            coin,
            cfg: Some(read(
                json!({ "mode": "trail", "activate_pct": 0.1, "trail_pct": 0.1, "min_step_bps": 5.0 }),
            )),
        },
        12 => ApiRequest::Protect {
            coin,
            cfg: Some(read(
                json!({ "mode": "auto_be", "trigger_pct": 0.05, "offset_bps": 1.0 }),
            )),
        },
        13 => ApiRequest::PositionStop {
            coin,
            cfg: read(json!({ "stop_pct": 5.0, "tp_ladder": [] })),
        },
        14 => ApiRequest::Reverse(read(
            json!({ "coin": coin, "slippage_bps": 50.0, "keep_stop": true }),
        )),
        15 => ApiRequest::CancelAll,
        16 if rng.gen_range(0..6) == 0 => ApiRequest::FlattenAll { sell_spot: None },
        17 => ApiRequest::Impact {
            coin,
            is_buy,
            usd: 20.0,
        },
        n => {
            let action = match n {
                18 => json!({ "type": "order", "grouping": "na", "orders": [{ "a": 1, "b": is_buy,
                    "p": (px * side).round().to_string(), "s": "0.02", "r": false,
                    "t": { "limit": { "tif": "Gtc" } } }] }),
                19 => json!({ "type": "order", "grouping": "na", "orders": [{ "a": 1, "b": is_buy,
                    "p": if is_buy { "2200" } else { "1800" }, "s": "0.02", "r": false,
                    "t": { "limit": { "tif": "Ioc" } } }] }),
                20 => json!({ "type": "kerfExit", "flatten": true }),
                21 => json!({ "type": "kerfStop", "a": 1, "coin": "ETH", "sl_pct": 2.0 }),
                _ => {
                    let kinds = [
                        "openOrders",
                        "clearinghouseState",
                        "kerfState",
                        "userFills",
                        "frontendOpenOrders",
                    ];
                    let kind = kinds[rng.gen_range(0..kinds.len())];
                    return ApiRequest::BotInfo {
                        grant: live_bot(),
                        body: json!({ "type": kind, "user": "0x0000000000000000000000000000000000000001" }),
                    };
                }
            };
            ApiRequest::BotAction {
                grant: live_bot(),
                action,
                cap_usd: 1_000.0,
                request: None,
            }
        }
    }
}

/// How long the exchange lies in one seed.
const LIES: Duration = Duration::from_secs(12);

async fn a_liar_and_a_live_desk(seed: u64) {
    let mut rng = StdRng::seed_from_u64(seed);
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mut mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let liar = liar(&mut mock, seed).await;
    let mut desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, &COINS).await;
    liar.percent
        .store([1, 4, 12][seed as usize % 3], Ordering::SeqCst);
    let until = Instant::now() + LIES;
    let (mut asked, mut taken) = (0, 0);
    let mut why: HashMap<String, u32> = HashMap::new();
    while Instant::now() < until && !desk.handle.tx.is_closed() {
        let request = desk.handle.request(work(&mut rng));
        asked += 1;
        match tokio::time::timeout(Duration::from_millis(1_500), request).await {
            Ok(Ok(_)) => taken += 1,
            Ok(Err(e)) => *why.entry(e.chars().take(60).collect()).or_default() += 1,
            Err(_) => {}
        }
        tokio::time::sleep(Duration::from_millis(rng.gen_range(5..80))).await;
    }
    let mut why: Vec<_> = why.into_iter().collect();
    why.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
    why.truncate(4);
    println!(
        "seed {seed}: {asked} requests ({taken} taken), {} answers and frames spoiled, {} fills; {why:?}",
        liar.told.load(Ordering::SeqCst),
        mock.fills().len()
    );
    assert!(!desk.handle.tx.is_closed(), "the core has ended");
    assert!(taken > 0, "the desk did nothing in this run");
    // the exchange tells the truth again: FLATTEN ALL closes what is open
    // (the mock sends a book only when it changes, the exchange every half a second: a new socket has it at once)
    liar.percent.store(0, Ordering::SeqCst);
    liar.cut().await;
    tokio::time::sleep(Duration::from_secs(12)).await;
    let open = || (mock.perp_positions(), mock.open_orders());
    let had = open();
    let (until, mut said) = (Instant::now() + Duration::from_secs(60), String::new());
    while Instant::now() < until && open() != (Default::default(), 0) {
        let request = desk
            .handle
            .request(ApiRequest::FlattenAll { sell_spot: None });
        said = match tokio::time::timeout(Duration::from_secs(10), request).await {
            Ok(answer) => format!("{answer:?}").chars().take(300).collect(),
            Err(_) => "no answer in 10 s".into(),
        };
        tokio::time::sleep(Duration::from_secs(6)).await;
    }
    println!(
        "seed {seed}: open before FLATTEN ALL {had:?}, after {:?}; {said}",
        open()
    );
    let alerts = desk.state()["alerts"].clone();
    let words = |alert: &Value| alert["message"].as_str().unwrap_or("").to_string();
    let alerts: Vec<String> = alerts
        .as_array()
        .map_or(Vec::new(), |list| list.iter().take(8).map(words).collect());
    assert_eq!(
        open(),
        (Default::default(), 0),
        "seed {seed}: {said}; {alerts:#?}"
    );
    desk.handle.shutdown().await;
    let _ = std::fs::remove_dir_all(&desk.dir);
}

/// The exchange's own answers and frames (prices, sizes, times, lists cut short, other kinds of value) while a LIVE
/// desk runs every engine: no task of the program may panic, whatever they say.
#[test]
#[ignore = "long: about 35 s a seed; run it by name, KERF_FUZZ_SEED and KERF_FUZZ_SEEDS choose the seeds"]
fn fuzz_a_live_desk_outlives_an_exchange_that_lies() {
    for seed in seeds() {
        println!("KERF_FUZZ_SEED={seed}");
        let panics = panics_of(a_liar_and_a_live_desk(seed));
        assert!(panics.is_empty(), "seed {seed}: {panics:#?}");
    }
}

/// While a book holds a bid that no market can have, FLATTEN ALL either closes the position or says that it did not;
/// the next true book is enough for the button to close it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_impossible_bid_never_makes_flatten_all_say_that_it_closed() {
    for bid in ["-9999999999999", "0"] {
        let user = Wallet::random().address();
        let agent = Wallet::random();
        let mut mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
        let liar = liar(&mut mock, 1).await;
        let mut desk = LiveDesk::start(&mock, user, agent);
        ready(&mock, &desk, &COINS).await;
        let buy = json!({ "coin": "ETH", "is_buy": true, "usd": 60.0 });
        let bought = desk
            .handle
            .request(ApiRequest::MarketOrder(read(buy)))
            .await;
        assert!(bought.is_ok(), "{bought:?}");
        let held = || !mock.perp_positions().is_empty();
        until("the position", held).await;
        *liar.bid.lock().unwrap() = Some(bid);
        liar.cut().await;
        tokio::time::sleep(Duration::from_secs(5)).await;
        let press = || {
            desk.handle
                .request(ApiRequest::FlattenAll { sell_spot: None })
        };
        let first = press().await;
        tokio::time::sleep(Duration::from_secs(25)).await;
        let state = desk.state();
        let alerts: Vec<&str> = state["alerts"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|a| a["message"].as_str())
            .collect();
        assert!(first.is_ok(), "bid {bid}: {first:?}");
        if held() {
            assert!(
                alerts
                    .iter()
                    .any(|a| a.contains("RESIDUAL") || a.contains("could not close")),
                "bid {bid}: the position is open and nobody is told: {alerts:#?}"
            );
        }
        *liar.bid.lock().unwrap() = None;
        liar.cut().await;
        tokio::time::sleep(Duration::from_secs(5)).await;
        if held() {
            let again = press().await;
            assert!(again.is_ok(), "bid {bid}: {again:?}");
        }
        until("the account to be flat", || !held()).await;
        desk.handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&desk.dir);
    }
}

// ---- the bots' WebSocket -------------------------------------------------------------------

/// An exchange's socket that answers every subscription, and then sends frames of its channel, spoiled.
async fn mad_socket(seed: u64) -> String {
    let count = Arc::new(AtomicU64::new(0));
    let route = move |upgrade: axum::extract::WebSocketUpgrade| {
        let n = count.fetch_add(1, Ordering::SeqCst);
        let mut rng = StdRng::seed_from_u64(seed * 1_000 + n);
        async move {
            upgrade.on_upgrade(move |mut socket| async move {
                let mut subs: Vec<Value> = Vec::new();
                let mut beat = tokio::time::interval(Duration::from_millis(4));
                loop {
                    let mut frame = tokio::select! {
                        said = socket.recv() => match said {
                            Some(Ok(Served::Text(t))) => {
                                let body: Value = serde_json::from_str(&t).unwrap_or_default();
                                if body["method"] == "ping" {
                                    json!({ "channel": "pong" })
                                } else {
                                    if body["method"] == "subscribe" { subs.push(body["subscription"].clone()); }
                                    json!({ "channel": "subscriptionResponse", "data": body })
                                }
                            }
                            Some(Ok(_)) => continue,
                            _ => return,
                        },
                        _ = beat.tick() => {
                            if subs.is_empty() { continue; }
                            let sub = subs[rng.gen_range(0..subs.len())].clone();
                            let coin = sub["coin"].clone();
                            let now = now_ms();
                            match sub["type"].as_str().unwrap_or("") {
                                "trades" => json!({ "channel": "trades", "data": [{ "coin": coin, "side": "B", "px": "1",
                                    "sz": "2", "time": now, "tid": rng.gen_range(0..500), "hash": "0x0" }] }),
                                "l2Book" => json!({ "channel": "l2Book", "data": { "coin": coin, "time": now,
                                    "levels": [[{ "px": "1", "sz": "1", "n": 1 }], [{ "px": "2", "sz": "1", "n": 1 }]] } }),
                                "candle" => json!({ "channel": "candle", "data": { "t": now, "T": now, "s": coin,
                                    "i": sub["interval"], "o": "1", "c": "1", "h": "1", "l": "1", "v": "1", "n": 1 } }),
                                "bbo" => json!({ "channel": "bbo", "data": { "coin": coin, "time": now,
                                    "bbo": [{ "px": "1", "sz": "1", "n": 1 }, null] } }),
                                "allMids" => json!({ "channel": "allMids", "data": { "mids": { "SOAK0": "1" } } }),
                                _ => json!({ "channel": "activeAssetCtx", "data": { "coin": coin, "ctx": { "markPx": "1" } } }),
                            }
                        }
                    };
                    if rng.gen_range(0..2) == 0 {
                        spoil(&mut rng, &mut frame, 8);
                    }
                    let frame = match rng.gen_range(0..600) {
                        0 => return,
                        1 => Served::Binary(vec![0xff; 40]),
                        2 => Served::Text("{\"channel\":".into()),
                        3 => Served::Text("[".repeat(20_000)),
                        4 => Served::Text(json!({ "channel": "error", "data": format!("Invalid subscription {}", frame) }).to_string()),
                        _ => Served::Text(frame.to_string()),
                    };
                    if socket.send(frame).await.is_err() {
                        return;
                    }
                }
            })
        }
    };
    let app = axum::Router::new().route("/ws", axum::routing::get(route));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });
    format!("ws://{at}/ws")
}

fn folder(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("kerf-{name}-{}", hl_core::random_hex(6)));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// A PAPER desk with no exchange, served on a local port, and a bot of it.
async fn served(dir: &std::path::Path) -> (Shared, std::net::SocketAddr, BotGrant, String) {
    let mut cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        ..Default::default()
    };
    cfg.extensions.enabled = true;
    cfg.extensions.max_order_usd = 1_000.0;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    let state = crate::api::offline_state_in(cfg, at);
    let served = state.clone();
    tokio::spawn(async move { axum::serve(listener, crate::api::router(served)).await });
    let made = state
        .bots
        .create("ws", BotMode::Paper, Vec::new(), 1_000.0, 1);
    let (grant, token) = made.unwrap();
    let none = Some(crate::bots::Latency::None);
    let grant = state.bots.set_world(grant.id, None, none).unwrap().unwrap();
    (state, at, grant, token)
}

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn open(at: std::net::SocketAddr, token: &str) -> Socket {
    let request = format!("ws://{at}/hl/{token}/ws").into_client_request();
    let opened = tokio_tungstenite::connect_async(request.unwrap()).await;
    opened.expect("the desk takes the socket").0
}

/// A message of a bot, as it should be.
fn message(rng: &mut StdRng) -> Value {
    let coin = ["SOAK0", "SOAK1", "SOAK2", "NONE"][rng.gen_range(0..4)];
    let user = "0x2222222222222222222222222222222222222222";
    let subs = [
        json!({ "type": "allMids" }),
        json!({ "type": "l2Book", "coin": coin }),
        json!({ "type": "l2Book", "coin": coin, "nSigFigs": 5, "mantissa": 2, "fast": true }),
        json!({ "type": "trades", "coin": coin }),
        json!({ "type": "bbo", "coin": coin }),
        json!({ "type": "candle", "coin": coin, "interval": "1m" }),
        json!({ "type": "activeAssetCtx", "coin": coin }),
        json!({ "type": "userFills", "user": user }),
        json!({ "type": "userEvents", "user": user }),
        json!({ "type": "orderUpdates", "user": user }),
        json!({ "type": "userFundings", "user": user }),
        json!({ "type": "kerfEvents" }),
        json!({ "type": "webData2", "user": user }),
    ];
    let sub = subs[rng.gen_range(0..subs.len())].clone();
    let id = rng.gen_range(0..1_000);
    let asked = ["openOrders", "l2Book", "kerfState", "candleSnapshot"][rng.gen_range(0..4)];
    let order = json!({ "a": 0, "b": true, "p": "9.9", "s": "5", "r": false, "t": { "limit": { "tif": "Gtc" } } });
    match rng.gen_range(0..12) {
        0..=4 => json!({ "method": "subscribe", "subscription": sub }),
        5 | 6 => json!({ "method": "unsubscribe", "subscription": sub }),
        7 => json!({ "method": "ping" }),
        8 => json!({ "method": "post", "id": id, "request": { "type": "info",
            "payload": { "type": "kerfHistory", "subscription": sub, "since": 5 } } }),
        9 => json!({ "method": "post", "id": id, "request": { "type": "info",
            "payload": { "type": asked,
                "user": user, "coin": coin, "req": { "coin": coin, "interval": "1m", "startTime": 5, "endTime": 1 } } } }),
        _ => json!({ "method": "post", "id": id, "request": { "type": "action", "payload": {
            "action": { "type": "order", "orders": [order], "grouping": "na" }, "nonce": now_ms(),
            "signature": { "r": "0x1", "s": "0x2", "v": 27 }, "vaultAddress": null } } }),
    }
}

const MESSAGES: usize = 700;

async fn a_bot_on_the_socket(seed: u64) {
    let dir = folder("review-ws");
    let (state, at, grant, token) = served(&dir).await;
    let url = state.core.read().await.network.ws_url();
    let hub = hl_core::ws_hub::RawHub::spawn_test_endpoint(mad_socket(seed).await).unwrap();
    let had = crate::hl_compat::hub_of_tests(url, Some(hub));
    let mut bots = Vec::new();
    for n in 0..4u64 {
        let token = token.clone();
        bots.push(tokio::spawn(async move {
            let mut rng = StdRng::seed_from_u64(seed * 16 + n);
            let mut socket = open(at, &token).await;
            let mut kinds = HashMap::<String, u32>::new();
            for sent in 1..=MESSAGES {
                let mut body = message(&mut rng);
                if rng.gen_range(0..2) == 0 {
                    spoil(&mut rng, &mut body, 25);
                }
                let frame = match rng.gen_range(0..80) {
                    0 => Said::Binary(vec![0xfe; rng.gen_range(0..300)]),
                    1 => Said::Text("[".repeat(rng.gen_range(1..60_000))),
                    2 => Said::Text("{\"method\":\"post\"".into()),
                    3 => Said::Ping(vec![1; 100]),
                    4 => Said::Pong(vec![]),
                    5 => Said::Text("\u{0}é😀".repeat(9)),
                    _ => Said::Text(body.to_string()),
                };
                if socket.send(frame).await.is_err() {
                    *kinds.entry("closed".into()).or_default() += 1;
                    socket = open(at, &token).await;
                }
                // now and then the bot reads until the desk has worked through all it was sent
                if sent % 10 != 0 {
                    continue;
                }
                let mark = format!("mark {sent}");
                let last = json!({ "method": "unsubscribe", "subscription": { "type": "allMids", "m": mark } });
                let _ = socket.send(Said::Text(last.to_string())).await;
                let caught_up = tokio::time::timeout(Duration::from_secs(60), async {
                    while let Some(Ok(told)) = socket.next().await {
                        let text = told.to_string();
                        if text.contains(&mark) {
                            return true;
                        }
                        let v: Value = serde_json::from_str(&text).unwrap_or_default();
                        let kind = v["channel"].as_str().unwrap_or("-").to_string();
                        *kinds.entry(kind).or_default() += 1;
                    }
                    false
                });
                if !caught_up.await.expect("the socket still answers") {
                    *kinds.entry("closed".into()).or_default() += 1;
                    socket = open(at, &token).await;
                }
            }
            kinds
        }));
    }
    let mut kinds = HashMap::<String, u32>::new();
    for bot in bots {
        for (kind, n) in bot.await.expect("the bot's own task") {
            *kinds.entry(kind).or_default() += n;
        }
    }
    println!("seed {seed}: heard {kinds:?}");
    // the desk serves on: a new socket has its pong, a plain question its answer
    let mut socket = open(at, &token).await;
    for (said, wanted) in [
        (json!({ "method": "ping" }), "pong"),
        (
            json!({ "method": "post", "id": 7, "request": { "type": "info", "payload": { "type": "kerfState" } } }),
            "\"id\":7",
        ),
    ] {
        socket.send(Said::Text(said.to_string())).await.unwrap();
        let found = tokio::time::timeout(Duration::from_secs(20), async {
            while let Some(Ok(told)) = socket.next().await {
                if told.to_string().contains(wanted) {
                    return true;
                }
            }
            false
        });
        assert!(found.await.unwrap_or(false), "no answer to {said}");
    }
    assert!(
        !state.core.read().await.tx.is_closed(),
        "the core has ended"
    );
    assert!(
        kinds.contains_key("post") && kinds.contains_key("trades"),
        "{kinds:?}"
    );
    // the token is asked for as before: one renewed is no way in
    state.bots.new_token(grant.id).unwrap().unwrap();
    let old = format!("ws://{at}/hl/{token}/ws").into_client_request();
    let old = tokio_tungstenite::connect_async(old.unwrap()).await;
    assert!(old.is_err(), "the old token still opens the socket");
    crate::hl_compat::hub_of_tests(url, had);
    let _ = std::fs::remove_dir_all(dir);
}

/// What bots send over their socket, and what the exchange sends behind it.
#[test]
#[ignore = "long: about 80 s a seed in a debug build; run it by name, KERF_FUZZ_SEED and KERF_FUZZ_SEEDS choose the seeds"]
fn fuzz_the_bots_socket_never_panics() {
    for seed in seeds() {
        println!("KERF_FUZZ_SEED={seed}");
        let panics = panics_of(a_bot_on_the_socket(seed));
        assert!(panics.is_empty(), "seed {seed}: {panics:#?}");
    }
}

// ---- files on disk -------------------------------------------------------------------------

fn files_of(dir: &std::path::Path, out: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            files_of(&path, out);
        } else {
            out.push(path);
        }
    }
}

/// Spoils a file as a crash, a full disk or a person with an editor does.
fn spoil_file(rng: &mut StdRng, path: &std::path::Path) {
    let Ok(mut bytes) = std::fs::read(path) else {
        return;
    };
    let text = String::from_utf8(bytes.clone()).unwrap_or_default();
    let spoiled = |rng: &mut StdRng, line: &str| match serde_json::from_str::<Value>(line) {
        Ok(mut value) => {
            spoil(rng, &mut value, 15);
            value.to_string()
        }
        Err(_) => line.to_string(),
    };
    match rng.gen_range(0..8) {
        0 => bytes.truncate(rng.gen_range(0..=bytes.len())),
        1 => bytes.clear(),
        2 => bytes = b"null".to_vec(),
        3 => bytes = b"[1]".to_vec(),
        4 if !bytes.is_empty() => {
            for _ in 0..5 {
                let at = rng.gen_range(0..bytes.len());
                bytes[at] = rng.gen_range(0..=255);
            }
        }
        _ if serde_json::from_str::<Value>(&text).is_ok() => {
            bytes = spoiled(rng, &text).into_bytes()
        }
        _ => {
            let lines: Vec<String> = text.lines().map(|line| spoiled(rng, line)).collect();
            bytes = lines.join("\n").into_bytes();
        }
    }
    let _ = std::fs::write(path, bytes);
}

fn copy_all(from: &std::path::Path, to: &std::path::Path) {
    let mut files = Vec::new();
    files_of(from, &mut files);
    for file in files {
        let there = to.join(file.strip_prefix(from).unwrap());
        std::fs::create_dir_all(there.parent().unwrap()).unwrap();
        let _ = std::fs::copy(&file, there);
    }
}

async fn a_live_desk_on_spoiled_files(seed: u64) {
    let mut rng = StdRng::seed_from_u64(seed);
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let key = agent.expose_private_key_hex();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let mut desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, &COINS).await;
    for _ in 0..60 {
        let request = desk.handle.request(work(&mut rng));
        let _ = tokio::time::timeout(Duration::from_millis(1_500), request).await;
    }
    desk.handle.shutdown().await;
    let mut shown = 0;
    for round in 0..8 {
        let dir = folder("review-files");
        copy_all(&desk.dir, &dir);
        let mut files = Vec::new();
        files_of(&dir, &mut files);
        shown = files.len();
        if round == 0 {
            let names: Vec<_> = files
                .iter()
                .map(|f| f.strip_prefix(&dir).unwrap())
                .collect();
            println!("files: {names:?}");
        }
        for file in &files {
            if rng.gen_range(0..3) > 0 {
                spoil_file(&mut rng, file);
            }
        }
        let agent = Wallet::from_hex(&key).unwrap();
        let mut again = LiveDesk::start_in(&mock, user, agent, dir.clone());
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        for _ in 0..15 {
            let request = again.handle.request(work(&mut rng));
            let _ = tokio::time::timeout(Duration::from_millis(1_000), request).await;
        }
        assert!(!again.handle.tx.is_closed(), "the core has ended");
        again.handle.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }
    assert!(shown > 1, "the desk keeps files");
    let _ = std::fs::remove_dir_all(&desk.dir);
}

/// A desk with bots, settings and proposals started again on files somebody spoiled, and asked for its pages.
async fn a_paper_desk_on_spoiled_files(seed: u64) {
    let mut rng = StdRng::seed_from_u64(seed);
    let first = folder("review-paper");
    let (state, at, _, token) = served(&first).await;
    let mut socket = open(at, &token).await;
    for _ in 0..80 {
        let _ = socket.send(Said::Text(message(&mut rng).to_string())).await;
    }
    tokio::time::sleep(Duration::from_millis(800)).await;
    let _ = state.core.read().await.tx.send(CoreMsg::Shutdown);
    tokio::time::sleep(Duration::from_millis(300)).await;
    for round in 0..8 {
        let dir = folder("review-paper-again");
        copy_all(&first, &dir);
        let mut files = Vec::new();
        files_of(&dir, &mut files);
        if round == 0 {
            let names: Vec<_> = files
                .iter()
                .map(|f| f.strip_prefix(&first).unwrap_or(f))
                .collect();
            println!("files: {names:?}");
        }
        for file in &files {
            if rng.gen_range(0..3) > 0 {
                spoil_file(&mut rng, file);
            }
        }
        // a config that does not read is refused with words
        let _ = Config::load(&dir.join(crate::config::DEFAULT_CONFIG_FILE));
        let (state, at, grant, _) = served(&dir).await;
        let pages = [
            "/api/bots",
            "/api/state",
            "/api/health",
            "/api/settings",
            "/api/bots/state",
            "/api/mcp/config",
        ];
        for page in pages {
            let asked = reqwest::Client::new()
                .get(format!("http://{at}{page}"))
                .header("cookie", state.session.cookie_header());
            let _ = asked.send().await;
        }
        let list = state.bots.list();
        assert!(
            list.iter().any(|bot| bot.id == grant.id),
            "a new bot is in the list"
        );
        assert!(
            !state.core.read().await.tx.is_closed(),
            "the core has ended"
        );
        let _ = state.core.read().await.tx.send(CoreMsg::Shutdown);
        let _ = std::fs::remove_dir_all(dir);
    }
    let _ = std::fs::remove_dir_all(first);
}

#[test]
fn fuzz_a_desk_starts_on_spoiled_files() {
    for seed in seeds() {
        println!("KERF_FUZZ_SEED={seed}");
        let panics = panics_of(async {
            a_live_desk_on_spoiled_files(seed).await;
            a_paper_desk_on_spoiled_files(seed).await;
        });
        assert!(panics.is_empty(), "seed {seed}: {panics:#?}");
    }
}

// ---- a refusal is not "all good" -------------------------------------------------------------

async fn act(desk: &LiveDesk, action: Value) -> Value {
    let request = ApiRequest::BotAction {
        grant: live_bot(),
        action,
        cap_usd: 1_000.0,
        request: None,
    };
    let answer = desk.handle.request(request);
    let answer = tokio::time::timeout(Duration::from_secs(30), answer).await;
    answer
        .expect("the desk answers")
        .unwrap_or_else(|e| json!({ "status": "err", "response": e }))
}

fn limit_order(px: &str, sz: &str) -> Value {
    json!({ "a": 1, "b": true, "p": px, "s": sz, "r": false, "t": { "limit": { "tif": "Gtc" } } })
}

fn orders(list: Vec<Value>) -> Value {
    json!({ "type": "order", "grouping": "na", "orders": list })
}

/// An order that no market can have is refused with words, nothing of it goes out, and in a batch the answer says of
/// every order what became of it. The next order is taken as before, and the bot's limits hold as before.
#[test]
fn an_impossible_order_is_a_refusal_and_never_half_an_order() {
    let panics = panics_of(async {
        let user = Wallet::random().address();
        let agent = Wallet::random();
        let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
        let mut desk = LiveDesk::start(&mock, user, agent);
        ready(&mock, &desk, &COINS).await;
        let mut wrong = Vec::new();
        let mut why = HashMap::<String, u32>::new();
        let mut price = 1_900;
        for value in NUMBERS.iter().filter(|n| **n != "1") {
            for (px, sz) in [(*value, "0.02"), ("1900", *value), (*value, *value)] {
                let before = mock.open_orders();
                let answer = act(&desk, orders(vec![limit_order(px, sz)])).await;
                let text = answer.to_string();
                let refused = answer["status"] == "err" || text.contains("\"error\"");
                *why.entry(text.chars().take(150).collect()).or_default() += 1;
                if !refused || mock.open_orders() != before || text.contains("limit weight") {
                    wrong.push(format!("px {px} sz {sz}: {text}"));
                }
                if px == sz {
                    continue;
                }
                // with a good one before it and one after it
                price -= 2;
                let batch = vec![
                    limit_order(&price.to_string(), "0.02"),
                    limit_order(px, sz),
                    limit_order(&(price - 1).to_string(), "0.02"),
                ];
                let answer = act(&desk, orders(batch)).await;
                let text = answer.to_string();
                *why.entry(text.chars().take(150).collect()).or_default() += 1;
                let said = text.matches("\"resting\"").count();
                let rests = mock.open_orders() - before;
                let told = answer["status"] == "err" || text.contains("\"error\"");
                if said != rests || !told || text.contains("limit weight") {
                    wrong.push(format!("batch px {px} sz {sz}: {rests} rest, told {text}"));
                }
            }
        }
        for (text, n) in why {
            println!("seed -: {n} times {text}");
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
        // other actions with such values
        for action in [
            json!({ "type": "cancel", "cancels": [{ "a": 1, "o": u64::MAX }] }),
            json!({ "type": "cancel", "cancels": [{ "a": u64::MAX, "o": 1 }] }),
            json!({ "type": "cancelByCloid", "cancels": [{ "asset": 1, "cloid": "0xé" }] }),
            json!({ "type": "modify", "oid": u64::MAX, "order": limit_order("1900", "9999999999999") }),
            json!({ "type": "batchModify", "modifies": [{ "oid": "0x1", "order": limit_order("1", "1") }] }),
            json!({ "type": "batchModify", "modifies": [{ "oid": 1 }] }),
            json!({ "type": "scheduleCancel", "time": u64::MAX }),
            json!({ "type": "scheduleCancel", "time": 1 }),
            json!({ "type": "updateLeverage", "asset": 1, "isCross": true, "leverage": u64::MAX }),
            json!({ "type": "updateIsolatedMargin", "asset": 1, "isBuy": true, "ntli": i64::MIN }),
            json!({ "type": "twapOrder", "twap": { "a": 1, "b": true, "s": "9999999999999", "r": false, "m": u64::MAX, "t": false } }),
        ] {
            let answer = act(&desk, action.clone()).await;
            let text = answer.to_string();
            let refused = answer["status"] == "err" || text.contains("\"error\"");
            println!("{action} -> {}", text.chars().take(160).collect::<String>());
            assert!(
                refused || action["type"] == "scheduleCancel",
                "{action}: {text}"
            );
        }
        let resting = mock.open_orders();
        // over the bot's own limit (1000 USD an order): refused as before; a plain one is taken
        let over = act(&desk, orders(vec![limit_order("1900", "1")])).await;
        assert!(over.to_string().contains("error"), "{over}");
        assert_eq!(mock.open_orders(), resting, "{over}");
        let good = act(&desk, orders(vec![limit_order("1700", "0.02")])).await;
        assert_eq!(mock.open_orders(), resting + 1, "{good}");
        desk.handle.shutdown().await;
        let _ = std::fs::remove_dir_all(&desk.dir);
    });
    assert!(panics.is_empty(), "{panics:#?}");
}
