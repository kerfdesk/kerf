// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! (v1.3) The desk's place in the exchange's queue of actions, on the mock exchange
//! (`core_priority.rs`): cancels of resting orders carry the documented fast flag (`"f": true`),
//! cancels of trigger orders carry none (the mock, like the docs, refuses a fast cancel of a
//! trigger), and an action that is not an order or a cancel - `updateLeverage` here - is not sent
//! while a Smart Maker has working orders, unless it was allowed for the next half minute.

use super::mock_chaos_tests::{desk_on, maker, stop};
use super::mock_exchange_tests::wait_for;
use super::*;
use crate::mock_exchange::{MockExchange, MockRequest, PERP_COIN};

fn cancels(mock: &MockExchange, from: usize) -> Vec<MockRequest> {
    mock.requests()
        .into_iter()
        .skip(from)
        .filter(|r| r.kind().starts_with("cancel"))
        .collect()
}

async fn smart_maker(mock: &MockExchange, desk: &super::mock_exchange_tests::LiveDesk) -> u32 {
    let id = desk
        .handle
        .request(ApiRequest::ChaseStart(maker(PERP_COIN, true, 0.5)))
        .await
        .expect("the Smart Maker starts")["id"]
        .as_u64()
        .unwrap() as u32;
    wait_for("the Smart Maker's order rests", || {
        let resting = mock.open_orders();
        async move { (resting >= 1).then_some(()) }
    })
    .await;
    id
}

/// CANCEL ALL with a Smart Maker working: every cancel the exchange receives carries the fast
/// flag, and the book is empty after it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancels_of_resting_orders_carry_the_fast_flag() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    smart_maker(&mock, &desk).await;
    let before = mock.requests().len();
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    wait_for("the book empty", || {
        let resting = mock.open_orders();
        async move { (resting == 0).then_some(()) }
    })
    .await;
    let sent = cancels(&mock, before);
    assert!(!sent.is_empty(), "CANCEL ALL sent a cancel");
    for cancel in &sent {
        assert_eq!(cancel.action["f"], true, "{:?}", cancel.action);
    }
    stop(desk).await;
}

/// A position with an exchange stop and a take-profit: when the person takes the stop off, the
/// desk cancels its triggers, and those cancels carry no fast flag - the exchange would refuse them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancels_of_trigger_orders_carry_no_fast_flag() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let market = |is_buy: bool, reduce_only: bool| {
        ApiRequest::MarketOrder(MarketOrderParams {
            coin: PERP_COIN.into(),
            is_buy,
            usd: None,
            size: Some(1.0),
            slippage_bps: None,
            reduce_only,
        })
    };
    desk.handle.request(market(true, false)).await.unwrap();
    wait_for("the long", || {
        let held = mock.position(PERP_COIN);
        async move { (held == Decimal::ONE).then_some(()) }
    })
    .await;
    // the desk learns of its position a moment after the exchange has it
    wait_for("the stop accepted", || {
        let handle = &desk.handle;
        async move {
            handle
                .request(ApiRequest::PositionStop {
                    coin: PERP_COIN.into(),
                    cfg: BracketConfig {
                        stop_pct: Some(5.0),
                        stop_px: None,
                        tp_pct: Some(10.0),
                        tp_px: None,
                        tp_ladder: Vec::new(),
                    },
                })
                .await
                .ok()
        }
    })
    .await;
    wait_for("the stop and the take-profit rest", || {
        let triggers = mock.open_triggers();
        async move { (triggers == 2).then_some(()) }
    })
    .await;
    // the person takes the stop off (the row's cancel): the desk disarms it, trigger by trigger
    let before = mock.requests().len();
    let oid = mock
        .orders()
        .into_iter()
        .find(|order| order.trigger_px.is_some())
        .expect("a trigger rests")
        .oid;
    wait_for("the desk takes the stop off", || {
        let handle = &desk.handle;
        async move {
            let cancel = ApiRequest::CancelOrder {
                coin: PERP_COIN.into(),
                oid,
            };
            handle.request(cancel).await.ok()
        }
    })
    .await;
    wait_for("the triggers gone", || {
        let triggers = mock.open_triggers();
        async move { (triggers == 0).then_some(()) }
    })
    .await;
    assert_eq!(mock.position(PERP_COIN), Decimal::ONE, "the position stays");
    let sent = cancels(&mock, before);
    assert!(!sent.is_empty(), "the triggers were canceled by the desk");
    for cancel in &sent {
        assert!(cancel.action.get("f").is_none(), "{:?}", cancel.action);
    }
    // no refusal on the way: nothing was sent twice
    assert!(
        !desk
            .handle
            .request(ApiRequest::ExecLog { limit: 200 })
            .await
            .map(|log| log.to_string().contains("a fast cancel was refused"))
            .unwrap_or(false),
        "no fast cancel met a trigger"
    );
    stop(desk).await;
}

/// `updateLeverage` is not an order or a cancel: with a Smart Maker working it is refused with
/// the reason and nothing reaches the exchange; allowed for half a minute, or with nothing
/// working, it goes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn leverage_waits_while_a_smart_maker_works() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let leverage = || ApiRequest::SetLeverage {
        coin: PERP_COIN.into(),
        leverage: 3,
        cross: true,
    };
    let sent = |mock: &MockExchange| {
        mock.requests()
            .iter()
            .filter(|r| r.kind() == "updateLeverage")
            .count()
    };
    let id = smart_maker(&mock, &desk).await;
    let refused = desk.handle.request(leverage()).await.unwrap_err();
    assert!(refused.contains("updateLeverage waits"), "{refused}");
    assert!(
        refused.contains("1 algorithm with working orders"),
        "{refused}"
    );
    assert_eq!(sent(&mock), 0, "nothing was sent");
    let view = desk.handle.request(ApiRequest::Priority).await.unwrap();
    assert_eq!(view["working"], 1);
    assert_eq!(view["fast_cancels"], true);
    assert!(view["hold"].is_string(), "{view}");

    // allowed for the next half minute: it goes although the Smart Maker works
    desk.handle
        .request(ApiRequest::PriorityAllow)
        .await
        .unwrap();
    desk.handle.request(leverage()).await.expect("allowed");
    assert_eq!(sent(&mock), 1);

    // nothing working: nothing holds it
    desk.handle
        .request(ApiRequest::ChaseCancel { id })
        .await
        .unwrap();
    wait_for("the Smart Maker stopped", || {
        let handle = &desk.handle;
        async move {
            let view = handle.request(ApiRequest::Priority).await.ok()?;
            (view["working"] == 0).then_some(())
        }
    })
    .await;
    stop(desk).await;
}
