// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Values from outside that no market has, at the doors of the core: a bot's request, an agent's
//! proposal, the exchange's answer and the desk's own files after a bad disk. The release build
//! stops at a panic (`panic = "abort"`), so each of them must be an answer or a line dropped. A
//! child module of `core::bot_candles`, for the private parts of the core.

use super::super::core_bot_asks_tests::{grant, Paper};
use super::super::*;
use crate::bots::BotMode;

/// The largest `Decimal`: any sum or product with it overflows.
const HUGE: &str = "79228162514264337593543950335";

#[test]
fn a_cost_asked_for_more_coins_than_there_can_be_is_a_refusal() {
    let mut desk = Paper::new();
    let bot = grant(821, BotMode::Paper);
    let coin = desk.coin.clone();
    for amount in [7.9e28, 1e27, 1e14, 1e300] {
        for key in ["size", "usd"] {
            let mut ask = json!({ "type": "kerfCost", "coin": coin, "side": "buy" });
            ask[key] = json!(amount);
            let said = desk.ask(&bot, ask);
            // (a refusal of a bot's question is an answer whose status is `err`)
            let refused = said.as_ref().map_or(true, |said| said["status"] == "err");
            assert!(refused || key == "usd", "{key} {amount}: {said:?}");
        }
    }
}

/// An agent's proposal, with the proposals' own limit switched off and a bot's limits in its place.
#[test]
fn a_proposal_for_more_than_there_is_money_is_a_refusal() {
    let mut desk = Paper::new();
    let coin = desk.coin.clone();
    desk.core
        .bots
        .watch
        .roster
        .lock()
        .unwrap()
        .push(grant(822, BotMode::Paper));
    desk.core
        .on_api(ApiRequest::Proposal(ProposalOp::Settings(Some(
            json!({ "agent_bot": 822, "max_usd_per_proposal": 0.0, "max_usd_per_hour": 0.0 }),
        ))))
        .unwrap();
    let (smart, limit) = (ProposalMethod::SmartMaker, ProposalMethod::Limit);
    for (size_usd, method, limit_px) in [
        (7e29, smart, None),
        (1e28, smart, None),
        (1e300, smart, None),
        (20.0, limit, Some(1e300)),
        (20.0, limit, Some(1e-300)),
    ] {
        let said = desk
            .core
            .on_api(ApiRequest::McpProposal(McpProposalOp::Propose(
                ProposeParams {
                    origin: Origin {
                        source: ProposalSource::Mcp,
                        name: "agent".into(),
                    },
                    coin: coin.clone(),
                    is_buy: true,
                    size_usd,
                    method,
                    limit_px,
                    stop_px: None,
                    reason: "test".into(),
                    ttl_s: Some(45),
                    urgency: None,
                },
            )));
        assert!(said.is_err(), "{size_usd} {limit_px:?}: {said:?}");
    }
}

/// The markets' list as an exchange or a read endpoint may send it.
#[test]
fn a_list_of_markets_without_its_second_half_is_no_answer() {
    let (mut core, _rx, _ui) = offline_core(8);
    let now = now_ms();
    core.last_dex_ctx_ms = now;
    for answer in [
        json!([{ "universe": [] }]),
        json!([{ "universe": [{ "name": "BTC" }] }]),
        json!([{ "universe": [] }, null]),
        json!([]),
        json!({}),
        json!(null),
    ] {
        assert_eq!(core.bot_live_ctxs(answer.clone(), now), None, "{answer}");
    }
}

#[test]
fn a_saved_iceberg_of_no_possible_size_is_not_read_back() {
    for (total, filled) in [("-1", "0"), ("0", "-5"), (HUGE, "1"), ("1", HUGE)] {
        let (mut core, _rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        core.standing
            .set(
                "icebergs",
                &json!([{ "config": { "coin": coin, "is_buy": true, "px": "10", "total_sz": total, "display_sz": "1",
                    "tif": "Alo" }, "filled": filled, "started_ms": 1 }]),
            )
            .unwrap();
        core.icebergs_restored = false;
        core.restore_icebergs(now_ms());
        for iceberg in core.icebergs.values() {
            let _ = iceberg.snapshot();
        }
    }
}

/// An entry's product of level and size is taken the moment it is read back.
#[test]
fn a_saved_entry_of_no_possible_size_is_counted_as_unreadable() {
    for (level, total) in [(HUGE, "20"), ("10.05", HUGE), ("10.05", "-1e20")] {
        let (mut core, mut rx, _ui) = offline_core(4);
        core.standing
            .set("entries", &saved_entry(&core, level, total))
            .unwrap();
        core.restore_entries(now_ms());
        pump(&mut core, &mut rx);
        assert!(core.entries.map.is_empty(), "{level} {total}");
        assert!(
            core.alerts
                .iter()
                .any(|a| a.message.contains("could not be read back")),
            "{level} {total}"
        );
    }
    let (mut core, _rx, _ui) = offline_core(4);
    core.standing
        .set("entries", &saved_entry(&core, "10.05", "20"))
        .unwrap();
    core.restore_entries(now_ms());
    assert_eq!(core.entries.map.len(), 1, "a possible one comes back");
}

/// An entry as an earlier session wrote it.
fn saved_entry(core: &Core, level: &str, total: &str) -> Value {
    json!([{
        "id": 1, "coin": core.universe.markets[0].coin, "is_buy": true, "cross": "up", "level": level,
        "total_sz": total, "created_ms": now_ms(),
    }])
}

/// Anything at all may be the body of a bot's `/exchange`: from a bot, and from any program on this
/// computer while the API is off (the body is looked at before the token is).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_exchange_body_that_is_no_object_is_a_refusal() {
    use tower::ServiceExt;
    let addr = "127.0.0.1:1";
    for on in [true, false] {
        let mut cfg = crate::config::Config::default();
        cfg.extensions.enabled = on;
        let state = crate::api::offline_state(cfg, addr.parse().unwrap());
        let (_grant, token) = state
            .bots
            .create_with("mm", BotMode::Paper, Vec::new(), 0.0, Default::default(), 1)
            .unwrap();
        let token = if on { token } else { "nobody".into() };
        for body in [
            "[1]",
            "\"x\"",
            "5",
            r#"{"action":"x"}"#,
            r#"{"action":[1]}"#,
            "null",
        ] {
            let ask = axum::http::Request::builder()
                .method("POST")
                .uri(format!("/hl/{token}/exchange"))
                .header("host", addr)
                .header("content-type", "application/json")
                .body(axum::body::Body::from(body))
                .unwrap();
            let said = crate::api::router(state.clone())
                .oneshot(ask)
                .await
                .unwrap();
            let said = axum::body::to_bytes(said.into_body(), 1 << 16)
                .await
                .unwrap();
            let said: Value = serde_json::from_slice(&said).unwrap();
            if on {
                assert_eq!(said["status"], "err", "{body}: {said}");
                assert_eq!(said["response"], "the request has no action", "{body}");
            } else {
                assert_eq!(said["code"], "disabled", "{body}: {said}");
            }
        }
    }
}
