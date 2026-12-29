// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! An intent's order against the mock exchange over real sockets: it goes through the certified
//! fee path like the button's, so it carries the builder fee of the account's VIP tier - and no
//! `builder` field at all where the tier waives it. The intents here are the ones a bot posts to
//! `/api/ext/v1/intents`, parsed by the same code. Nothing reaches a real exchange.

use super::mock_chaos_tests::{desk_on, desk_on_prepared, stop};
use super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::{MockExchange, PERP_COIN};

/// Posts `body` as `POST /intents` would (parsed by the API layer's own code, then the core's
/// intent request) and returns the first `order` action that reaches the mock after it.
async fn order_of(desk: &LiveDesk, mock: &MockExchange, body: Value) -> (Value, Value) {
    let before = mock
        .requests()
        .iter()
        .filter(|r| r.kind() == "order")
        .count();
    let inner = crate::ext_api::intents::request_of(&body).expect("a valid intent");
    let answer = desk
        .handle
        .request(ApiRequest::ExtIntent {
            tag: IntentTag {
                intent: "smart_maker",
                client_id: body["client_id"].as_str().unwrap().to_string(),
                fingerprint: 1,
                exit: None,
            },
            label: "intent test".into(),
            cap_usd: 5_000.0,
            inner: Box::new(inner),
            source: None,
        })
        .await
        .expect("the intent starts");
    let order = wait_for("the intent's order at the exchange", || {
        let orders: Vec<_> = mock
            .requests()
            .into_iter()
            .filter(|r| r.kind() == "order")
            .collect();
        async move { (orders.len() > before).then(|| orders[before].action.clone()) }
    })
    .await;
    (answer, order)
}

fn builder_of(action: &Value) -> Option<u64> {
    action
        .get("builder")
        .filter(|b| !b.is_null())
        .map(|b| b["f"].as_u64().unwrap())
}

/// Takes what rests off the book again, so the next intent starts clean.
async fn cancel(desk: &LiveDesk, mock: &MockExchange, client_id: &str) {
    desk.handle
        .request(ApiRequest::ExtCancel {
            target: ExtRef::Intent(client_id.into()),
        })
        .await
        .expect("the intent cancels");
    wait_for("the book clear of the intent's orders", || {
        let clear = mock.orders().iter().all(|o| o.coin != PERP_COIN);
        async move { clear.then_some(()) }
    })
    .await;
}

/// A bot's Smart Maker and its TWAP carry the Standard tier's rate, 0.5 bps (`f` = 5); its ladder
/// carries no code.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bots_maker_and_twap_pay_the_standard_fee_and_its_ladder_pays_none() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let bodies = [
        json!({ "intent": "smart_maker", "client_id": "fee-maker", "coin": PERP_COIN, "side": "buy", "size_usd": 20, "anti_snipe": false }),
        json!({ "intent": "twap", "client_id": "fee-twap", "coin": PERP_COIN, "side": "buy", "size_usd": 600, "duration_min": 5, "anti_snipe": false }),
        json!({ "intent": "scaled_ladder", "client_id": "fee-ladder", "coin": PERP_COIN, "side": "buy", "size_usd": 60, "levels": 3, "range": { "start_bps": 40, "end_bps": 120 } }),
    ];
    for body in bodies {
        let id = body["client_id"].as_str().unwrap().to_string();
        let (answer, order) = order_of(&desk, &mock, body).await;
        assert_eq!(answer["client_id"], id.as_str(), "{answer}");
        let fee = if id == "fee-ladder" { Some(0) } else { Some(5) };
        assert_eq!(builder_of(&order), fee, "{id}: {order}");
        cancel(&desk, &mock, &id).await;
    }
    stop(desk).await;
}

/// A Pro account under the code KERF: the intent's order goes out with no `builder` field; the
/// same volume without the code pays 0.2 bps.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_intent_of_a_waived_account_sends_no_builder_field() {
    let (mock, desk) = desk_on_prepared(&[PERP_COIN], |mock| {
        mock.set_daily_volume(14, "2000000.0", "1000000.0");
        mock.set_referral(Some("KERF"), "130000000.0");
    })
    .await;
    wait_for("the fee tier read", || async {
        let view = desk.handle.request(ApiRequest::FeeTier).await.ok()?;
        (view["tier"] == "pro" && view["is_kerf_referral"] == true).then_some(())
    })
    .await;
    let body = json!({ "intent": "smart_maker", "client_id": "waived", "coin": PERP_COIN, "side": "buy", "size_usd": 20, "anti_snipe": false });
    let (_, order) = order_of(&desk, &mock, body).await;
    assert!(
        order.get("builder").is_none(),
        "no builder field at all: {order}"
    );
    stop(desk).await;

    let (mock, desk) = desk_on_prepared(&[PERP_COIN], |mock| {
        mock.set_daily_volume(14, "2000000.0", "1000000.0");
    })
    .await;
    wait_for("the fee tier read", || async {
        let view = desk.handle.request(ApiRequest::FeeTier).await.ok()?;
        (view["tier"] == "pro").then_some(())
    })
    .await;
    let body = json!({ "intent": "twap", "client_id": "pro", "coin": PERP_COIN, "side": "buy", "size_usd": 600, "duration_min": 5, "anti_snipe": false });
    let (_, order) = order_of(&desk, &mock, body).await;
    assert_eq!(builder_of(&order), Some(2), "{order}");
    stop(desk).await;
}

/// An intent that waits for a fill ends with the fills and fees the exchange reported.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_intents_fees_are_the_ones_the_exchange_charged() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let body = json!({ "intent": "smart_maker", "client_id": "paid", "coin": PERP_COIN, "side": "buy", "size_usd": 20, "anti_snipe": false });
    let (answer, _order) = order_of(&desk, &mock, body).await;
    assert_eq!(answer["state"], "working");
    // another trader sells into the resting bid: the mock fills it
    mock.taker(PERP_COIN, false, "39.9", "5");
    let done = wait_for("the intent's fill", || async {
        let view = desk
            .handle
            .request(ApiRequest::ExtTask {
                target: ExtRef::Intent("paid".into()),
            })
            .await
            .ok()?;
        (view["fees"]["fills"].as_u64().unwrap_or(0) > 0).then_some(view)
    })
    .await;
    assert!(done["avg_px"].as_f64().unwrap() > 39.0, "{done}");
    let fees = &done["fees"];
    assert!(
        fees["total_usd"].as_f64().unwrap() >= fees["builder_usd"].as_f64().unwrap(),
        "{done}"
    );
    assert!(
        fees["builder_usd"].as_f64().unwrap() > 0.0,
        "the standard tier charges a builder fee: {done}"
    );
    stop(desk).await;
}
