// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Second look at a switch of account while a press is still at work: the desk that leaves the
//! screen finishes in the background, and no second desk of its account may start beside it.

use super::*;
use tower::ServiceExt;

const MAIN: &str = "0x00000000000000000000000000000000000000a1";
const SUB: &str = "0x00000000000000000000000000000000000000a2";

async fn send(state: &Shared, method: &str, uri: &str, body: Value) -> (StatusCode, Value) {
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .header(HOST, "127.0.0.1:8787")
        .header(COOKIE, state.session.cookie_header())
        .header(CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = router(state.clone()).oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

/// Main on screen with work of its own, then Sub on screen: Main's desk goes on in the background.
async fn main_left_working() -> Shared {
    let dir = std::env::temp_dir().join(format!(
        "kerf-exits-review-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let mut cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        network: Network::Mainnet,
        ..Config::default()
    };
    for (name, address) in [("Main", MAIN), ("Sub", SUB)] {
        cfg.save_account(Network::Mainnet, name, address).unwrap();
    }
    cfg.save().unwrap();
    let state = offline_state(cfg, "127.0.0.1:8787".parse().unwrap());
    for (uri, body) in [
        ("/api/accounts/select", json!({ "address": MAIN })),
        (
            "/api/chase/start",
            json!({ "coin": "xyz:SOAK1", "is_buy": true, "usd": 200 }),
        ),
        ("/api/accounts/select", json!({ "address": SUB })),
    ] {
        let (status, answer) = send(&state, "POST", uri, body).await;
        assert_eq!(status, StatusCode::OK, "{uri}: {answer}");
    }
    state
}

async fn desks_of(state: &Shared, address: &str) -> usize {
    let (status, listed) = send(state, "GET", "/api/desks", Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    let rows = listed["data"]["desks"].as_array().cloned();
    rows.unwrap_or_default()
        .iter()
        .filter(|row| row["address"] == address)
        .count()
}

/// Back to the account by the header's list: the desk that waited comes to the front, one desk.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn selecting_the_account_again_brings_the_same_desk_back() {
    let state = main_left_working().await;
    let (status, back) = send(
        &state,
        "POST",
        "/api/accounts/select",
        json!({ "address": MAIN }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{back}");
    assert_eq!(back["data"]["resumed"], true, "{back}");
    assert_eq!(desks_of(&state, MAIN).await, 1);
}

/// Back to the account by its address (Setup -> Account, `POST /api/onboarding/account`): the desk
/// in the background still closes positions and cancels orders of that account, and a second one
/// comes up beside it. What the person opens on the new desk, the run of the old one closes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn binding_the_account_again_does_not_start_a_second_desk_beside_the_old_one() {
    let state = main_left_working().await;
    let (_, answer) = send(
        &state,
        "POST",
        "/api/onboarding/account",
        json!({ "address": MAIN }),
    )
    .await;
    assert!(desks_of(&state, MAIN).await <= 1, "two desks: {answer}");
}
