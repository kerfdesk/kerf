// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! `POST /api/ext/v1/intents` over real sockets on the desk's offline core (paper, no network):
//! each intent accepted and read back, the idempotency of `client_id`, every refusal with its
//! exact status and code, PAUSE BOTS and RESUME BOTS, the scopes of the two tokens, the events on
//! the stream; and what each parameter becomes in the desk's own request.

use super::*;
use crate::api;
use crate::config::DEFAULT_CONFIG_FILE;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const READ: &str = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
const AUTH: (&str, &str) = (
    "Authorization",
    "Bearer 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
);
const AUTH_READ: (&str, &str) = (
    "Authorization",
    "Bearer fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
);
const UPGRADE: [(&str, &str); 4] = [
    ("Upgrade", "websocket"),
    ("Connection", "Upgrade"),
    ("Sec-WebSocket-Version", "13"),
    ("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ=="),
];
/// The market the offline core has selected, so its book is always followed (mid 17.30).
const COIN: &str = "xyz:SOAK1";

async fn serve(
    max_order_usd: f64,
    allowed: &[&str],
) -> (Shared, std::net::SocketAddr, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!(
        "kerf-ext-intents-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let mut cfg = Config {
        path: dir.join(DEFAULT_CONFIG_FILE),
        ..Config::default()
    };
    cfg.extensions.enabled = true;
    cfg.extensions.max_order_usd = max_order_usd;
    cfg.extensions.allowed_coins = allowed.iter().map(|c| c.to_string()).collect();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let state = api::offline_state(cfg, addr);
    *state.ext.token.write().unwrap() = Some(TOKEN.to_string());
    *state.ext.read_token.write().unwrap() = Some(READ.to_string());
    // the tests here send far more than a script would: the buckets are not what they check
    *state.ext.buckets.lock().unwrap() = [
        Bucket::new((10_000.0, 10_000.0)),
        Bucket::new((10_000.0, 10_000.0)),
    ];
    let router = api::router(state.clone());
    tokio::spawn(async move { axum::serve(listener, router).await });
    (state, addr, dir)
}

async fn http(
    addr: std::net::SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
) -> (u16, String) {
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let mut request = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n");
    for (name, value) in headers {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    if let Some(body) = body {
        request.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        ));
    }
    request.push_str("\r\n");
    request.push_str(body.unwrap_or_default());
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut response = Vec::new();
    let _ = tokio::time::timeout(
        crate::test_timing::fuse_secs(10),
        stream.read_to_end(&mut response),
    )
    .await;
    let text = String::from_utf8_lossy(&response).to_string();
    let status = text
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let body = text
        .split_once("\r\n\r\n")
        .map(|(_, b)| b.to_string())
        .unwrap_or_default();
    (status, body)
}

fn code_of(body: &str) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v["error"]["code"].as_str().map(String::from))
        .unwrap_or_default()
}

fn data_of(body: &str) -> Value {
    serde_json::from_str::<Value>(body)
        .map(|v| v["data"].clone())
        .unwrap_or(Value::Null)
}

async fn post(addr: std::net::SocketAddr, path: &str, body: Value) -> (u16, String) {
    http(addr, "POST", path, &[AUTH], Some(&body.to_string())).await
}

async fn intent(addr: std::net::SocketAddr, body: Value) -> (u16, String) {
    post(addr, "/api/ext/v1/intents", body).await
}

fn maker_body(client_id: &str, usd: f64) -> Value {
    json!({ "intent": "smart_maker", "client_id": client_id, "coin": COIN, "side": "buy", "size_usd": usd, "anti_snipe": false })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn each_intent_is_accepted_and_read_back() {
    let (_, addr, dir) = serve(5_000.0, &[]).await;
    let bodies = [
        json!({ "intent": "smart_maker", "client_id": "m-1", "coin": COIN, "side": "buy", "size_usd": 50, "anti_snipe": true, "max_slippage_bps": 25, "sl_pct": 1.5, "tp_pct": 3, "source": "test-bot" }),
        json!({ "intent": "scaled_ladder", "client_id": "l-1", "coin": COIN, "side": "buy", "size_usd": 90, "levels": 3, "range": { "start_bps": 20, "end_bps": 200 }, "distribution": "front_loaded", "sl_pct": 5 }),
        json!({ "intent": "twap", "client_id": "t-1", "coin": COIN, "side": "buy", "size_usd": 600, "duration_min": 5, "slices": 10, "max_slippage_bps": 30 }),
    ];
    let mut ids = Vec::new();
    for body in bodies {
        let kind = body["intent"].as_str().unwrap().to_string();
        let (status, answer) = intent(addr, body).await;
        assert_eq!(status, 200, "{kind}: {answer}");
        let data = data_of(&answer);
        assert_eq!(data["status"], "accepted", "{kind}: {data}");
        assert_eq!(data["deduplicated"], false);
        assert_eq!(data["intent"], kind.as_str());
        assert!(data["intent_id"].as_str().unwrap().starts_with("int-"));
        assert_eq!(data["state"], "working");
        assert_eq!(data["side"], "buy");
        ids.push(data["intent_id"].as_str().unwrap().to_string());
    }
    // by the desk's id and by the bot's own
    let (status, body) = http(
        addr,
        "GET",
        &format!("/api/ext/v1/intents/{}", ids[0]),
        &[AUTH_READ],
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let view = data_of(&body);
    assert_eq!(view["client_id"], "m-1");
    assert_eq!(view["source"], "test-bot");
    assert!(
        view["fees"]["total_usd"].is_number() && view["last_words"].is_array(),
        "{view}"
    );
    let (status, body) = http(addr, "GET", "/api/ext/v1/intents/l-1", &[AUTH_READ], None).await;
    assert_eq!(
        (status, data_of(&body)["intent"].clone()),
        (200, json!("scaled_ladder"))
    );
    let (_, body) = http(addr, "GET", "/api/ext/v1/intents", &[AUTH_READ], None).await;
    assert_eq!(
        data_of(&body)["intents"].as_array().map(Vec::len),
        Some(3),
        "{body}"
    );
    // /state lists the same tasks
    let (_, body) = http(addr, "GET", "/api/ext/v1/state", &[AUTH_READ], None).await;
    assert_eq!(
        data_of(&body)["bots"]["tasks"].as_array().map(Vec::len),
        Some(3)
    );
    assert_eq!(data_of(&body)["bots"]["paused"], false);
    // an exit with nothing to exit, in the desk's words
    let exit = json!({ "intent": "chase_exit", "client_id": "x-1", "coin": COIN, "side": "sell" });
    let (status, body) = intent(addr, exit).await;
    assert_eq!(
        (status, code_of(&body).as_str()),
        (409, "refused"),
        "{body}"
    );
    assert!(body.contains("no position"), "{body}");
    let (_, body) = http(addr, "GET", "/api/ext/v1/capabilities", &[AUTH_READ], None).await;
    let caps = data_of(&body);
    assert_eq!(
        caps["intents"],
        json!(["smart_maker", "chase_exit", "scaled_ladder", "twap"])
    );
    assert_eq!(caps["paused"], false);
    assert!(caps["events"]
        .as_array()
        .unwrap()
        .contains(&json!("intent")));
    let _ = std::fs::remove_dir_all(dir);
}

/// The same `client_id` is the same task; another body under it is a conflict; a refused one can
/// be sent again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_client_id_never_trades_twice() {
    let (state, addr, dir) = serve(5_000.0, &[]).await;
    let (status, first) = intent(addr, maker_body("once", 50.0)).await;
    assert_eq!(status, 200, "{first}");
    let first = data_of(&first);
    let (status, again) = intent(addr, maker_body("once", 50.0)).await;
    assert_eq!(status, 200, "{again}");
    let again = data_of(&again);
    assert_eq!(again["deduplicated"], true);
    assert_eq!(again["status"], "deduplicated");
    assert_eq!(again["task_id"], first["task_id"]);
    assert_eq!(again["intent_id"], first["intent_id"]);
    assert!(again["first_seen_ms"].as_u64().is_some());
    let (status, body) = intent(addr, maker_body("once", 60.0)).await;
    assert_eq!(
        (status, code_of(&body).as_str()),
        (409, "client_id_conflict"),
        "{body}"
    );
    let (_, body) = http(addr, "GET", "/api/ext/v1/state", &[AUTH], None).await;
    assert_eq!(
        data_of(&body)["tasks"]["smart_maker"]
            .as_array()
            .map(Vec::len),
        Some(1),
        "exactly one task: {body}"
    );
    // a refusal leaves nothing behind: the same id goes through once it can
    let (status, body) = intent(addr, maker_body("retry", 6_000.0)).await;
    assert_eq!(
        (status, code_of(&body).as_str()),
        (403, "extension_cap"),
        "{body}"
    );
    let (status, body) = intent(addr, maker_body("retry", 60.0)).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(data_of(&body)["deduplicated"], false);
    // the activity log names the repeat
    assert!(state.ext.activity().iter().any(|a| a
        .reason
        .as_deref()
        .is_some_and(|r| r.starts_with("deduplicated"))));
    let _ = std::fs::remove_dir_all(dir);
}

/// Every refusal has its status and its code.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn every_refusal_has_an_exact_code() {
    let (_, addr, dir) = serve(500.0, &["xyz:SOAK1", "xyz:SOAK3"]).await;
    let ok = |change: &dyn Fn(&mut Value)| {
        let mut body = maker_body("v-1", 50.0);
        change(&mut body);
        body
    };
    let cases: Vec<(&str, Value, u16, &str)> = vec![
        ("not an object", json!([1]), 400, "bad_request"),
        (
            "no intent",
            json!({ "client_id": "v", "coin": COIN }),
            400,
            "bad_request",
        ),
        (
            "unknown intent",
            ok(&|b| b["intent"] = json!("iceberg")),
            400,
            "unknown_intent",
        ),
        (
            "unknown field",
            ok(&|b| b["colour"] = json!("red")),
            400,
            "bad_request",
        ),
        (
            "no client id",
            ok(&|b| {
                b.as_object_mut().unwrap().remove("client_id");
            }),
            400,
            "bad_request",
        ),
        (
            "bad client id",
            ok(&|b| b["client_id"] = json!("a b\"c")),
            400,
            "bad_request",
        ),
        (
            "empty client id",
            ok(&|b| b["client_id"] = json!("")),
            400,
            "bad_request",
        ),
        (
            "no coin",
            ok(&|b| {
                b.as_object_mut().unwrap().remove("coin");
            }),
            400,
            "bad_request",
        ),
        (
            "no side",
            ok(&|b| {
                b.as_object_mut().unwrap().remove("side");
            }),
            400,
            "bad_request",
        ),
        (
            "bad side",
            ok(&|b| b["side"] = json!("long")),
            400,
            "bad_request",
        ),
        (
            "no size",
            ok(&|b| {
                b.as_object_mut().unwrap().remove("size_usd");
            }),
            400,
            "bad_request",
        ),
        (
            "both sizes",
            ok(&|b| b["size"] = json!(2)),
            400,
            "bad_request",
        ),
        (
            "negative size",
            ok(&|b| b["size_usd"] = json!(-5)),
            400,
            "bad_request",
        ),
        (
            "size as text",
            ok(&|b| b["size_usd"] = json!("50")),
            400,
            "bad_request",
        ),
        (
            "anti_snipe as text",
            ok(&|b| b["anti_snipe"] = json!("yes")),
            400,
            "bad_request",
        ),
        (
            "slippage too big",
            ok(&|b| b["max_slippage_bps"] = json!(20_000)),
            400,
            "bad_request",
        ),
        (
            "tp without sl",
            ok(&|b| b["tp_pct"] = json!(2)),
            400,
            "bad_request",
        ),
        (
            "sl too far",
            ok(&|b| b["sl_pct"] = json!(60)),
            400,
            "bad_request",
        ),
        (
            "stop on a reduce-only order",
            ok(&|b| {
                b["reduce_only"] = json!(true);
                b["sl_pct"] = json!(1);
            }),
            400,
            "bad_request",
        ),
        (
            "offset out of range",
            ok(&|b| b["offset_ticks"] = json!(50)),
            400,
            "bad_request",
        ),
        (
            "levels on a maker",
            ok(&|b| b["levels"] = json!(5)),
            400,
            "unsupported_parameter",
        ),
        (
            "duration on a maker",
            ok(&|b| b["duration_min"] = json!(5)),
            400,
            "unsupported_parameter",
        ),
        (
            "ladder with slippage",
            json!({ "intent": "scaled_ladder", "client_id": "v-2", "coin": COIN, "side": "buy", "size_usd": 90, "max_slippage_bps": 20 }),
            400,
            "unsupported_parameter",
        ),
        (
            "ladder with the shield",
            json!({ "intent": "scaled_ladder", "client_id": "v-2", "coin": COIN, "side": "buy", "size_usd": 90, "anti_snipe": true }),
            400,
            "unsupported_parameter",
        ),
        (
            "ladder in contracts",
            json!({ "intent": "scaled_ladder", "client_id": "v-2", "coin": COIN, "side": "buy", "size": 9 }),
            400,
            "unsupported_parameter",
        ),
        (
            "ladder reduce-only",
            json!({ "intent": "scaled_ladder", "client_id": "v-2", "coin": COIN, "side": "buy", "size_usd": 90, "reduce_only": true }),
            400,
            "unsupported_parameter",
        ),
        (
            "ladder with one level",
            json!({ "intent": "scaled_ladder", "client_id": "v-2", "coin": COIN, "side": "buy", "size_usd": 90, "levels": 1 }),
            400,
            "bad_request",
        ),
        (
            "ladder with half a range",
            json!({ "intent": "scaled_ladder", "client_id": "v-2", "coin": COIN, "side": "buy", "size_usd": 90, "range": { "start_bps": 10 } }),
            400,
            "bad_request",
        ),
        (
            "ladder with mixed range",
            json!({ "intent": "scaled_ladder", "client_id": "v-2", "coin": COIN, "side": "buy", "size_usd": 90, "range": { "start_bps": 10, "end_px": 9 } }),
            400,
            "bad_request",
        ),
        (
            "ladder distribution",
            json!({ "intent": "scaled_ladder", "client_id": "v-2", "coin": COIN, "side": "buy", "size_usd": 90, "distribution": "wavy" }),
            400,
            "bad_request",
        ),
        (
            "ladder skew",
            json!({ "intent": "scaled_ladder", "client_id": "v-2", "coin": COIN, "side": "buy", "size_usd": 90, "skew": 50 }),
            400,
            "bad_request",
        ),
        (
            "twap no duration",
            json!({ "intent": "twap", "client_id": "v-3", "coin": COIN, "side": "buy", "size_usd": 300 }),
            400,
            "bad_request",
        ),
        (
            "twap too short",
            json!({ "intent": "twap", "client_id": "v-3", "coin": COIN, "side": "buy", "size_usd": 300, "duration_min": 0.5 }),
            400,
            "bad_request",
        ),
        (
            "twap too long",
            json!({ "intent": "twap", "client_id": "v-3", "coin": COIN, "side": "buy", "size_usd": 300, "duration_min": 2000 }),
            400,
            "bad_request",
        ),
        (
            "twap too many slices",
            json!({ "intent": "twap", "client_id": "v-3", "coin": COIN, "side": "buy", "size_usd": 300, "duration_min": 30, "slices": 500 }),
            400,
            "bad_request",
        ),
        (
            "twap slices too fast",
            json!({ "intent": "twap", "client_id": "v-3", "coin": COIN, "side": "buy", "size_usd": 300, "duration_min": 1, "slices": 20 }),
            400,
            "bad_request",
        ),
        (
            "twap reduce-only",
            json!({ "intent": "twap", "client_id": "v-3", "coin": COIN, "side": "buy", "size_usd": 300, "duration_min": 5, "reduce_only": true }),
            400,
            "unsupported_parameter",
        ),
        (
            "exit with the shield",
            json!({ "intent": "chase_exit", "client_id": "v-4", "coin": COIN, "anti_snipe": true }),
            400,
            "unsupported_parameter",
        ),
        (
            "exit with a stop",
            json!({ "intent": "chase_exit", "client_id": "v-4", "coin": COIN, "sl_pct": 2 }),
            400,
            "unsupported_parameter",
        ),
        (
            "exit not reduce-only",
            json!({ "intent": "chase_exit", "client_id": "v-4", "coin": COIN, "reduce_only": false }),
            400,
            "unsupported_parameter",
        ),
        (
            "exit fraction above one",
            json!({ "intent": "chase_exit", "client_id": "v-4", "coin": COIN, "fraction": 2 }),
            400,
            "bad_request",
        ),
        (
            "exit two sizes",
            json!({ "intent": "chase_exit", "client_id": "v-4", "coin": COIN, "fraction": 0.5, "size": 1 }),
            400,
            "bad_request",
        ),
        (
            "over the cap",
            ok(&|b| b["size_usd"] = json!(900)),
            403,
            "extension_cap",
        ),
        (
            "market not allowed",
            ok(&|b| b["coin"] = json!("SOAK2")),
            403,
            "coin_not_allowed",
        ),
        (
            "under ten dollars",
            ok(&|b| b["size_usd"] = json!(5)),
            409,
            "refused",
        ),
    ];
    for (name, body, status, code) in cases {
        let (got, answer) = intent(addr, body).await;
        assert_eq!(
            (got, code_of(&answer).as_str()),
            (status, code),
            "{name}: {answer}"
        );
        let error = &serde_json::from_str::<Value>(&answer).unwrap()["error"];
        assert!(
            error["message"].as_str().is_some_and(|m| !m.is_empty()),
            "{name}: {answer}"
        );
    }
    // an unknown market is the desk's, not the parser's
    let (status, body) = intent(addr, ok(&|b| b["coin"] = json!("xyz:SOAK3"))).await;
    assert_eq!(status, 200, "xyz:SOAK3 is allowed and known: {body}");
    // missing and wrong methods
    let (status, body) = http(addr, "PUT", "/api/ext/v1/intents", &[AUTH], Some("{}")).await;
    assert_eq!(
        (status, code_of(&body).as_str()),
        (405, "method_not_allowed")
    );
    let (status, body) = http(addr, "GET", "/api/ext/v1/intents/nobody", &[AUTH], None).await;
    assert_eq!(
        (status, code_of(&body).as_str()),
        (404, "intent_not_found"),
        "{body}"
    );
    let (status, body) = http(addr, "POST", "/api/ext/v1/intents", &[AUTH], Some("{oops")).await;
    assert_eq!((status, code_of(&body).as_str()), (400, "bad_request"));
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unknown_market_is_a_404() {
    let (_, addr, dir) = serve(5_000.0, &[]).await;
    let mut body = maker_body("u-1", 50.0);
    body["coin"] = json!("NOPE");
    let (status, answer) = intent(addr, body).await;
    assert_eq!(
        (status, code_of(&answer).as_str()),
        (404, "unknown_market"),
        "{answer}"
    );
    let _ = std::fs::remove_dir_all(dir);
}

/// DELETE cancels by either name; the Read-Only token can read intents and never change one.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn delete_cancels_and_the_read_token_only_reads() {
    let (_, addr, dir) = serve(5_000.0, &[]).await;
    let (_, body) = intent(addr, maker_body("d-1", 50.0)).await;
    let id = data_of(&body)["intent_id"].as_str().unwrap().to_string();
    let path = format!("/api/ext/v1/intents/{id}");
    let (status, body) = http(addr, "DELETE", &path, &[AUTH_READ], None).await;
    assert_eq!(
        (status, code_of(&body).as_str()),
        (403, "insufficient_scope")
    );
    let (status, body) = http(addr, "POST", "/api/ext/v1/pause", &[AUTH_READ], Some("")).await;
    assert_eq!(
        (status, code_of(&body).as_str()),
        (403, "insufficient_scope")
    );
    let (status, body) = http(
        addr,
        "POST",
        "/api/ext/v1/intents",
        &[AUTH_READ],
        Some(&maker_body("r", 50.0).to_string()),
    )
    .await;
    assert_eq!(
        (status, code_of(&body).as_str()),
        (403, "insufficient_scope")
    );
    let (status, body) = http(addr, "DELETE", &path, &[AUTH], None).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(data_of(&body)["cancel_requested"], true);
    // the engine ends within a second or two
    let mut state = Value::Null;
    for _ in 0..40 {
        let (_, body) = http(addr, "GET", "/api/ext/v1/intents/d-1", &[AUTH_READ], None).await;
        state = data_of(&body)["state"].clone();
        if state == "canceled" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    assert_eq!(state, "canceled");
    let (status, body) = http(addr, "DELETE", "/api/ext/v1/intents/nobody", &[AUTH], None).await;
    assert_eq!((status, code_of(&body).as_str()), (404, "intent_not_found"));
    let _ = std::fs::remove_dir_all(dir);
}

/// PAUSE BOTS over the API: new intents (and the older routes' new tasks) are refused with their
/// own code, the pause shows in `/state` and `/capabilities`, closes still go, RESUME lets
/// intents in again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pause_refuses_new_intents_with_a_clear_code() {
    let (state, addr, dir) = serve(5_000.0, &[]).await;
    let (_, body) = intent(addr, maker_body("p-1", 50.0)).await;
    assert_eq!(data_of(&body)["state"], "working");
    let (status, body) = post(addr, "/api/ext/v1/pause", json!({})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(data_of(&body)["paused"], true);
    assert_eq!(data_of(&body)["held"], 1);
    assert!(state.ext.flags.is_paused());
    let (status, body) = intent(addr, maker_body("p-2", 50.0)).await;
    assert_eq!(
        (status, code_of(&body).as_str()),
        (409, "bots_paused"),
        "{body}"
    );
    assert!(
        serde_json::from_str::<Value>(&body).unwrap()["error"]["hint"]
            .as_str()
            .unwrap()
            .contains("resume")
    );
    let (status, body) = post(
        addr,
        "/api/ext/v1/signals",
        json!({ "signal_id": "p-s", "action": "maker_buy", "coin": COIN, "size_usd": 50 }),
    )
    .await;
    assert_eq!(
        (status, code_of(&body).as_str()),
        (409, "bots_paused"),
        "{body}"
    );
    let (status, body) = post(
        addr,
        "/api/ext/v1/tasks/maker",
        json!({ "coin": COIN, "side": "buy", "usd": 50 }),
    )
    .await;
    assert_eq!(
        (status, code_of(&body).as_str()),
        (409, "bots_paused"),
        "{body}"
    );
    let (_, body) = http(addr, "GET", "/api/ext/v1/state", &[AUTH_READ], None).await;
    assert_eq!(data_of(&body)["bots"]["paused"], true);
    let (_, body) = http(addr, "GET", "/api/ext/v1/capabilities", &[AUTH_READ], None).await;
    assert_eq!(data_of(&body)["paused"], true);
    // what closes still goes
    let (status, body) = post(addr, "/api/ext/v1/emergency/cancel-all", json!({})).await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = post(
        addr,
        "/api/ext/v1/signals",
        json!({ "signal_id": "p-c", "action": "cancel_all" }),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    // (1.3.0) CANCEL ALL was pressed on the hold, here with the token itself: from there a person lets the bots go on,
    // not the token (the_kill_switch_is_lifted_by_a_person_and_not_with_a_token)
    let (status, body) = post(addr, "/api/ext/v1/resume", json!({})).await;
    assert_eq!(
        (status, code_of(&body).as_str()),
        (403, "person_only"),
        "{body}"
    );
    // the same signal that was refused goes through after RESUME (a refusal is forgotten)
    let cookie = format!("kerf_ui_{}={}", addr.port(), state.session.secret());
    let (status, body) = http(
        addr,
        "POST",
        "/api/bots/resume",
        &[("Cookie", cookie.as_str())],
        Some("{}"),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert!(!state.ext.flags.is_paused());
    let (status, body) = post(
        addr,
        "/api/ext/v1/signals",
        json!({ "signal_id": "p-s", "action": "maker_buy", "coin": COIN, "size_usd": 50 }),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = intent(addr, maker_body("p-2", 50.0)).await;
    assert_eq!(status, 200, "{body}");
    let _ = std::fs::remove_dir_all(dir);
}

/// The page's chip uses the desk's own session routes: pause, resume, cancel one task.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_chip_pauses_and_cancels_through_the_desks_own_session() {
    let (state, addr, dir) = serve(5_000.0, &[]).await;
    let (_, body) = intent(addr, maker_body("ui-1", 50.0)).await;
    let task = data_of(&body)["task_id"].as_u64().unwrap();
    let cookie = format!("kerf_ui_{}={}", addr.port(), state.session.secret());
    let ui = |path: &'static str, body: Value| {
        let cookie = cookie.clone();
        async move {
            http(
                addr,
                "POST",
                path,
                &[("Cookie", cookie.as_str())],
                Some(&body.to_string()),
            )
            .await
        }
    };
    let (status, body) = ui("/api/bots/pause", json!({})).await;
    assert_eq!(status, 200, "{body}");
    assert!(state.ext.flags.is_paused());
    let (status, _) = ui("/api/bots/resume", json!({})).await;
    assert_eq!(status, 200);
    assert!(!state.ext.flags.is_paused());
    let (status, body) = ui("/api/bots/cancel", json!({ "id": task })).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(data_of(&body)["cancel_requested"], true);
    let (status, body) = ui("/api/bots/cancel", json!({ "id": 9999 })).await;
    assert_eq!(status, 400, "{body}");
    // no session, no pause: the tokens are not the page's
    let (status, _) = http(addr, "POST", "/api/bots/pause", &[AUTH], Some("{}")).await;
    assert_ne!(status, 200);
    let _ = std::fs::remove_dir_all(dir);
}

/// Opens a WebSocket on the stream with a raw handshake.
async fn ws_connect(addr: std::net::SocketAddr, path: &str) -> (tokio::net::TcpStream, u16) {
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let mut request = format!("GET {path} HTTP/1.1\r\nHost: {addr}\r\n");
    for (name, value) in UPGRADE.iter().chain(&[AUTH]) {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    request.push_str("\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        let mut byte = [0u8; 1];
        match tokio::time::timeout(crate::test_timing::fuse_secs(5), stream.read(&mut byte)).await {
            Ok(Ok(1)) => head.push(byte[0]),
            _ => break,
        }
    }
    let status = String::from_utf8_lossy(&head)
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    (stream, status)
}

/// The next text frame's JSON (pings skipped), within `limit`.
async fn ws_json(stream: &mut tokio::net::TcpStream, limit: Duration) -> Option<Value> {
    loop {
        let mut head = [0u8; 2];
        tokio::time::timeout(
            crate::test_timing::fuse(limit),
            stream.read_exact(&mut head),
        )
        .await
        .ok()?
        .ok()?;
        let opcode = head[0] & 0x0f;
        let mut len = (head[1] & 0x7f) as u64;
        if len == 126 {
            let mut more = [0u8; 2];
            stream.read_exact(&mut more).await.ok()?;
            len = u16::from_be_bytes(more) as u64;
        } else if len == 127 {
            let mut more = [0u8; 8];
            stream.read_exact(&mut more).await.ok()?;
            len = u64::from_be_bytes(more);
        }
        let mut payload = vec![0u8; len as usize];
        stream.read_exact(&mut payload).await.ok()?;
        match opcode {
            0x1 => return serde_json::from_slice(&payload).ok(),
            0x8 => return None,
            _ => continue,
        }
    }
}

/// Accepted, working, done on the stream for an intent; a refusal of a well-formed intent as a
/// `refused` event with its code; the pause as a `bots` event.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_stream_carries_the_intents_events() {
    let (_, addr, dir) = serve(500.0, &[]).await;
    let (mut socket, status) = ws_connect(addr, "/api/ext/v1/stream?topics=intent,bots").await;
    assert_eq!(status, 101);
    let hello = ws_json(&mut socket, Duration::from_secs(5))
        .await
        .expect("hello");
    assert_eq!(hello["type"], "hello");
    assert_eq!(hello["topics"], json!(["intent", "bots"]));

    let (status, _) = intent(addr, maker_body("e-1", 50.0)).await;
    assert_eq!(status, 200);
    let (status, _) = intent(addr, maker_body("e-2", 900.0)).await;
    assert_eq!(status, 403);
    post(addr, "/api/ext/v1/pause", json!({})).await;
    http(addr, "DELETE", "/api/ext/v1/intents/e-1", &[AUTH], None).await;
    post(addr, "/api/ext/v1/resume", json!({})).await;

    let mut seen: Vec<(String, Value)> = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        let Some(message) = ws_json(&mut socket, Duration::from_secs(5)).await else {
            break;
        };
        let kind = message["type"].as_str().unwrap_or("").to_string();
        let event = message["data"]["event"].as_str().unwrap_or("").to_string();
        seen.push((format!("{kind}:{event}"), message["data"].clone()));
        let names: Vec<&str> = seen.iter().map(|(n, _)| n.as_str()).collect();
        if names.contains(&"intent:done")
            && names.iter().filter(|n| n.starts_with("bots:")).count() >= 2
        {
            break;
        }
    }
    let names: Vec<&str> = seen.iter().map(|(n, _)| n.as_str()).collect();
    assert!(names.contains(&"intent:accepted"), "{names:?}");
    assert!(names.contains(&"intent:refused"), "{names:?}");
    assert!(names.contains(&"intent:done"), "{names:?}");
    assert_eq!(
        names.iter().filter(|n| n.starts_with("bots:")).count(),
        2,
        "pause and resume: {names:?}"
    );
    let (_, refused) = seen.iter().find(|(n, _)| n == "intent:refused").unwrap();
    assert_eq!(refused["code"], "extension_cap");
    assert_eq!(refused["client_id"], "e-2");
    assert!(
        refused["reason"].as_str().unwrap().contains("limit"),
        "{refused}"
    );
    let (_, accepted) = seen.iter().find(|(n, _)| n == "intent:accepted").unwrap();
    assert_eq!(
        (accepted["client_id"].clone(), accepted["intent"].clone()),
        (json!("e-1"), json!("smart_maker"))
    );
    let (_, done) = seen.iter().find(|(n, _)| n == "intent:done").unwrap();
    assert_eq!(done["state"], "canceled");
    let _ = std::fs::remove_dir_all(dir);
}

// What each parameter becomes in the desk's own request

fn request(body: Value) -> ApiRequest {
    parse(&body).expect("a valid intent").request
}

#[test]
fn a_smart_maker_intent_becomes_the_buttons_task() {
    let ApiRequest::ChaseStart(p) = request(json!({
        "intent": "smart_maker", "client_id": "a", "coin": "BTC", "side": "sell", "size_usd": 250,
        "anti_snipe": false, "max_slippage_bps": 25, "reduce_only": false, "sl_pct": 1.5, "tp_pct": 3,
        "offset_ticks": 2, "slice_usd": 100, "stealth": true, "zero_overfill": true,
        "urgency": "urgent"
    })) else {
        panic!("a Smart Maker");
    };
    assert_eq!(p.urgency, Some(hl_engines::urgency::Urgency::Urgent));
    assert_eq!(
        (p.coin.as_str(), p.is_buy, p.usd, p.size),
        ("BTC", false, Some(250.0), None)
    );
    assert_eq!(
        (p.shield_enabled, p.max_chase_bps, p.reduce_only),
        (Some(false), 25.0, false)
    );
    assert_eq!(
        (p.offset_ticks, p.slice_usd, p.stealth, p.zero_overfill),
        (2, Some(100.0), true, true)
    );
    let stop = p.exchange_stop.expect("an exchange stop");
    assert_eq!((stop.stop_pct, stop.tp_pct), (Some(1.5), Some(3.0)));
    // the defaults: shield at the desk's default, 50 bps, no stop
    let ApiRequest::ChaseStart(p) = request(json!({
        "intent": "smart_maker", "client_id": "a", "coin": "BTC", "side": "buy", "size": 0.01
    })) else {
        panic!("a Smart Maker");
    };
    assert_eq!(
        (p.usd, p.size, p.shield_enabled, p.max_chase_bps),
        (None, Some(0.01), None, 50.0)
    );
    assert!(p.exchange_stop.is_none() && !p.reduce_only && !p.split);
    assert_eq!(p.urgency, None, "no urgency: the passive order of 1.2");
    assert!(parse(&json!({
        "intent": "smart_maker", "client_id": "a", "coin": "BTC", "side": "buy", "size": 0.01,
        "urgency": "soon"
    }))
    .is_err());
    assert!(
        parse(&json!({
            "intent": "chase_exit", "client_id": "a", "coin": "BTC", "urgency": "urgent"
        }))
        .is_err(),
        "urgency is a Smart Maker parameter"
    );
    // reduce-only passes as it is
    let ApiRequest::ChaseStart(p) = request(json!({
        "intent": "smart_maker", "client_id": "a", "coin": "BTC", "side": "sell", "size_usd": 50, "reduce_only": true
    })) else {
        panic!("a Smart Maker");
    };
    assert!(p.reduce_only);
}

#[test]
fn a_chase_exit_intent_becomes_the_exit_button() {
    let ApiRequest::ChaseExit(p) = request(json!({
        "intent": "chase_exit", "client_id": "a", "coin": "ETH", "fraction": 0.25, "max_slippage_bps": 40
    })) else {
        panic!("a chase exit");
    };
    assert_eq!(
        (p.coin.as_str(), p.fraction, p.max_chase_bps),
        ("ETH", 0.25, Some(40.0))
    );
    let ApiRequest::ChaseExit(p) =
        request(json!({ "intent": "chase_exit", "client_id": "a", "coin": "ETH" }))
    else {
        panic!("a chase exit");
    };
    assert_eq!(
        (p.fraction, p.max_chase_bps),
        (1.0, None),
        "the whole position, as far as the touch goes"
    );
}

#[test]
fn a_scaled_ladder_intent_becomes_the_ladder_form() {
    let ApiRequest::LadderStart(p) = request(json!({
        "intent": "scaled_ladder", "client_id": "a", "coin": "BTC", "side": "buy", "size_usd": 600,
        "levels": 8, "range": { "start_bps": 15, "end_bps": 150 }, "distribution": "exponential", "skew": 4,
        "sl_pct": 4, "tp_pct": 0.5
    })) else {
        panic!("a ladder");
    };
    assert_eq!((p.total_usd, p.orders, p.is_buy), (600.0, 8, true));
    assert_eq!(
        (p.start_bps, p.end_bps, p.start_px, p.end_px),
        (15.0, 150.0, None, None)
    );
    assert_eq!((p.profile, p.skew), (Profile::Exponential, 4.0));
    assert_eq!(p.tp_bps, Some(50.0), "0.5 % is 50 bps from each fill");
    assert_eq!(p.exchange_stop.and_then(|s| s.stop_pct), Some(4.0));
    assert!(
        !p.limit && p.risk_usd.is_none(),
        "post-only, sized in dollars"
    );
    let ApiRequest::LadderStart(p) = request(json!({
        "intent": "scaled_ladder", "client_id": "a", "coin": "BTC", "side": "sell", "size_usd": 300,
        "range": { "start_px": 101, "end_px": 110 }
    })) else {
        panic!("a ladder");
    };
    assert_eq!(
        (p.start_px, p.end_px, p.orders, p.profile),
        (Some(101.0), Some(110.0), 6, Profile::Flat)
    );
}

#[test]
fn a_twap_intent_becomes_the_passive_twap() {
    let ApiRequest::TwapStart(p) = request(json!({
        "intent": "twap", "client_id": "a", "coin": "BTC", "side": "buy", "size_usd": 3000, "duration_min": 30,
        "slices": 15, "anti_snipe": true, "max_slippage_bps": 12, "sl_pct": 2, "randomize": false,
        "price_guard": 100000, "max_spread_bps": 8
    })) else {
        panic!("a TWAP");
    };
    assert_eq!(
        (p.usd, p.duration_min, p.is_buy),
        (Some(3000.0), 30.0, true)
    );
    assert_eq!(p.slice_interval_s, Some(120.0), "15 slices over 30 minutes");
    assert_eq!(
        (p.shield_enabled, p.max_chase_bps, p.randomize),
        (Some(true), 12.0, false)
    );
    assert_eq!(
        (p.price_guard, p.max_spread_bps, p.split),
        (Some(100000.0), Some(8.0), false)
    );
    assert_eq!(p.exchange_stop.and_then(|s| s.stop_pct), Some(2.0));
    let ApiRequest::TwapStart(p) = request(json!({
        "intent": "twap", "client_id": "a", "coin": "BTC", "side": "sell", "size": 2, "duration_min": 60
    })) else {
        panic!("a TWAP");
    };
    assert_eq!(
        (
            p.size,
            p.usd,
            p.slice_interval_s,
            p.randomize,
            p.max_chase_bps
        ),
        (Some(2.0), None, None, true, 50.0)
    );
}

/// The fingerprint is the body without its `client_id`: the key order does not matter, a changed
/// value does.
#[test]
fn the_fingerprint_follows_the_content() {
    let a = intent_fingerprint(&json!({ "client_id": "x", "coin": "BTC", "size_usd": 5 }));
    let b = intent_fingerprint(&json!({ "size_usd": 5, "client_id": "y", "coin": "BTC" }));
    let c = intent_fingerprint(&json!({ "client_id": "x", "coin": "BTC", "size_usd": 6 }));
    assert_eq!(a, b);
    assert_ne!(a, c);
}

/// `--api` and `--mcp-server`: on for this run whatever the saved switches say, the tokens made
/// next to the config, the page unable to switch them off, and nothing written into the saved
/// settings.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_run_flags_turn_the_api_and_mcp_on_for_the_run_only() {
    let dir = std::env::temp_dir().join(format!(
        "kerf-run-flags-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = Config {
        path: dir.join(DEFAULT_CONFIG_FILE),
        ..Config::default()
    };
    assert!(!cfg.extensions.enabled);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let state = api::offline_state(cfg.clone(), addr);
    let router = api::router(state.clone());
    tokio::spawn(async move { axum::serve(listener, router).await });

    // off until asked for: no token exists, and the API answers 404
    assert!(state.ext.token.read().unwrap().is_none());
    let (status, body) = http(addr, "GET", "/api/ext/v1/capabilities", &[AUTH], None).await;
    assert_eq!((status, code_of(&body).as_str()), (404, "disabled"));
    assert!(!state.ext.flags.is_api_on() && !state.ext.forced());

    state.ext.force_on(&cfg).unwrap();
    assert!(state.ext.forced() && state.ext.flags.is_api_on());
    let trade = state
        .ext
        .token
        .read()
        .unwrap()
        .clone()
        .expect("a Trade token was made");
    let read = state
        .ext
        .read_token
        .read()
        .unwrap()
        .clone()
        .expect("a Read-Only token was made");
    assert_ne!(trade, read);
    assert_eq!(
        std::fs::read_to_string(cfg.ext_token_path())
            .unwrap()
            .trim(),
        trade
    );
    assert_eq!(
        std::fs::read_to_string(cfg.ext_read_token_path())
            .unwrap()
            .trim(),
        read
    );
    let bearer = format!("Bearer {trade}");
    let (status, body) = http(
        addr,
        "GET",
        "/api/ext/v1/capabilities",
        &[("Authorization", bearer.as_str())],
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(data_of(&body)["scope"], "trade");
    // the tokens stay mandatory
    let (status, _) = http(addr, "GET", "/api/ext/v1/capabilities", &[], None).await;
    assert_eq!(status, 401);

    // the page cannot switch it off, and sees that it is forced
    let cookie = state.session.cookie_header();
    let ui = |path: &'static str, body: Value| {
        let cookie = cookie.clone();
        async move {
            http(
                addr,
                "POST",
                path,
                &[("Cookie", cookie.as_str())],
                Some(&body.to_string()),
            )
            .await
        }
    };
    let (status, body) = ui("/api/extensions/config", json!({ "enabled": false })).await;
    assert_eq!(status, 400, "{body}");
    assert!(body.contains("--api"), "{body}");
    let (_, body) = ui("/api/extensions/status", json!({})).await;
    assert_eq!(
        (
            data_of(&body)["enabled"].clone(),
            data_of(&body)["forced"].clone()
        ),
        (json!(true), json!(true))
    );
    // a change of another setting does not write the run-only switch into kerf.toml
    let (status, body) = ui("/api/extensions/config", json!({ "max_order_usd": 1234 })).await;
    assert_eq!(status, 200, "{body}");
    let saved = std::fs::read_to_string(&cfg.path).unwrap();
    assert!(saved.contains("1234"), "{saved}");
    let reread = Config::load(&cfg.path).unwrap();
    assert!(
        !reread.extensions.enabled,
        "the saved switch stays off: {saved}"
    );

    // MCP: the same
    assert!(!state.mcp.settings().enabled && state.mcp.token().is_none());
    state.mcp.force_on().unwrap();
    assert!(state.mcp.settings().enabled && state.mcp.forced());
    assert!(dir.join(crate::config::MCP_TOKEN_FILE).exists());
    assert!(state
        .mcp
        .configure(Some(false), None)
        .unwrap_err()
        .contains("--mcp-server"));
    state.mcp.configure(None, Some(false)).unwrap();
    let saved = crate::mcp::McpRuntime::open(&dir).settings();
    assert!(
        !saved.enabled && !saved.read_only,
        "only read-only was saved: {saved:?}"
    );
    let _ = std::fs::remove_dir_all(dir);
}

/// (v1.2.2) A PAUSE BOTS says why it is on wherever the hold is read: the answer of the pause,
/// `GET /intents` (the hold, and the intent it holds), the refusal of a new intent, the BOTS
/// view of `/state`. RESUME takes the reason away with the hold. Found live on 2026-12-09: an
/// intent stood in `paused` for five minutes and nothing said what had paused it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pause_says_why_it_is_on() {
    let (_state, addr, dir) = serve(5_000.0, &[]).await;
    let (_, body) = intent(addr, maker_body("w-1", 50.0)).await;
    assert_eq!(data_of(&body)["state"], "working");
    let (_, body) = http(addr, "GET", "/api/ext/v1/intents", &[AUTH_READ], None).await;
    assert_eq!(data_of(&body)["pause"], Value::Null, "{body}");

    let (status, body) = post(addr, "/api/ext/v1/pause", json!({})).await;
    assert_eq!(status, 200, "{body}");
    let pause = data_of(&body)["pause"].clone();
    assert_eq!(pause["reason"], "requested", "{body}");
    assert!(pause["text"].as_str().unwrap().contains("POST /pause"));
    assert!(pause["since_ms"].as_u64().unwrap() > 0);

    let (_, body) = http(addr, "GET", "/api/ext/v1/intents", &[AUTH_READ], None).await;
    let listed = data_of(&body);
    assert_eq!(listed["paused"], true);
    assert_eq!(listed["pause"], pause, "{body}");
    let held = &listed["intents"][0];
    assert_eq!(held["state"], "paused", "{held}");
    assert!(
        held["reason"]
            .as_str()
            .unwrap()
            .starts_with("held by PAUSE BOTS: PAUSE BOTS was asked for"),
        "{held}"
    );
    let (_, body) = http(addr, "GET", "/api/ext/v1/intents/w-1", &[AUTH_READ], None).await;
    assert!(data_of(&body)["reason"]
        .as_str()
        .unwrap()
        .starts_with("held by PAUSE BOTS"));

    let (status, body) = intent(addr, maker_body("w-2", 50.0)).await;
    assert_eq!(
        (status, code_of(&body).as_str()),
        (409, "bots_paused"),
        "{body}"
    );
    let message = serde_json::from_str::<Value>(&body).unwrap()["error"]["message"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(
        message.contains("Why it is on: PAUSE BOTS was asked for"),
        "{message}"
    );
    let (_, body) = http(addr, "GET", "/api/ext/v1/state", &[AUTH_READ], None).await;
    assert_eq!(
        data_of(&body)["bots"]["pause"]["reason"],
        "requested",
        "{body}"
    );

    let (status, body) = post(addr, "/api/ext/v1/resume", json!({})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(data_of(&body)["pause"], Value::Null);
    let (_, body) = http(addr, "GET", "/api/ext/v1/intents", &[AUTH_READ], None).await;
    assert_eq!(data_of(&body)["pause"], Value::Null);
    assert_eq!(data_of(&body)["intents"][0]["state"], "working");

    // the kill switch pauses the bots too, and says it was the kill switch
    let (status, body) = post(addr, "/api/ext/v1/emergency/cancel-all", json!({})).await;
    assert_eq!(status, 200, "{body}");
    let (_, body) = http(addr, "GET", "/api/ext/v1/intents", &[AUTH_READ], None).await;
    assert_eq!(data_of(&body)["pause"]["reason"], "kill_switch", "{body}");
    assert!(data_of(&body)["pause"]["text"]
        .as_str()
        .unwrap()
        .starts_with("CANCEL ALL was pressed"));
    let _ = std::fs::remove_dir_all(dir);
}

/// (v1.3.0) What CANCEL ALL or FLATTEN ALL holds is let go by a person. `POST /resume` with the Trade token lifted it
/// too: a bot that was stopped with the kill switch could start itself again with one request. Now it is refused
/// `403 person_only`, the hold and its reason stay, and RESUME BOTS on the desk's page lifts it. A hold that was asked
/// for is lifted with the token as before; one that the kill switch found on already keeps the reason it was given and
/// is let go as the kill switch's from there (after a restart of the desk too: core_v122_tests).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_kill_switch_is_lifted_by_a_person_and_not_with_a_token() {
    let (state, addr, dir) = serve(5_000.0, &[]).await;
    let cookie = format!("kerf_ui_{}={}", addr.port(), state.session.secret());
    let ui = |path: &'static str| {
        let cookie = cookie.clone();
        async move {
            http(
                addr,
                "POST",
                path,
                &[("Cookie", cookie.as_str())],
                Some("{}"),
            )
            .await
        }
    };
    let reason = || async {
        let (_, body) = http(addr, "GET", "/api/ext/v1/intents", &[AUTH_READ], None).await;
        data_of(&body)["pause"]["reason"].clone()
    };

    // the control: a pause somebody asked for is lifted with the token
    let (status, body) = post(addr, "/api/ext/v1/pause", json!({})).await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = post(addr, "/api/ext/v1/resume", json!({})).await;
    assert_eq!(status, 200, "{body}");
    assert!(!state.ext.flags.is_paused());

    // the kill switch, pressed with the token itself (the API's CANCEL ALL): the token does not lift what it holds
    let (status, body) = post(addr, "/api/ext/v1/emergency/cancel-all", json!({})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(reason().await, "kill_switch");
    let (status, body) = post(addr, "/api/ext/v1/resume", json!({})).await;
    println!("PPV_REACHED the token's resume after the kill switch: {status}");
    assert_eq!(
        (status, code_of(&body).as_str()),
        (403, "person_only"),
        "{body}"
    );
    assert!(
        body.contains("CANCEL ALL was pressed: the kill switch holds"),
        "it says why: {body}"
    );
    assert!(
        body.contains("RESUME BOTS on the desk's page"),
        "and who lifts it: {body}"
    );
    assert!(state.ext.flags.is_paused(), "the hold stays");
    assert_eq!(reason().await, "kill_switch", "and so does its reason");
    let (status, body) = intent(addr, maker_body("k-1", 50.0)).await;
    assert_eq!(
        (status, code_of(&body).as_str()),
        (409, "bots_paused"),
        "{body}"
    );
    // asking for a pause on top of it does not make the hold the token's
    let (status, body) = post(addr, "/api/ext/v1/pause", json!({})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(reason().await, "kill_switch");
    let (status, body) = post(addr, "/api/ext/v1/resume", json!({})).await;
    assert_eq!(
        (status, code_of(&body).as_str()),
        (403, "person_only"),
        "{body}"
    );
    assert!(state.ext.flags.is_paused());
    // the person lifts it, on the desk's page
    let (status, body) = ui("/api/bots/resume").await;
    assert_eq!(status, 200, "{body}");
    assert!(!state.ext.flags.is_paused());
    let (status, body) = intent(addr, maker_body("k-2", 50.0)).await;
    assert_eq!(status, 200, "{body}");

    // the other order: the token pauses first, then the kill switch is pressed on the page. The hold keeps the reason
    // it was given, and is not the token's own to lift any more
    let (status, body) = post(addr, "/api/ext/v1/pause", json!({})).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(reason().await, "requested");
    let (status, body) = ui("/api/cancel-all").await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(reason().await, "requested", "the reason stays");
    println!("PPV_REACHED the kill switch pressed on a pause the token had asked for");
    let (status, body) = post(addr, "/api/ext/v1/resume", json!({})).await;
    assert_eq!(
        (status, code_of(&body).as_str()),
        (403, "person_only"),
        "{body}"
    );
    assert!(state.ext.flags.is_paused());
    let (status, body) = ui("/api/bots/resume").await;
    assert_eq!(status, 200, "{body}");
    assert!(!state.ext.flags.is_paused());
    let _ = std::fs::remove_dir_all(dir);
}

/// (v1.2.2) `POST /emergency/flatten-all` answers with what the run found, not only with what
/// it cancelled: on a flat account `state` is `flat`, read after the press. (The other answers -
/// `closing` with the closes sent, and 503 `account_unread` while Hyperliquid has not answered -
/// need an exchange: `mock_v122_tests.rs` and `core_v122_tests.rs`.)
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn flatten_all_answers_with_what_it_found() {
    let (_state, addr, dir) = serve(5_000.0, &[]).await;
    let (status, body) = post(addr, "/api/ext/v1/emergency/flatten-all", json!({})).await;
    assert_eq!(status, 200, "{body}");
    let found = data_of(&body);
    assert_eq!(found["state"], "flat", "{body}");
    assert_eq!(found["account_read"], true);
    assert_eq!(found["closes"], json!([]));
    assert_eq!(found["positions_open"], json!([]));
    assert_eq!(found["unread_dexs"], json!([]));
    assert!(found["message"]
        .as_str()
        .unwrap()
        .contains("holds no position"));
    // what the press cancelled is still said beside it
    assert!(found["engines"].is_u64() && found["orders"].is_u64() && found["epoch"].is_u64());
    // the same through a signal
    let (status, body) = post(
        addr,
        "/api/ext/v1/signals",
        json!({ "signal_id": "f-1", "action": "flatten_all" }),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let _ = std::fs::remove_dir_all(dir);
}

/// (v1.2.2) The statuses of the two new refusals.
#[test]
fn the_new_refusals_have_statuses_of_their_own() {
    let starting = refused(format!(
        "{}: the desk went LIVE 300 ms ago",
        crate::core::STARTING_UP
    ));
    assert_eq!(starting.status(), StatusCode::SERVICE_UNAVAILABLE);
    let unread = error_with(
        StatusCode::SERVICE_UNAVAILABLE,
        "account_unread",
        "positions are UNKNOWN",
        "poll",
        Some(json!({ "state": "unverified" })),
    );
    assert_eq!(unread.status(), StatusCode::SERVICE_UNAVAILABLE);
}
