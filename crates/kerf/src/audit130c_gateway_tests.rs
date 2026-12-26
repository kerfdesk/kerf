// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Audit of 1.3.0, part B (a33653c, RC9.3): the fixes that live in the gateway's routes, asked again by another way.
//! A child module of `hl_compat`. `bNN_*` asks finding NN again; a test that fails is a way round the fix.

use super::*;
use crate::bot_wall::Limits;

async fn desk() -> Shared {
    let dir = std::env::temp_dir().join(format!("kerf-b130-{}", hl_core::random_hex(6)));
    std::fs::create_dir_all(&dir).unwrap();
    let mut cfg = crate::config::Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        ..Default::default()
    };
    cfg.extensions.enabled = true;
    crate::api::offline_state_in(cfg, "127.0.0.1:1".parse().unwrap())
}

/// Findings 7 and 8, the neighbours of the proof (which held a position AND a resting order on xyz:SOAK1): only a
/// position there, then only an order that waits for a trigger there, each keeps the bot where it is; and a bot
/// that holds nothing is moved as before.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b08_a_position_alone_or_a_trigger_alone_on_a_hip3_market_holds_the_bot_and_an_empty_bot_moves(
) {
    let state = desk().await;
    let none = Limits {
        max_orders_min: 0,
        max_price_bps: 0.0,
        ..Default::default()
    };
    let (grant, _token) = state
        .bots
        .create_with("hip3b", BotMode::Paper, Vec::new(), 0.0, none, 1)
        .unwrap();
    let grant = state
        .bots
        .set_world(grant.id, None, Some(crate::bots::Latency::None))
        .unwrap()
        .unwrap();
    let act = |action: Value| {
        let (state, grant) = (state.clone(), grant.clone());
        async move {
            asked(
                &state,
                ApiRequest::BotAction {
                    grant,
                    action,
                    cap_usd: NO_CAP,
                    request: None,
                },
            )
            .await
        }
    };
    let go = || {
        let state = state.clone();
        let id = grant.id;
        async move {
            let to = WorldMove {
                world: Some(BotMode::Live),
                latency: None,
                tape: None,
                start: None,
                run_in: None,
            };
            let answer = world_route(State(state), Path(id), Strict(to)).await;
            let status = answer.status();
            let bytes = axum::body::to_bytes(answer.into_body(), 1 << 16)
                .await
                .unwrap();
            (status, String::from_utf8_lossy(&bytes).into_owned())
        }
    };
    let order = |buy: bool, px: &str, tif: &str, reduce: bool| {
        json!({ "type": "order", "grouping": "na", "orders": [{ "a": 110_001, "b": buy, "p": px, "s": "2", "r": reduce,
            "t": { "limit": { "tif": tif } } }] })
    };
    // a position on xyz:SOAK1 (it trades near 17.3) and nothing else
    let mut taken = Value::Null;
    for _ in 0..100 {
        taken = act(order(true, "1000", "Ioc", false)).await.unwrap();
        if taken.to_string().contains("filled") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(taken.to_string().contains("filled"), "{taken}");
    let (moved, text) = go().await;
    assert_eq!(
        moved,
        StatusCode::CONFLICT,
        "a bot with a position on xyz:SOAK1 and no order: {text}"
    );
    assert!(text.contains("xyz:SOAK1"), "{text}");
    // the position closed; a sell that waits for a trigger there and would open a short
    let closed = act(order(false, "1", "Ioc", true)).await.unwrap();
    assert!(closed.to_string().contains("filled"), "{closed}");
    let stop = json!({ "type": "order", "grouping": "na", "orders": [{ "a": 110_001, "b": false, "p": "10", "s": "2", "r": false,
        "t": { "trigger": { "isMarket": true, "triggerPx": "12", "tpsl": "sl" } } }] });
    let waits = act(stop).await.unwrap();
    assert!(
        !waits.to_string().contains("error"),
        "a sell stop on xyz:SOAK1: {waits}"
    );
    let (moved, text) = go().await;
    assert_eq!(
        moved,
        StatusCode::CONFLICT,
        "a bot with nothing but an order that waits for a trigger on xyz:SOAK1: {text}"
    );
    // everything taken off: the bot moves
    let out = act(json!({ "type": "kerfExit", "flatten": true }))
        .await
        .unwrap();
    let mut last = (StatusCode::CONFLICT, String::new());
    for _ in 0..50 {
        last = go().await;
        if last.0 != StatusCode::CONFLICT {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        last.0.is_success(),
        "a bot that holds nothing (kerfExit: {out}) is moved: {} {}",
        last.0,
        last.1
    );
}

/// Finding 12 on the other door: the proof asked `/exchange`. Here `/info` of a PAPER bot of a LIVE desk whose
/// sandbox does not answer. Neither the answer nor the bot's journal holds the token or its hash.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b12_a_read_the_sandbox_does_not_answer_leaves_no_token_in_the_answer_or_the_journal() {
    let port = {
        let held = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        held.local_addr().unwrap().port()
    };
    let mut state = desk().await;
    std::sync::Arc::get_mut(&mut state)
        .expect("only this test holds it")
        .sandbox = crate::sandbox::Sandbox::at(
        format!("127.0.0.1:{port}"),
        "0123456789abcdef0123456789abcdef0123456789abcdef".into(),
        None,
    );
    state.core.write().await.exec_mode = crate::config::ExecMode::Live;
    let (grant, token) = state
        .bots
        .create("mm-b12", BotMode::Paper, Vec::new(), 1_000.0, 1)
        .unwrap();
    let mut told = Vec::new();
    for body in [
        json!({ "type": "clearinghouseState", "user": format!("0x{}", "a".repeat(40)) }),
        json!({ "type": "openOrders", "user": format!("0x{}", "a".repeat(40)) }),
        json!({ "type": "l2Book", "coin": "BTC" }),
        json!({ "type": "kerfHeld" }),
    ] {
        let answer = info(
            State(state.clone()),
            Path(token.clone()),
            HeaderMap::new(),
            Bytes::from(body.to_string()),
        )
        .await;
        let status = answer.status();
        let bytes = axum::body::to_bytes(answer.into_body(), 1 << 20)
            .await
            .unwrap();
        told.push(format!("{status} {}", String::from_utf8_lossy(&bytes)));
    }
    let journal = serde_json::to_string(&refusals_of(grant.id)).unwrap();
    let page = {
        let answer = super::state_route(State(state.clone())).await;
        let bytes = axum::body::to_bytes(answer.into_body(), 1 << 22)
            .await
            .unwrap();
        String::from_utf8_lossy(&bytes).into_owned()
    };
    for (what, text) in [
        ("the answers", told.join("\n")),
        ("the journal", journal),
        ("the Bots page", page),
    ] {
        for secret in [&token, &grant.token_sha256] {
            assert!(
                !text.contains(secret.as_str()),
                "{what} hold the token or its hash: {}",
                text.replace(secret.as_str(), "<THE SECRET>")
            );
        }
    }
    assert!(
        told.iter().any(|t| t.contains("sandbox")),
        "the sandbox did not answer and the bot was told so: {told:?}"
    );
}
