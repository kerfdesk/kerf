// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Audit of 1.3.0, part B (a33653c, RC9.3): what part A only read of the signed webhook (`POST /api/hook/v1/signals`).
//! Over real sockets on the desk's offline core (PAPER, no network). A child module of `ext_api`.
//! Wiring and run: tests2/README-B.md.

use super::*;
use crate::api;
use crate::config::{Config, DEFAULT_CONFIG_FILE};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const SECRET: &str = "audit-130-b-0123456789abcdef0123456789abcdef0123456789abcdef";
/// The market the offline core has selected, so its book is always followed (mid 17.30).
const COIN: &str = "xyz:SOAK1";

async fn serve(max_order_usd: f64) -> std::net::SocketAddr {
    let dir = std::env::temp_dir().join(format!(
        "kerf-audit-130c-hook-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let mut cfg = Config {
        path: dir.join(DEFAULT_CONFIG_FILE),
        ..Config::default()
    };
    cfg.extensions.enabled = true;
    cfg.extensions.webhook = true;
    cfg.extensions.max_order_usd = max_order_usd;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let state = api::offline_state(cfg, addr);
    *state.ext.hook.secret.write().unwrap() = Some(SECRET.to_string());
    let router = api::router(state.clone());
    tokio::spawn(async move { axum::serve(listener, router).await });
    addr
}

fn clock_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

/// One request to the webhook: `sign` none sends no signature, else the timestamp it is signed for.
async fn send(
    addr: std::net::SocketAddr,
    body: &str,
    timestamp: u64,
    signature: Option<String>,
) -> (u16, Value) {
    // the webhook takes two requests a second
    tokio::time::sleep(std::time::Duration::from_millis(650)).await;
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let mut request = format!(
        "POST /api/hook/v1/signals HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\nX-Kerf-Timestamp: {timestamp}\r\n",
        body.len()
    );
    if let Some(signature) = signature {
        request.push_str(&format!("X-Kerf-Signature: {signature}\r\n"));
    }
    request.push_str("\r\n");
    request.push_str(body);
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
    let answer = text
        .split_once("\r\n\r\n")
        .and_then(|(_, b)| serde_json::from_str(b).ok())
        .unwrap_or(Value::Null);
    (status, answer)
}

async fn signed(addr: std::net::SocketAddr, body: Value) -> (u16, Value) {
    let (body, now) = (body.to_string(), clock_ms());
    let signature = hook::signature(SECRET, now, body.as_bytes());
    send(addr, &body, now, Some(signature)).await
}

fn words(answer: &Value) -> String {
    answer["error"]["message"]
        .as_str()
        .unwrap_or("")
        .to_string()
}

/// The webhook's door: no signature, a signature of another body, the same signed request a second time.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn b_hook_an_unsigned_a_wrongly_signed_and_a_repeated_request_trade_nothing() {
    let addr = serve(200.0).await;
    let body = json!({ "signal_id": "a-1", "action": "maker_buy", "coin": COIN, "size_usd": 50 })
        .to_string();
    let now = clock_ms();
    let (status, answer) = send(addr, &body, now, None).await;
    assert!(
        status == 401 || status == 403,
        "no signature: {status} {answer}"
    );
    let other = hook::signature(
        SECRET,
        now,
        b"{\"signal_id\":\"a-1\",\"action\":\"maker_buy\",\"coin\":\"xyz:SOAK1\",\"size_usd\":5}",
    );
    let (status, answer) = send(addr, &body, now, Some(other)).await;
    assert!(
        status == 401 || status == 403,
        "the signature of another body: {status} {answer}"
    );
    let stale = now - 10 * 60_000;
    let (status, answer) = send(
        addr,
        &body,
        stale,
        Some(hook::signature(SECRET, stale, body.as_bytes())),
    )
    .await;
    assert!(
        status == 401 || status == 403,
        "signed ten minutes ago: {status} {answer}"
    );
    let good = hook::signature(SECRET, now, body.as_bytes());
    let (status, first) = send(addr, &body, now, Some(good.clone())).await;
    assert_eq!(status, 200, "{first}");
    let (status, again) = send(addr, &body, now, Some(good)).await;
    assert!(
        status >= 400,
        "the same signed request a second time: {status} {again}"
    );
}

/// The webhook is held to `extensions.max_order_usd` as `/signals` is, and a signal has no field for a price or a
/// size in coins (the F-01 trick needs one). Cap $200.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn b_hook_a_signal_is_held_to_the_automation_cap_and_cannot_name_a_price_or_coins() {
    let addr = serve(200.0).await;
    let (status, answer) = signed(
        addr,
        json!({ "signal_id": "b-1", "action": "maker_buy", "coin": COIN, "size_usd": 250 }),
    )
    .await;
    assert!(
        status >= 400 && words(&answer).contains("above the $200.00 limit"),
        "$250 under a cap of $200: {status} {answer}"
    );
    for (n, extra) in [
        ("limit_px", json!(1.0)),
        ("px", json!(1.0)),
        ("size", json!(500.0)),
        ("far_px", json!(1.0)),
    ] {
        let mut body = json!({ "signal_id": format!("b-2-{n}"), "action": "maker_sell", "coin": COIN, "size_usd": 50 });
        body[n] = extra;
        let (status, answer) = signed(addr, body).await;
        assert_eq!(status, 400, "a signal with `{n}`: {answer}");
    }
    // a pair is both its legs: $150 a leg is $300
    let (status, answer) = signed(
        addr,
        json!({ "signal_id": "b-3", "action": "pair_open", "coin": COIN, "leg_b": "xyz:SOAK3", "direction": "long", "size_usd": 150 }),
    )
    .await;
    assert!(
        status >= 400 && words(&answer).contains("above the $200.00 limit"),
        "a pair of $150 a leg under a cap of $200: {status} {answer}"
    );
    // a ladder that risks $30 at a 1 % stop is about $3,000 of orders
    let (status, answer) = signed(
        addr,
        json!({ "signal_id": "b-4", "action": "ladder", "coin": COIN, "side": "buy", "max_risk_usd": 30, "sl_pct": 1.0 }),
    )
    .await;
    assert!(
        status >= 400 && words(&answer).contains("above the $200.00 limit"),
        "a ladder sized from a risk of $30 at 1 %: {status} {answer}"
    );
    // under the cap it is taken, once: the same signal_id sent again starts nothing
    let body = json!({ "signal_id": "b-5", "action": "maker_buy", "coin": COIN, "size_usd": 150 });
    let (status, first) = signed(addr, body.clone()).await;
    assert!(
        status == 200
            && first["data"]["status"] == "accepted"
            && first["data"]["deduplicated"] == false,
        "$150 under a cap of $200: {status} {first}"
    );
    let (status, again) = signed(addr, body).await;
    assert!(
        status == 200
            && again["data"]["deduplicated"] == true
            && again["data"]["task_id"] == first["data"]["task_id"],
        "the same signal again: {status} {again}"
    );
}
