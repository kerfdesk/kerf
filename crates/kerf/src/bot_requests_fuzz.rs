// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Random and broken requests at every door a program outside has: a bot's `/info` and `/exchange`,
//! the automation API and MCP. The release build stops at a panic (`panic = "abort"`), so whatever a
//! bot sends, the answer is words: the task that serves it must not panic and the core must be alive
//! after it.
//!
//! Every kind of request is first asked as it should be, then with each of its values replaced by
//! values nobody means (no time or the end of time, a start after its end, empty and huge texts,
//! numbers that are no number), then with several of them at once. The exchange is a mock on this
//! machine that answers with as little sense. More runs: `KERF_FUZZ_SEEDS=50`; one of them again:
//! `KERF_FUZZ_SEED=17`.
//!
//! Not here: the bots' WebSocket (its `post` calls the same two functions, its subscriptions open a
//! connection to the exchange).
//!
//! A child module of `core::bot_candles`: it fills the copies that bots are answered from.

use super::super::*;
use crate::api::{AppState, Shared};
use crate::bots::{BotGrant, BotMode};
use axum::http::Request;
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use serde_json::{json, Value};
use std::sync::PoisonError;
use tower::ServiceExt;

const MINUTE: u64 = 60_000;
const HOUR: u64 = 60 * MINUTE;
/// Broken requests to the core for each seed.
const TO_THE_CORE: usize = 1_500;
/// An answer that takes longer than this is waited for no more (it is not what is tested here).
const PATIENCE: Duration = Duration::from_millis(500);

// ---- values nobody means -----------------------------------------------------------------

fn strange(rng: &mut StdRng, now: u64) -> Value {
    match rng.gen_range(0..30) {
        0 => Value::Null,
        1 => json!([]),
        2 => json!({}),
        3 => json!(""),
        4 => json!("x"),
        5 => json!("\u{0}\u{202e}é😀".repeat(rng.gen_range(1..40))),
        6 => json!("9".repeat(rng.gen_range(20..5_000))),
        7 => json!(true),
        8 => json!(0),
        9 => json!(-1),
        10 => json!(i64::MIN),
        11 => json!(u64::MAX),
        12 => json!(u64::MAX - 1),
        13 => json!(now + HOUR),
        14 => json!(now.saturating_sub(HOUR)),
        15 => json!("1e400"),
        16 => json!("NaN"),
        17 => json!("-inf"),
        18 => json!("79228162514264337593543950335"),
        19 => json!("-79228162514264337593543950335"),
        20 => json!("0.0000000000000000000000000001"),
        21 => json!(7.9e28),
        22 => json!(1e300),
        23 => json!(-1e-300),
        24 => json!(f64::MAX),
        25 => json!([[[]]]),
        26 => json!([null]),
        27 => json!({ "a": { "b": [1] } }),
        28 => json!(rng.gen_range(0..1_000_000)),
        _ => json!(u32::MAX),
    }
}

/// How many values `value` is made of, itself included.
fn nodes(value: &Value) -> usize {
    1 + match value {
        Value::Array(items) => items.iter().map(nodes).sum(),
        Value::Object(map) => map.values().map(nodes).sum(),
        _ => 0,
    }
}

/// The value number `n` of `value`, counted as [`nodes`] does.
fn node(value: &mut Value, mut n: usize) -> &mut Value {
    if n == 0 {
        return value;
    }
    n -= 1;
    let children: Vec<&mut Value> = match value {
        Value::Array(items) => items.iter_mut().collect(),
        Value::Object(map) => map.values_mut().collect(),
        _ => Vec::new(),
    };
    for child in children {
        let size = nodes(child);
        if n < size {
            return node(child, n);
        }
        n -= size;
    }
    unreachable!("a number below `nodes`")
}

/// One value of `value` replaced, dropped, or said twice; the kind of the request stays most times.
fn broken(rng: &mut StdRng, value: &Value, now: u64) -> Value {
    let mut value = value.clone();
    for _ in 0..rng.gen_range(1..4) {
        let n = rng.gen_range(0..nodes(&value));
        let target = node(&mut value, n);
        match (rng.gen_range(0..8), &mut *target) {
            (0, Value::Object(map)) if !map.is_empty() => {
                let key = map.keys().nth(rng.gen_range(0..map.len())).cloned();
                map.remove(&key.unwrap());
            }
            (1, Value::Array(items)) if !items.is_empty() => {
                let item = items[rng.gen_range(0..items.len())].clone();
                items.extend(std::iter::repeat_n(item, rng.gen_range(1..60)));
            }
            _ if n > 0 => *target = strange(rng, now),
            _ => {}
        }
    }
    value
}

// ---- what is asked -----------------------------------------------------------------------

const USER: &str = "0x2222222222222222222222222222222222222222";
const CLOID: &str = "0x000000000000000000000000000000c1";

/// Every kind of `/info` a bot can ask.
fn questions(coin: &str, now: u64) -> Vec<Value> {
    let (start, end) = (now - HOUR, now);
    let mut all: Vec<Value> = [
        "allMids",
        "meta",
        "metaAndAssetCtxs",
        "spotMeta",
        "spotMetaAndAssetCtxs",
        "perpDexs",
        "exchangeStatus",
        "kerfCosts",
        "kerfBudget",
        "kerfLimits",
        "kerfState",
        "kerfHeld",
        "kerfReceipts",
        "kerfEvents",
        "noSuchKind",
    ]
    .iter()
    .map(|kind| json!({ "type": kind, "dex": "xyz", "since": 0, "limit": 100, "coin": coin }))
    .collect();
    all.extend(
        [
            "clearinghouseState",
            "spotClearinghouseState",
            "openOrders",
            "frontendOpenOrders",
            "historicalOrders",
            "userFills",
            "userRateLimit",
            "userFees",
            "userAbstraction",
            "userDexAbstraction",
            "userRole",
            "portfolio",
            "maxBuilderFee",
            "subAccounts",
        ]
        .iter()
        .map(|kind| json!({ "type": kind, "user": USER, "dex": "xyz", "builder": USER })),
    );
    all.extend([
        json!({ "type": "userFillsByTime", "user": USER, "startTime": start, "endTime": end, "aggregateByTime": true }),
        json!({ "type": "userFunding", "user": USER, "startTime": start, "endTime": end }),
        json!({ "type": "fundingHistory", "coin": coin, "startTime": start, "endTime": end }),
        json!({ "type": "candleSnapshot", "req": { "coin": coin, "interval": "1m", "startTime": start, "endTime": end } }),
        json!({ "type": "candleSnapshot", "req": { "coin": coin, "interval": "1h", "startTime": 0, "endTime": end } }),
        json!({ "type": "orderStatus", "user": USER, "oid": 5 }),
        json!({ "type": "orderStatus", "user": USER, "oid": CLOID }),
        json!({ "type": "activeAssetData", "user": USER, "coin": coin }),
        json!({ "type": "l2Book", "coin": coin, "nSigFigs": 5, "mantissa": 2 }),
        json!({ "type": "kerfCost", "coin": coin, "side": "buy", "size": 5.0 }),
        json!({ "type": "kerfCost", "coin": coin, "side": "sell", "usd": 100.0 }),
    ]);
    all
}

fn order(px: &str) -> Value {
    json!({ "a": 0, "b": true, "p": px, "s": "5", "r": false, "t": { "limit": { "tif": "Alo" } }, "c": CLOID })
}

/// Every action of `/exchange` a bot can send.
fn actions(coin: &str) -> Vec<Value> {
    let stop = json!({ "a": 0, "b": false, "p": "9", "s": "5", "r": true,
        "t": { "trigger": { "isMarket": true, "triggerPx": "9.5", "tpsl": "sl" } } });
    vec![
        json!({ "type": "order", "orders": [order("9.9")], "grouping": "na", "builder": { "b": USER, "f": 10 } }),
        json!({ "type": "order", "orders": [order("10.5"), stop], "grouping": "normalTpsl" }),
        json!({ "type": "cancel", "cancels": [{ "a": 0, "o": 5 }] }),
        json!({ "type": "cancelByCloid", "cancels": [{ "asset": 0, "cloid": CLOID }] }),
        json!({ "type": "modify", "oid": 5, "order": order("9.8") }),
        json!({ "type": "batchModify", "modifies": [{ "oid": CLOID, "order": order("9.8") }] }),
        json!({ "type": "scheduleCancel", "time": 5 }),
        json!({ "type": "updateLeverage", "asset": 0, "isCross": true, "leverage": 3 }),
        json!({ "type": "updateIsolatedMargin", "asset": 0, "isBuy": true, "ntli": 1_000_000 }),
        json!({ "type": "approveBuilderFee", "maxFeeRate": "0.01%", "builder": USER, "nonce": 1 }),
        json!({ "type": "setReferrer", "code": "X" }),
        json!({ "type": "noop" }),
        json!({ "type": "kerfIntent", "intent": "smart_maker", "client_id": "a", "a": 0, "coin": coin, "side": "buy",
            "size": "5", "limit_px": "10", "max_slippage_bps": 5.0, "ttl_s": 5, "duration_min": 1.0 }),
        json!({ "type": "kerfIntent", "intent": "slice", "client_id": "b", "a": 0, "coin": coin, "side": "sell",
            "size": "50", "limit_px": "10", "slices": 5, "duration_min": 5.0, "interval_s": 10 }),
        json!({ "type": "kerfIntentCancel", "client_id": "a" }),
        json!({ "type": "kerfExit", "a": 0, "coin": coin }),
        json!({ "type": "kerfStop", "a": 0, "coin": coin, "px": "9", "sl_pct": 1.0 }),
        json!({ "type": "kerfResume" }),
        json!({ "type": "kerfRemoved" }),
    ]
}

/// The automation API: method, path (with its query) and body.
fn api_calls(coin: &str) -> Vec<(&'static str, String, Value)> {
    let task = json!({ "coin": coin, "side": "buy", "usd": 100.0, "offset_ticks": 1, "max_chase_bps": 5.0,
        "slice_usd": 20.0, "duration_min": 5.0, "slice_interval_s": 5, "price_guard": 11.0, "max_spread_bps": 5.0,
        "reduce_only": false, "source": "x" });
    let signal = |action: &str| {
        json!({ "signal_id": "s", "action": action, "coin": coin, "side": "buy", "size_usd": 100.0, "max_risk_usd": 5.0,
            "sl_pct": 1.0, "tp_pct": 2.0, "orders": 3, "start_bps": 5.0, "end_bps": 20.0, "fraction": 0.5,
            "duration_min": 5.0, "leg_b": "SOAK2", "direction": "long_a", "source": "x" })
    };
    let path = |tail: &str| format!("/api/ext/v1/{tail}");
    let mut all = vec![
        ("POST", path("tasks/maker"), task.clone()),
        ("POST", path("tasks/twap"), task),
        (
            "POST",
            path("tasks/ladder"),
            json!({ "coin": coin, "side": "buy", "usd": 100.0, "orders": 4, "start_bps": 5.0, "end_bps": 30.0 }),
        ),
        (
            "POST",
            path("tasks/pair"),
            json!({ "leg_a": coin, "leg_b": "SOAK2", "usd": 100.0, "direction": "long_a", "ratio": 1.0 }),
        ),
        (
            "POST",
            path("tasks/guard"),
            json!({ "coin": coin, "on": true, "profile": "x" }),
        ),
        (
            "POST",
            path("intents"),
            json!({ "intent": "smart_maker", "client_id": "bot-42", "coin": coin, "side": "buy", "size_usd": 250,
                "anti_snipe": true, "max_slippage_bps": 25, "sl_pct": 1.5 }),
        ),
        ("DELETE", path("intents/bot-42"), json!({})),
    ];
    for action in [
        "maker_buy",
        "passive_twap",
        "ladder",
        "pair_open",
        "close_position",
    ] {
        all.push(("POST", path("signals"), signal(action)));
    }
    for (start, limit) in [("0", "18446744073709551615"), ("1e400", "-1"), ("", "")] {
        let query = format!("candles?coin={coin}&interval=1m&start={start}&limit={limit}");
        all.push(("GET", path(&query), json!({})));
    }
    all
}

// ---- the desk ----------------------------------------------------------------------------

/// An exchange that answers every read with something else than what was asked for.
async fn mad_exchange(seed: u64) -> String {
    let rng = std::sync::Mutex::new(StdRng::seed_from_u64(seed ^ 0x6d61_6400));
    let rng = Arc::new(rng);
    let answer = move |_: axum::body::Bytes| {
        let mut rng = rng.lock().unwrap();
        let now = now_ms();
        let candle = json!({ "t": now - MINUTE, "T": now, "s": "SOAK0", "i": "1m", "o": "1", "c": "1", "h": "1",
            "l": "1", "v": "1", "n": 1 });
        let like = [
            json!([candle.clone(), candle]),
            json!([{ "time": now - HOUR, "coin": "SOAK0", "fundingRate": "0.0001", "premium": "0" }]),
            json!([{ "universe": [{ "name": "SOAK0", "szDecimals": 2 }] }, [{ "midPx": "1", "markPx": "1" }]]),
            json!({ "levels": [[{ "px": "1", "sz": "1", "n": 1 }], []], "coin": "SOAK0", "time": now }),
        ];
        let like = &like[rng.gen_range(0..like.len())];
        let said = match rng.gen_range(0..3) {
            0 => strange(&mut rng, now),
            _ => broken(&mut rng, like, now),
        };
        async move { axum::Json(said) }
    };
    let app = axum::Router::new().fallback(axum::routing::any(answer));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await });
    base
}

struct Desk {
    state: Shared,
    tx: mpsc::UnboundedSender<CoreMsg>,
    host: String,
    coin: String,
    bots: Vec<(BotGrant, String)>,
}

/// A PAPER desk whose exchange is `base`, as `spawn_offline_as` starts one.
async fn desk(base: &str) -> Desk {
    let dir = std::env::temp_dir().join(format!("kerf-fuzz-{}", hl_core::random_hex(6)));
    std::fs::create_dir_all(&dir).unwrap();
    let mut cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        ..Default::default()
    };
    cfg.extensions.enabled = true;
    let (tx, rx) = mpsc::unbounded_channel();
    let (ui, _) = broadcast::channel(256);
    let network = Network::Testnet;
    let client = Arc::new(HlClient::with_test_endpoint(network, base).unwrap());
    let host = client.host_key();
    let ext = crate::ext_api::ExtRuntime::new(&cfg);
    let links = Links {
        tx: tx.clone(),
        ui: ui.clone(),
        client,
        ws: WsClient::detached(),
        ws_coarse: WsClient::detached(),
        ws_radar: WsClient::detached(),
        ext: ExtLink::detached(),
    };
    let paper = ExecMode::Paper;
    let accounts = cfg.accounts(network);
    let mut core = new_core(
        cfg.clone(),
        network,
        paper,
        paper,
        Vec::new(),
        None,
        None,
        accounts,
        links,
    );
    core.offline = true;
    core.ws_connected = true;
    core.radar_connected = true;
    core.universe = Universe::from_markets(synthetic_markets(8));
    core.rebuild_radar();
    let coin = core.universe.markets[0].coin.clone();
    core.selected = coin.clone();
    core.tape.follow(&coin);
    let handle = run_offline(core, rx, ext.link());
    let addr = "127.0.0.1:1".parse().unwrap();
    let state = Arc::new(AppState::new(cfg, handle, ui, ext, addr));
    let limits = crate::bot_wall::Limits {
        max_orders_min: 0,
        ..Default::default()
    };
    let mut bots = Vec::new();
    for n in 0..4 {
        let made = state.bots.create_with(
            &format!("fuzz{n}"),
            BotMode::Paper,
            Vec::new(),
            0.0,
            limits.clone(),
            1,
        );
        let (grant, token) = made.unwrap();
        let none = Some(crate::bots::Latency::None);
        let grant = state.bots.set_world(grant.id, None, none).unwrap().unwrap();
        bots.push((grant, token));
    }
    Desk {
        state,
        tx,
        host,
        coin,
        bots,
    }
}

impl Desk {
    /// The copies of candles and of funding that bots are answered from: the requests that broke them asked a held one.
    fn fill_copies(&self, now: u64) {
        let open = now - now % MINUTE;
        for (interval, step) in [("1m", MINUTE), ("1h", HOUR)] {
            let mut all = super::books()
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            let key = format!("{}|{}|{interval}", self.host, self.coin);
            let book = all.entry(key).or_default();
            *book = Default::default();
            for n in 0..300 {
                let t = open - n * step;
                let row = json!({ "t": t, "T": t + step - 1, "s": self.coin, "i": interval, "o": "1", "c": "1",
                    "h": "1", "l": "1", "v": "1", "n": 1 });
                book.rows.insert(t, row);
            }
            book.whole_to = now;
        }
        let rows: Vec<Value> = (0..100u64)
            .map(|n| json!({ "time": now - now % HOUR - n * HOUR, "coin": self.coin, "fundingRate": "0" }))
            .collect();
        let read = json!({ "coin": self.coin, "startTime": 0 });
        super::super::bot_funding::keep(&self.host, &read, now, &json!(rows));
    }

    /// Asks the core as the gateway does. An error: what serves it is gone.
    async fn ask(&self, request: ApiRequest) -> Result<(), &'static str> {
        let (reply, answer) = oneshot::channel();
        if self.tx.send(CoreMsg::Api(request, reply)).is_err() {
            return Err("the core has ended");
        }
        match tokio::time::timeout(PATIENCE, answer).await {
            Ok(Err(_)) if self.tx.is_closed() => Err("the core has ended"),
            Ok(Err(_)) => Err("the task that answers it has ended"),
            Ok(Ok(_)) | Err(_) => Ok(()),
        }
    }

    async fn info(&self, bot: usize, body: Value) {
        let request = ApiRequest::BotInfo {
            grant: self.bots[bot % 4].0.clone(),
            body: body.clone(),
        };
        if let Err(why) = self.ask(request).await {
            panic!("/info {}: {why}", shown(&body.to_string()));
        }
    }

    async fn act(&self, bot: usize, action: Value) {
        let request = ApiRequest::BotAction {
            grant: self.bots[bot % 4].0.clone(),
            action: action.clone(),
            cap_usd: 1e12,
            request: None,
        };
        if let Err(why) = self.ask(request).await {
            panic!("/exchange {}: {why}", shown(&action.to_string()));
        }
    }

    /// One request over the desk's own routes. The body is what comes back (empty: not waited for).
    async fn http(&self, method: &str, path: &str, token: &str, body: String) -> Value {
        let uri: String = path.replace(' ', "%20");
        let Ok(request) = Request::builder()
            .method(method)
            .uri(uri)
            .header("host", self.state.addr.to_string())
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {token}"))
            .header("cookie", self.state.session.cookie_header())
            .body(axum::body::Body::from(body.clone()))
        else {
            return Value::Null;
        };
        let app = crate::api::router(self.state.clone());
        let served = tokio::spawn(async move {
            let answer = app.oneshot(request).await.unwrap();
            axum::body::to_bytes(answer.into_body(), 1 << 22).await
        });
        let stop = served.abort_handle();
        match tokio::time::timeout(4 * PATIENCE, served).await {
            Ok(Ok(bytes)) => bytes
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or_default(),
            Ok(Err(error)) => panic!("{method} {} {}: {error}", shown(path), shown(&body)),
            Err(_) => {
                stop.abort();
                Value::Null
            }
        }
    }
}

fn shown(text: &str) -> String {
    text.chars().take(600).collect()
}

// ---- the runs ----------------------------------------------------------------------------

/// Every kind whose request names a time, from and to every moment nobody means.
async fn every_range(desk: &Desk) {
    let now = now_ms();
    desk.fill_copies(now);
    let moments = [0, 1, now - HOUR, now, now + HOUR, u64::MAX - 1, u64::MAX];
    for question in questions(&desk.coin, now) {
        let inner = question.get("req").is_some();
        let named = if inner { &question["req"] } else { &question };
        if named.get("startTime").is_none() {
            continue;
        }
        for start in moments {
            for end in moments.map(Some).into_iter().chain([None]) {
                let mut body = question.clone();
                let range = if inner { &mut body["req"] } else { &mut body };
                range["startTime"] = json!(start);
                match end {
                    Some(end) => range["endTime"] = json!(end),
                    None => drop(range.as_object_mut().unwrap().remove("endTime")),
                }
                desk.info(0, body).await;
            }
        }
    }
}

async fn at_the_core(desk: &Desk, rng: &mut StdRng) {
    let now = now_ms();
    let (questions, actions) = (questions(&desk.coin, now), actions(&desk.coin));
    // each as it should be, then each of its values in turn
    for (n, question) in questions.iter().enumerate() {
        desk.info(n, question.clone()).await;
        for at in 1..nodes(question) {
            let mut body = question.clone();
            *node(&mut body, at) = strange(rng, now);
            desk.info(n, body).await;
        }
    }
    for (n, action) in actions.iter().enumerate() {
        desk.act(n, action.clone()).await;
        for at in 1..nodes(action) {
            let mut body = action.clone();
            *node(&mut body, at) = strange(rng, now);
            desk.act(n, body).await;
        }
    }
    for n in 0..TO_THE_CORE {
        if n % 500 == 0 {
            // (what the mock exchange answered is in them by now)
            desk.fill_copies(now);
        }
        if rng.gen_bool(0.5) {
            let question = &questions[rng.gen_range(0..questions.len())];
            desk.info(n, broken(rng, question, now)).await;
        } else {
            let action = &actions[rng.gen_range(0..actions.len())];
            desk.act(n, broken(rng, action, now)).await;
        }
    }
}

/// The same over the routes: bytes that are no JSON, numbers JSON cannot hold, and the parts before
/// the core. (Few: the routes hold a program to so many requests a second.)
async fn at_the_routes(desk: &Desk, rng: &mut StdRng) {
    let now = now_ms();
    let (questions, actions) = (questions(&desk.coin, now), actions(&desk.coin));
    let raw = [
        "",
        "{",
        "null",
        "[1]",
        "\"x\"",
        "5",
        "\u{0}",
        r#"{"type":"candleSnapshot","req":{"coin":"SOAK0","interval":"1m","startTime":1e400}}"#,
        r#"{"type":"kerfHistory","coin":"SOAK0","interval":"1m","startTime":18446744073709551615,"endTime":0}"#,
        r#"{"type":"kerfHistory"}"#,
        r#"{"action":{"type":"order","orders":[{"a":0,"b":true,"p":1e400}]},"nonce":1}"#,
        r#"{"action":{},"nonce":-1,"signature":{"r":"0x","s":5,"v":1e400}}"#,
    ];
    let mut bodies: Vec<(&str, String)> = Vec::new();
    for raw in raw {
        bodies.push(("info", raw.to_string()));
        bodies.push(("exchange", raw.to_string()));
    }
    bodies.push(("info", "[".repeat(100_000)));
    bodies.push(("exchange", "[".repeat(100_000)));
    for _ in 0..30 {
        let question = &questions[rng.gen_range(0..questions.len())];
        bodies.push(("info", broken(rng, question, now).to_string()));
        let action = &actions[rng.gen_range(0..actions.len())];
        let signed = json!({ "action": action, "nonce": now, "vaultAddress": null, "expiresAfter": now + HOUR,
            "signature": { "r": "0x1", "s": "0x2", "v": 27 } });
        bodies.push(("exchange", broken(rng, &signed, now).to_string()));
    }
    let mut asked = bodies.into_iter().enumerate().map(|(n, (door, body))| {
        let token = &desk.bots[n % 4].1;
        let path = format!("/hl/{token}/{door}");
        async move { desk.http("POST", &path, token, body).await }
    });
    // (some wait for the exchange as long as a bot would: several at once)
    loop {
        let some: Vec<_> = asked.by_ref().take(12).collect();
        if some.is_empty() {
            return;
        }
        futures_util::future::join_all(some).await;
    }
}

async fn at_the_api(desk: &Desk, rng: &mut StdRng) {
    let now = now_ms();
    let token = desk.state.cfg.read().unwrap().load_ext_token().unwrap();
    for (method, path, body) in api_calls(&desk.coin) {
        desk.http(method, &path, &token, body.to_string()).await;
        for _ in 0..2 {
            let body = broken(rng, &body, now).to_string();
            desk.http(method, &path, &token, body).await;
        }
        // (so many trading requests a second are let through)
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
}

/// The tools of MCP as it lists them itself, with broken arguments.
async fn at_mcp(desk: &Desk, rng: &mut StdRng) {
    let now = now_ms();
    let on = json!({ "enabled": true, "read_only": false }).to_string();
    desk.http("POST", "/api/mcp/config", "", on).await;
    let token = desk.http("POST", "/api/mcp/token", "", "{}".into()).await["data"]["token"]
        .as_str()
        .unwrap()
        .to_string();
    let call = |method: &str, params: Value| json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let hello = json!({ "protocolVersion": "2025-03-26", "capabilities": {},
        "clientInfo": { "name": "fuzz", "version": "1.0" } });
    let hello = call("initialize", hello);
    desk.http("POST", "/mcp", &token, hello.to_string()).await;
    let list = call("tools/list", json!({})).to_string();
    let list = desk.http("POST", "/mcp", &token, list).await;
    let tools = list["result"]["tools"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    assert!(!tools.is_empty(), "{list}");
    for tool in &tools {
        // a value of its own kind for everything the tool takes
        let takes = tool["inputSchema"]["properties"].as_object().cloned();
        let arguments: serde_json::Map<String, Value> = takes
            .unwrap_or_default()
            .into_iter()
            .map(|(key, about)| {
                let value = match about["type"].as_str() {
                    _ if about["enum"][0].is_string() => about["enum"][0].clone(),
                    Some("string") => json!(desk.coin),
                    Some("boolean") => json!(true),
                    Some("array") => json!([desk.coin]),
                    Some("object") => json!({}),
                    _ => json!(5),
                };
                (key, value)
            })
            .collect();
        let good = call(
            "tools/call",
            json!({ "name": tool["name"], "arguments": arguments }),
        );
        desk.http("POST", "/mcp", &token, good.to_string()).await;
        for _ in 0..3 {
            let mut body = good.clone();
            let given = broken(rng, &good["params"]["arguments"], now);
            body["params"]["arguments"] = given;
            desk.http("POST", "/mcp", &token, body.to_string()).await;
        }
    }
    for _ in 0..20 {
        let body = broken(rng, &hello, now).to_string();
        desk.http("POST", "/mcp", &token, body).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fuzz_bot_requests_never_panic() {
    let set = |name: &str| std::env::var(name).ok().and_then(|v| v.parse::<u64>().ok());
    let seeds = match set("KERF_FUZZ_SEED") {
        Some(seed) => seed..seed + 1,
        None => 0..set("KERF_FUZZ_SEEDS").unwrap_or(1),
    };
    for seed in seeds {
        println!("KERF_FUZZ_SEED={seed}");
        let desk = desk(&mad_exchange(seed).await).await;
        let rng = |part: u64| StdRng::seed_from_u64(seed * 8 + part);
        every_range(&desk).await;
        let (mut a, mut b, mut c, mut d) = (rng(0), rng(1), rng(2), rng(3));
        tokio::join!(
            at_the_core(&desk, &mut a),
            at_the_routes(&desk, &mut b),
            at_the_api(&desk, &mut c),
            at_mcp(&desk, &mut d),
        );
        assert!(!desk.tx.is_closed(), "the core has ended");
        // the desk serves on: a plain question has its plain answer
        let (grant, _) = &desk.bots[0];
        let (reply, answer) = oneshot::channel();
        let request = ApiRequest::BotInfo {
            grant: grant.clone(),
            body: json!({ "type": "kerfState" }),
        };
        desk.tx.send(CoreMsg::Api(request, reply)).unwrap();
        let answer = tokio::time::timeout(Duration::from_secs(10), answer).await;
        assert!(answer.unwrap().unwrap().is_ok());
    }
}
