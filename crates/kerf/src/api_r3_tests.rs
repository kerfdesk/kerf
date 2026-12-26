// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use tower::ServiceExt;

fn desk(port: u16) -> (Shared, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!("kerf-api-r3-{port}-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = Config {
        path: dir.join("kerf.toml"),
        ..Config::default()
    };
    (
        offline_state(cfg, format!("127.0.0.1:{port}").parse().unwrap()),
        dir,
    )
}

async fn send(state: &Shared, method: &str, uri: &str, body: Body, json_body: bool) -> Value {
    let mut request = Request::builder()
        .method(method)
        .uri(uri)
        .header(HOST, format!("127.0.0.1:{}", state.addr.port()))
        .header(COOKIE, state.session.cookie_header());
    if json_body {
        request = request.header(CONTENT_TYPE, "application/json");
    }
    let response = router(state.clone())
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 24)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

async fn post(state: &Shared, uri: &str, body: Value) -> Value {
    send(state, "POST", uri, Body::from(body.to_string()), true).await
}

/// An imported CSV is a dataset the backtest and Bar Replay run over, like a market's history.
#[tokio::test]
async fn an_imported_csv_backtests_and_replays() {
    let (state, dir) = desk(8871);
    let mut csv = String::from("timestamp,open,high,low,close,volume\n");
    let mut px = 100.0_f64;
    for i in 0..400u64 {
        let close = px + ((i * 37 % 23) as f64 - 11.0) * 0.1;
        csv.push_str(&format!(
            "{},{px},{},{},{close},{}\n",
            1_764_000_000 + i * 60,
            px.max(close) + 0.05,
            px.min(close) - 0.05,
            10 + i % 7
        ));
        px = close;
    }
    let imported = send(
        &state,
        "POST",
        "/api/import?name=sample%20bars.csv",
        Body::from(csv),
        false,
    )
    .await;
    assert_eq!(imported["ok"], true, "{imported}");
    let dataset = imported["data"]["dataset"].clone();
    assert_eq!(dataset["bars"], 400);
    assert_eq!(dataset["interval_ms"], 60_000);
    assert_eq!(dataset["name"], "sample bars.csv");
    let id = dataset["id"].as_str().unwrap().to_string();
    let listed = send(&state, "GET", "/api/import", Body::empty(), false).await;
    assert_eq!(listed["data"]["datasets"][0]["id"], json!(id));
    assert_eq!(listed["data"]["limits"]["max_datasets"], 32);
    // a backtest over it: the market says it is imported and uses the default fees
    let strategy = kerf_script::library()
        .iter()
        .find(|b| b.kind == kerf_script::BuiltinKind::Strategy)
        .unwrap();
    let backtest = post(
        &state,
        "/api/script/backtest",
        json!({ "source": strategy.source, "coin": "ignored", "interval": "1m", "bars": 300, "dataset": id }),
    )
    .await;
    assert_eq!(backtest["ok"], true, "{backtest}");
    let market = &backtest["data"]["output"]["market"];
    assert_eq!(market["name"], "sample bars.csv (imported)");
    assert_eq!(market["imported"]["id"], json!(id));
    assert!(market["fees_source"].as_str().unwrap().contains("default"));
    assert_eq!(
        backtest["data"]["output"]["time"].as_array().unwrap().len(),
        300
    );
    // Bar Replay reads the same bars
    let bars = post(
        &state,
        "/api/script/bars",
        json!({ "coin": "ignored", "interval": "1m", "bars": 120, "dataset": id }),
    )
    .await;
    assert_eq!(bars["data"]["time"].as_array().unwrap().len(), 120);
    assert_eq!(bars["data"]["closed"], 120);
    // a file that is not bars says why; an unknown dataset too
    let bad = send(
        &state,
        "POST",
        "/api/import?name=x.csv",
        Body::from("a,b\n1,2\n"),
        false,
    )
    .await;
    assert!(bad["error"].as_str().unwrap().contains("no time column"));
    let missing = post(
        &state,
        "/api/script/bars",
        json!({ "coin": "x", "interval": "1m", "dataset": "0-nope" }),
    )
    .await;
    assert_eq!(missing["ok"], false);
    let removed = post(&state, "/api/import/remove", json!({ "id": id })).await;
    assert_eq!(removed["data"]["datasets"], json!([]));
    let _ = std::fs::remove_dir_all(&dir);
}

/// The News webhook takes the signals webhook's signature first, then refuses a desk started
/// without `--allow-reference-feeds` (the tests never turn the process-wide switch on).
#[tokio::test]
async fn the_news_webhook_is_signed_and_needs_the_flag() {
    let (state, dir) = desk(8873);
    const SECRET: &str = "4f3c2b1a00112233445566778899aabbccddeeff00112233445566778899aabb";
    {
        let mut cfg = state.cfg.write().unwrap();
        cfg.extensions.enabled = true;
        cfg.extensions.webhook = true;
    }
    *state.ext.hook.secret.write().unwrap() = Some(SECRET.to_string());
    let body = br#"{"headline":"ETF inflows hit a record","coins":["BTC"],"id":"t-1"}"#;
    let send = |signed: bool| {
        let state = state.clone();
        async move {
            let ts = now_ms();
            let mut request = Request::builder()
                .method("POST")
                .uri(crate::ext_api::hook::NEWS_PATH)
                .header(HOST, format!("127.0.0.1:{}", state.addr.port()))
                .header(CONTENT_TYPE, "application/json");
            if signed {
                request = request
                    .header(crate::ext_api::hook::TIMESTAMP_HEADER, ts.to_string())
                    .header(
                        crate::ext_api::hook::SIGNATURE_HEADER,
                        crate::ext_api::hook::signature(SECRET, ts, body),
                    );
            }
            let response = router(state.clone())
                .oneshot(request.body(Body::from(&body[..])).unwrap())
                .await
                .unwrap();
            let status = response.status();
            let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
                .await
                .unwrap();
            (status, String::from_utf8_lossy(&bytes).to_string())
        }
    };
    let (status, _) = send(false).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, text) = send(true).await;
    if !hl_core::endpoints::reference_feeds_allowed() {
        assert_eq!(status, StatusCode::FORBIDDEN, "{text}");
        assert!(
            text.contains("news_off") && text.contains("--allow-reference-feeds"),
            "{text}"
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// Keep Awake is kept in kerf.toml; the rules routes answer the book.
#[tokio::test]
async fn keep_awake_and_rules_routes() {
    let (state, dir) = desk(8872);
    let on = post(&state, "/api/keep-awake", json!({ "on": true })).await;
    assert_eq!(on["data"]["on"], true, "{on}");
    #[cfg(windows)]
    assert_eq!(on["data"]["active"], true);
    let saved = std::fs::read_to_string(dir.join("kerf.toml")).unwrap();
    assert!(
        saved.contains("[keep_awake]") && saved.contains("on = true"),
        "{saved}"
    );
    let off = post(&state, "/api/keep-awake", json!({ "on": false })).await;
    assert_eq!(off["data"]["active"], false);
    let book = send(&state, "GET", "/api/rules", Body::empty(), false).await;
    assert_eq!(book["data"]["rules"], json!([]));
    assert_eq!(book["data"]["limits"]["rules"], 32);
    let refused = post(
        &state,
        "/api/rules/save",
        json!({ "rule": { "name": "x", "coin": "NOPE", "triggers": [{ "kind": "obi_above", "value": 0.3 }], "actions": [{ "kind": "alert" }] } }),
    )
    .await;
    assert!(refused["error"].as_str().unwrap().contains("NOPE"));
    let paused = post(&state, "/api/rules/pause", json!({ "paused": true })).await;
    assert_eq!(paused["data"]["paused"], true);
    let _ = std::fs::remove_dir_all(&dir);
}
