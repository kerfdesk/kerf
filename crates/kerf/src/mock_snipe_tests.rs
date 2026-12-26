// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The Anti-Snipe actions of the rules in LIVE mode against the mock exchange over real sockets: a rule that fires `cancel_makers` and
//! `pause_smart_maker` pulls the Smart Maker's quote and the person's plain limit order off the exchange, leaves the position and its
//! exchange stop and take-profit exactly where they are, holds the engine for the time asked and lets it quote again by itself.
//! The trigger is a price condition that is true at once: the way a leading venue's quote reaches the rule is tested on the paper
//! desk (`core_snipe_tests.rs`), what the actions do on the exchange is tested here.

use super::super::mock_chaos_tests::{desk_on, stop};
use super::super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::{MockExchange, MockOrder, PERP_COIN};
use hl_engines::bracket::BracketConfig;
use hl_engines::rules::{Action as RuleAction, Match, Rule, Trigger};

fn d(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

/// The account's resting limit orders on the perp, as the exchange holds them.
fn resting(mock: &MockExchange) -> Vec<MockOrder> {
    mock.orders()
        .into_iter()
        .filter(|o| o.coin == PERP_COIN && o.trigger_px.is_none())
        .collect()
}

/// The account's exchange stops and take-profits on the perp.
fn triggers(mock: &MockExchange) -> Vec<MockOrder> {
    mock.orders()
        .into_iter()
        .filter(|o| o.coin == PERP_COIN && o.trigger_px.is_some())
        .collect()
}

async fn until(what: &str, check: impl Fn() -> bool) {
    wait_for(what, || {
        let done = check();
        async move { done.then_some(()) }
    })
    .await;
}

fn maker(size: f64) -> ChaseParams {
    ChaseParams {
        coin: PERP_COIN.to_string(),
        is_buy: true,
        usd: None,
        size: Some(size),
        offset_ticks: 0,
        max_chase_bps: 300.0,
        slice_usd: None,
        reduce_only: false,
        min_requote_ms: Some(50),
        shield_enabled: Some(false),
        exchange_stop: None,
        stealth: false,
        split: false,
        zero_overfill: false,
        toxicity: None,
        urgency: None,
        join_best: false,
        from_bot: false,
        limit_px: None,
    }
}

/// An IOC of the desk itself (the order a copier sends is one; nothing is copied here).
async fn ioc(desk: &LiveDesk, is_buy: bool, size: f64) {
    let order = CopyOrderParams {
        coin: PERP_COIN.into(),
        is_buy,
        reduce_sz: 0.0,
        open_sz: size,
        slippage_bps: 100.0,
        max_order_usd: None,
        max_position_usd: None,
        source: "test order".into(),
    };
    desk.handle
        .request(ApiRequest::CopyOrder(order))
        .await
        .expect("the IOC goes out");
}

fn chase_of(state: &Value) -> Value {
    state["chases"]
        .as_array()
        .and_then(|tasks| tasks.first())
        .cloned()
        .unwrap_or(Value::Null)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_actions_pull_the_quote_and_the_plain_order_leave_stops_and_positions_and_end_by_themselves(
) {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    // a long with its exchange stop and take-profit
    ioc(&desk, true, 0.5).await;
    until("the long", || mock.position(PERP_COIN) == d("0.5")).await;
    let handle = &desk.handle;
    wait_for("the stop and the take-profit", || async move {
        let done = handle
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
            .ok();
        done.map(|_| ())
    })
    .await;
    until("the stop and the take-profit on the exchange", || {
        triggers(&mock).len() == 2
    })
    .await;
    let stops = triggers(&mock);

    // a Smart Maker resting at the best bid, and a plain limit order of the person under it
    handle
        .request(ApiRequest::ChaseStart(maker(0.5)))
        .await
        .expect("the Smart Maker starts");
    handle
        .request(ApiRequest::OneClickArm { on: true })
        .await
        .unwrap();
    handle
        .request(ApiRequest::OneClickOrder {
            coin: PERP_COIN.into(),
            is_buy: true,
            px: 39.0,
            usd: 20.0,
            reduce_only: false,
        })
        .await
        .expect("the plain limit order goes out");
    until("the quote and the plain order", || {
        resting(&mock).len() == 2
    })
    .await;
    // ... and the desk knows both as its own: the rule pulls the orders the desk has listed, and an
    // order whose answer is still on its way is not among them yet
    desk.state_where("the desk listing its quote and the plain order", |s| {
        s["orders"].as_array().is_some_and(|orders| {
            let listed = |owner: &str| {
                orders.iter().any(|o| {
                    o["trigger_px"].is_null()
                        && o["owner"].as_str().is_some_and(|by| by.starts_with(owner))
                })
            };
            listed("manual") && listed("engine#")
        })
    })
    .await;

    // the rule: true at once, live (a live desk runs its exchange actions only for a rule armed for live)
    let rule = Rule {
        id: String::new(),
        name: "BTC shock".into(),
        enabled: true,
        coin: PERP_COIN.into(),
        match_: Match::All,
        triggers: vec![Trigger::PriceAbove { px: 0.001 }],
        actions: vec![
            RuleAction::CancelMakers {
                scope: hl_engines::rules::MakerScope::Market,
            },
            RuleAction::PauseSmartMaker { seconds: 2 },
        ],
        cooldown_s: 60,
        max_fires_per_hour: 5,
        max_notional_usd: None,
        live: true,
    };
    handle
        .request(ApiRequest::RulesSave(Box::new(rule)))
        .await
        .expect("the rule is saved");

    // both orders are off the exchange; the stop, the take-profit and the position are where they were
    let pulled = tokio::time::Instant::now() + crate::test_timing::fuse_secs(30);
    while !resting(&mock).is_empty() {
        assert!(
            tokio::time::Instant::now() < pulled,
            "timed out waiting for every resting order pulled: the exchange still holds {:?}; the desk's own orders: {}; its rules log: {}",
            resting(&mock),
            desk.state()["orders"],
            handle.request(ApiRequest::RulesView).await.unwrap()["log"]
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(triggers(&mock), stops, "the stop and the take-profit rest");
    assert_eq!(
        mock.position(PERP_COIN),
        d("0.5"),
        "the position is untouched"
    );
    let state = desk
        .state_where("the hold on the state", |s| {
            chase_of(s)["phase"] == "paused" && s["anti_snipe"]["holding"] == true
        })
        .await;
    assert_eq!(state["anti_snipe"]["by"], "BTC shock");
    let rules = handle.request(ApiRequest::RulesView).await.unwrap();
    let fire = &rules["log"][0];
    assert_eq!(fire["paper"], false, "a live desk");
    let kinds: Vec<_> = fire["actions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| {
            (
                a["kind"].as_str().unwrap().to_string(),
                a["ok"].as_bool().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        kinds,
        vec![
            ("cancel_makers".to_string(), true),
            ("pause_smart_maker".to_string(), true)
        ],
        "{fire}"
    );
    // a new quote asked for meanwhile waits for the hold
    let refused = handle
        .request(ApiRequest::ChaseStart(maker(0.5)))
        .await
        .unwrap_err();
    assert!(
        refused.contains("Anti-Snipe is holding new quotes"),
        "{refused}"
    );

    // two seconds later the engine quotes again by itself; the plain order stays canceled
    until("the Smart Maker quoting again", || {
        resting(&mock).len() == 1
    })
    .await;
    let back = resting(&mock);
    assert!(
        back[0].is_buy && back[0].px >= d("40"),
        "the engine's own quote, at the touch: {back:?}"
    );
    desk.state_where("the hold over", |s| {
        s["anti_snipe"]["holding"] == false && chase_of(s)["phase"] != "paused"
    })
    .await;
    assert_eq!(
        triggers(&mock),
        stops,
        "the stop and the take-profit still rest"
    );
    assert_eq!(mock.position(PERP_COIN), d("0.5"));
    stop(desk).await;
}
