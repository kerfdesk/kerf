// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The page's route of the bots, asked over HTTP as the page asks it (LEDGER 122): the handlers had tests, the route in
//! front of them had none.

use super::*;
use axum::body::Body;
use axum::http::header::{CONTENT_TYPE, COOKIE, HOST};
use axum::http::Request;
use tower::ServiceExt;

const DESK: &str = "127.0.0.1:8787";

async fn ask(
    state: &Shared,
    method: &str,
    path: &str,
    cookie: Option<String>,
    body: Value,
) -> (StatusCode, String) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(HOST, DESK)
        .header(CONTENT_TYPE, "application/json");
    if let Some(cookie) = cookie {
        request = request.header(COOKIE, cookie);
    }
    let response = crate::api::router(state.clone())
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    (status, String::from_utf8_lossy(&bytes).to_string())
}

/// Without the browser's sign-in the route says nothing of the bots and makes none. With it, a bot is made, its token
/// is shown in that one answer, and the list has the bot and never the token. A LIVE bot is not made by a request.
#[tokio::test]
async fn the_bots_route_lists_and_makes_bots_for_the_signed_in_page_alone() {
    let dir = std::env::temp_dir().join(format!("kerf-bots-route-{}", hl_core::random_hex(6)));
    std::fs::create_dir_all(&dir).unwrap();
    let mut cfg = crate::config::Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        ..Default::default()
    };
    cfg.extensions.enabled = true;
    let state = crate::api::offline_state_in(cfg, DESK.parse().unwrap());
    let cookie = || Some(state.session.cookie_header());
    let new = json!({ "name": "route-bot", "coins": [], "max_order_usd": 100.0 });

    for method in ["GET", "POST"] {
        let (status, text) = ask(&state, method, "/api/bots", None, new.clone()).await;
        println!("PPV_REACHED {method} /api/bots with no sign-in: {status} {text}");
        assert!(status.is_client_error(), "{method}: {status} {text}");
        assert!(!text.contains("\"bots\""), "{method}: {text}");
    }
    assert!(state.bots.list().is_empty(), "nobody made a bot");

    let (status, text) = ask(&state, "POST", "/api/bots", cookie(), new).await;
    assert_eq!(status, StatusCode::OK, "{text}");
    let made: Value = serde_json::from_str(&text).unwrap();
    let token = made["token"].as_str().expect("the token, once").to_string();
    assert_eq!(made["bot"]["name"], "route-bot", "{text}");

    let (status, text) = ask(&state, "GET", "/api/bots", cookie(), Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{text}");
    let list: Value = serde_json::from_str(&text).unwrap();
    let names: Vec<&str> = list["bots"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|b| b["name"].as_str())
        .collect();
    assert_eq!(names, ["route-bot"], "{text}");
    assert!(!text.contains(&token), "the list shows a token");

    let live = json!({ "name": "live-bot", "coins": [], "mode": "live", "confirm_live": true });
    let (status, text) = ask(&state, "POST", "/api/bots", cookie(), live).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{text}");
    assert!(text.contains("live_through_checklist"), "{text}");
    assert_eq!(state.bots.list().len(), 1);
}
