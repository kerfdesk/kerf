// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! (v1.2.3) The leverage a margin estimate counts at, on a LIVE desk over the mock exchange: the
//! account is at 3x on a market the desk has never read. Before the exchange has named it every
//! estimate says "leverage unread" (it used to count at a flat 10x); the desk asks, backs off while
//! the exchange does not answer, and once it has, the plan, the 10-100 % buttons and `$ Risk Sizing`
//! count at 3x. An order whose size the person typed goes out all the same.

use super::mock_chaos_tests::{desk_on, stop};
use super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::{HIP3_GROWTH_COIN, HIP3_STANDARD_COIN, PERP_COIN};

async fn plan_of(desk: &LiveDesk, coin: &str) -> Value {
    desk.handle
        .request(ApiRequest::OrderPlan(OrderPlanParams {
            coin: coin.into(),
            is_buy: true,
            size_by: hl_engines::risk::SizeBy::NotionalUsd(600.0),
            entry_px: None,
            stop_px: None,
            tp_px: None,
            maker: true,
            slippage_bps: None,
            leverage: None,
        }))
        .await
        .unwrap()
}

async fn risk_of(desk: &LiveDesk, coin: &str) -> Value {
    desk.handle
        .request(ApiRequest::Risk(RiskParams {
            coin: coin.into(),
            is_buy: true,
            risk_usd: 40.0,
            stop_pct: 2.0,
            leverage: None,
            maker: true,
            leg_b: None,
            beta: None,
        }))
        .await
        .unwrap()
}

async fn button_of(desk: &LiveDesk, coin: &str, pct: f64) -> Value {
    desk.handle
        .request(ApiRequest::SizePct {
            coin: coin.into(),
            pct,
            leg_b: None,
            beta: None,
        })
        .await
        .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_estimate_waits_for_the_accounts_leverage_and_then_counts_at_it() {
    let (mock, desk) = desk_on(&[PERP_COIN, HIP3_STANDARD_COIN, HIP3_GROWTH_COIN]).await;
    // a market that is not selected in the header and that no start-up read asked about (the
    // start reads the selected market's, and the preview that the tests' own start-up waits for
    // reads the carry perp's): its leverage was never read
    let selected = desk.state()["selected"]["coin"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let coin = [HIP3_STANDARD_COIN, HIP3_GROWTH_COIN]
        .into_iter()
        .find(|c| *c != selected)
        .unwrap();
    assert!(
        !mock
            .info_requests()
            .iter()
            .any(|r| r.kind() == "activeAssetData" && r.request["coin"] == coin),
        "the desk has not asked about {coin}"
    );
    mock.set_perp_account("1000", coin, 3);
    // the first read of it fails: the desk asks again after its 3 s, and says "unread" meanwhile
    mock.fail_info("activeAssetData", None, 503, 1);
    let asked = || {
        mock.info_requests()
            .iter()
            .filter(|r| r.kind() == "activeAssetData" && r.request["coin"] == coin)
            .count()
    };
    let before = plan_of(&desk, coin).await;
    assert_eq!(before["leverage_source"], "unread", "{before}");
    assert!(
        before["required_margin_usd"].is_null() && before["margin_ok"].is_null(),
        "{before}"
    );
    let risk_before = risk_of(&desk, coin).await;
    assert_eq!(risk_before["leverage_source"], "unread", "{risk_before}");
    assert!(risk_before["margin_usd"].is_null(), "{risk_before}");
    let button_before = button_of(&desk, coin, 100.0).await;
    assert!(
        button_before["usd"].is_null(),
        "no size is offered before the read: {button_before}"
    );
    assert_eq!(button_before["leverage_source"], "unread");

    // an order whose size the person typed is not held up by the unread leverage: it reaches the
    // exchange (which judges its margin itself)
    let before_orders = mock.requests().len();
    desk.handle
        .request(ApiRequest::MarketOrder(MarketOrderParams {
            coin: coin.into(),
            is_buy: true,
            usd: Some(15.0),
            size: None,
            slippage_bps: None,
            reduce_only: false,
        }))
        .await
        .unwrap();
    wait_for("the typed order at the exchange", || {
        let sent = mock.requests().len();
        async move { (sent > before_orders).then_some(()) }
    })
    .await;

    // the desk asked, was refused, and asks again after its pause: then the plan counts at 3x
    let after = wait_for("the plan counted at the account's 3x", || async {
        let now = plan_of(&desk, coin).await;
        (now["leverage_source"] == "account").then_some(now)
    })
    .await;
    assert!(asked() >= 2, "asked again after the refusal: {}", asked());
    assert_eq!(after["leverage"], 3.0, "{after}");
    let notional = after["notional_usd"].as_f64().unwrap();
    assert!(
        (after["required_margin_usd"].as_f64().unwrap() - notional / 3.0).abs() < 1e-6,
        "{after}"
    );
    assert_eq!(
        after["size"], before["size"],
        "the size did not depend on it"
    );

    // the 10-100 % button: the share of the free margin at 3x, not at the default
    let button = button_of(&desk, coin, 100.0).await;
    let available = button["available_usd"].as_f64().unwrap();
    let want = tasks::usd_from_margin(available, 100.0, &[(3, 1.0)]).unwrap();
    assert!(
        (button["usd"].as_f64().unwrap() - want).abs() < 1e-6,
        "{button}"
    );
    assert_eq!(
        (
            button["leverage"].as_u64(),
            button["leverage_source"].as_str()
        ),
        (Some(3), Some("account"))
    );

    // `$ Risk Sizing`, which a signal of the automation API sized by risk goes through: the same
    // size, and now its margin at 3x
    let risk_after = risk_of(&desk, coin).await;
    assert_eq!(risk_after["size"], risk_before["size"]);
    let risk_notional = risk_after["notional_usd"].as_f64().unwrap();
    assert!(
        (risk_after["margin_usd"].as_f64().unwrap() - risk_notional / 3.0).abs() < 1e-6,
        "{risk_after}"
    );
    stop(desk).await;
}
