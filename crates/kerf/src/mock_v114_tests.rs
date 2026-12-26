// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.1.4 tests: the desk in LIVE mode against the mock exchange.
//!
//! * An emergency close carries no builder code from its FIRST request: every round of FLATTEN
//!   ALL and FORCE FLATTEN, and an exchange stop-loss. Opening orders and planned closes keep the
//!   code and lose it only when the exchange refuses it.
//! * `state.flatten.last.caps_pct` lists one cap per round that was sent.
//! * The beacon of the trading socket is BTC's `bbo`; `allMids` is not subscribed any more.
//! * FLATTEN ALL sells the spot leg of a Cash & Carry pair with the perp it hedged.

use super::mock_chaos_tests::{
    bots, critical_alerts, d, desk_on, flat_and_empty, flatten_state, long_position, maker,
    open_carry, shown_position, stop, thin_eth_book, until,
};
use super::*;
use crate::mock_exchange::{MockRequest, BASE_TOKEN, PERP_COIN, SPOT_COIN};

/// The `order` actions among `requests`, as they arrived.
fn order_actions(requests: &[MockRequest]) -> Vec<&MockRequest> {
    requests.iter().filter(|r| r.kind() == "order").collect()
}

/// Whether the action of `request` has a builder code on the wire (the key `builder`, with its
/// address `b` and fee `f`).
fn has_builder(request: &MockRequest) -> bool {
    request.action.get("builder").is_some_and(|b| !b.is_null())
}

fn caps_match_rounds(last: &Value) {
    let rounds = last["rounds_sent"].as_u64().expect("rounds_sent") as usize;
    let caps = last["caps_pct"].as_array().expect("caps_pct");
    assert_eq!(
        caps.len(),
        rounds,
        "one cap per round sent, no more and no fewer: {last}"
    );
}

/// The builder approval is in place and nothing is refused, and still the very first request of
/// FLATTEN ALL carries no `builder` key: the close does not spend a round trip on finding out
/// whether the exchange likes the fee today. One round, one cap in the telemetry.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_sends_no_builder_code_from_its_first_request() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, bots(maker("ETH", true, 0.05)), "1999.9").await;
    let opening = order_actions(&mock.requests())
        .into_iter()
        .filter(|r| has_builder(r))
        .count();
    assert!(
        opening >= 1,
        "the opening order carried the code: the approval works"
    );
    let pressed = mock.requests().len();
    desk.handle
        .request(ApiRequest::FlattenAll { sell_spot: None })
        .await
        .unwrap();
    flat_and_empty(&mock).await;
    let done = desk
        .state_where("the run ended flat", |s| {
            flatten_state(s)["last"]["state"] == "flat" && flatten_state(s)["running"].is_null()
        })
        .await;
    let requests = mock.requests();
    let closing = order_actions(&requests[pressed..]);
    assert_eq!(closing.len(), 1, "one closing request: {closing:?}");
    let first = closing[0];
    assert!(
        first.action.get("builder").is_none(),
        "no `builder` key on the wire in the first request: {}",
        first.action
    );
    assert!(
        !first.action.to_string().contains("\"builder\""),
        "{}",
        first.action
    );
    let order = &first.action["orders"][0];
    assert_eq!(order["r"], true, "reduce-only: {order}");
    assert_eq!(order["t"]["limit"]["tif"], "Ioc", "{order}");
    let last = &flatten_state(&done)["last"];
    assert_eq!(last["rounds_sent"], 1, "{last}");
    assert_eq!(last["caps_pct"], json!([3.0]), "{last}");
    caps_match_rounds(last);
    assert!(
        !critical_alerts(&done)
            .iter()
            .any(|a| a.contains("builder code")),
        "nothing was refused and nothing sent twice: {:?}",
        critical_alerts(&done)
    );
    stop(desk).await;
}

/// A thin book: two rounds of FLATTEN ALL, a residual, then FORCE FLATTEN. No request of either
/// run has a builder code, and each run's telemetry lists exactly the caps of the rounds it sent
/// (FORCE FLATTEN: one round, `[10.0]`, not the cap twice).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_round_and_force_flatten_go_bare_and_report_one_cap_per_round() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    thin_eth_book(&mock, "0.02");
    tokio::time::sleep(Duration::from_millis(400)).await;
    let pressed = mock.requests().len();
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .await
        .unwrap();
    let left = desk
        .state_where("the residual reported", |s| {
            flatten_state(s)["running"].is_null() && flatten_state(s)["last"]["state"] == "residual"
        })
        .await;
    let last = &flatten_state(&left)["last"];
    println!("FLATTEN ALL last = {last}");
    caps_match_rounds(last);
    assert!(last["rounds_sent"].as_u64().unwrap() >= 1);
    desk.handle
        .request(ApiRequest::FlattenForce)
        .await
        .expect("a residual to force");
    flat_and_empty(&mock).await;
    let done = desk
        .state_where("FORCE FLATTEN over", |s| {
            flatten_state(s)["running"].is_null()
                && flatten_state(s)["last"]["reason"] == "FORCE FLATTEN"
        })
        .await;
    let forced = &flatten_state(&done)["last"];
    println!("FORCE FLATTEN last = {forced}");
    caps_match_rounds(forced);
    assert_eq!(forced["rounds_sent"], 1, "{forced}");
    assert_eq!(forced["caps_pct"], json!([10.0]), "{forced}");
    let requests = mock.requests();
    let closing = order_actions(&requests[pressed..]);
    assert!(closing.len() >= 2, "{closing:?}");
    for request in closing {
        assert!(
            !has_builder(request),
            "a closing round with a builder code: {}",
            request.action
        );
        assert_eq!(request.action["orders"][0]["r"], true);
    }
    stop(desk).await;
}

/// An exchange stop-loss goes out without the builder code at its first attempt (the approval is
/// in place); the take-profit placed beside it is a planned order and keeps its code.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_loss_goes_out_bare_and_a_take_profit_keeps_its_code() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    let before = mock.requests().len();
    desk.handle
        .request(ApiRequest::PositionStop {
            coin: "ETH".into(),
            cfg: BracketConfig {
                stop_pct: Some(5.0),
                stop_px: None,
                tp_pct: Some(5.0),
                tp_px: None,
                tp_ladder: Vec::new(),
            },
        })
        .await
        .unwrap();
    until("the stop and the take-profit on the exchange", || {
        mock.open_triggers() == 2
    })
    .await;
    let requests = mock.requests();
    let mut seen = (0, 0);
    for request in order_actions(&requests[before..]) {
        for order in request.action["orders"].as_array().unwrap() {
            match order["t"]["trigger"]["tpsl"].as_str() {
                Some("sl") => {
                    seen.0 += 1;
                    assert!(
                        request.action.get("builder").is_none(),
                        "the first request of a stop-loss has no `builder` key: {}",
                        request.action
                    );
                    assert_eq!(order["r"], true);
                }
                Some("tp") => {
                    seen.1 += 1;
                    assert_eq!(
                        request.action["builder"]["f"], 0,
                        "a take-profit is a trigger order: KERF's code at a fee of 0 since 1.3: {}",
                        request.action
                    );
                }
                _ => {}
            }
        }
    }
    assert_eq!(seen, (1, 1), "one request each: {:?}", &requests[before..]);
    assert_eq!(mock.position("ETH"), d("0.05"));
    stop(desk).await;
}

/// The other side of the rule. A close a bot works with a Smart Maker is a planned order: it
/// carries the builder code. Only when the exchange refuses the code does the same order go again without it
/// (the path v1.1.3 added, still there for everything that is not an emergency).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_planned_close_keeps_the_builder_code_until_the_exchange_refuses_it() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    let before = mock.requests().len();
    // a close at market takes: since 1.3 it pays KERF nothing and carries its code at a fee of 0
    desk.handle
        .request(ApiRequest::ClosePosition {
            coin: "ETH".into(),
            fraction: 0.5,
            maker: false,
        })
        .await
        .unwrap();
    desk.state_where("half closed", |s| shown_position(s, "ETH") < d("0.05"))
        .await;
    let requests = mock.requests();
    let planned = order_actions(&requests[before..]);
    assert_eq!(planned.len(), 1, "{planned:?}");
    assert_eq!(
        planned[0].action["builder"]["f"], 0,
        "a close that takes carries the code at a fee of 0: {}",
        planned[0].action
    );
    assert_eq!(planned[0].action["orders"][0]["r"], true);

    // a bot's Smart Maker that closes carries the code, and goes again without it when the
    // exchange refuses the code
    mock.revoke_builder(true);
    let before = mock.requests().len();
    desk.handle
        .request(ApiRequest::ChaseStart(ChaseParams {
            reduce_only: true,
            ..bots(maker("ETH", false, 0.02))
        }))
        .await
        .unwrap();
    until("the stamped close and its bare copy", || {
        order_actions(&mock.requests()[before..]).len() >= 2
    })
    .await;
    let requests = mock.requests();
    let sent = order_actions(&requests[before..]);
    assert!(has_builder(sent[0]) && !has_builder(sent[1]), "{sent:?}");
    assert_eq!(sent[0].action["orders"], sent[1].action["orders"]);
    assert_eq!(sent[0].action["orders"][0]["t"]["limit"]["tif"], "Alo");
    assert_eq!(sent[0].action["orders"][0]["r"], true);
    let said = desk
        .state_where("the fallback said", |s| {
            critical_alerts(s)
                .iter()
                .any(|a| a.contains("sent again at once without it"))
        })
        .await;
    assert!(!critical_alerts(&said).is_empty());
    stop(desk).await;
}

/// An order that pays KERF nothing carries its code at a fee of 0. When the exchange refuses that
/// code, the order goes again at once without it, and the orders after it go without the code.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_code_at_a_fee_of_0_goes_again_without_it() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.04), "1999.9").await;
    mock.revoke_builder(true);
    let close = |fraction: f64| ApiRequest::ClosePosition {
        coin: "ETH".into(),
        fraction,
        maker: false,
    };
    let before = mock.requests().len();
    desk.handle.request(close(0.5)).await.unwrap();
    desk.state_where("half closed", |s| shown_position(s, "ETH") < d("0.04"))
        .await;
    let requests = mock.requests();
    let sent = order_actions(&requests[before..]);
    assert_eq!(sent.len(), 2, "{sent:?}");
    assert_eq!(sent[0].action["builder"]["f"], 0, "{}", sent[0].action);
    assert!(!has_builder(sent[1]), "{}", sent[1].action);
    assert_eq!(sent[0].action["orders"], sent[1].action["orders"]);

    // the next one goes without the code at once
    let before = mock.requests().len();
    desk.handle.request(close(1.0)).await.unwrap();
    desk.state_where("flat", |s| shown_position(s, "ETH") == Decimal::ZERO)
        .await;
    let requests = mock.requests();
    let sent = order_actions(&requests[before..]);
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert!(!has_builder(sent[0]), "{}", sent[0].action);
    assert!(
        critical_alerts(&desk.state()).is_empty(),
        "nothing to approve again: no alarm"
    );
    stop(desk).await;
}

/// The trading socket follows BTC's `bbo` as its beacon and does not subscribe to `allMids`. On a
/// desk that trades another market the beacon speaks, is armed, and creates no BTC market on the
/// desk.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_trading_socket_follows_btc_bbo_and_not_all_mids() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let armed = desk
        .state_where("the beacon armed", |s| {
            s["feed_watchdog"]["beacon"]["armed"] == true
        })
        .await;
    let beacon = &armed["feed_watchdog"]["beacon"];
    println!("beacon = {beacon}");
    assert_eq!(beacon["stream"], "bbo");
    assert_eq!(beacon["coin"], "BTC");
    assert!(beacon["frames"].as_u64().unwrap() >= 3);
    assert_eq!(
        beacon["stale_after_ms"], 10_000,
        "ten seconds of silence behind live pongs is the limit"
    );
    assert_eq!(armed["feed_watchdog"]["beacon_trips"], 0);
    assert!(mock.is_subscribed("bbo", "BTC"));
    let coverage = mock.coverage();
    assert!(
        !coverage.subscriptions.contains_key("allMids"),
        "no socket of the desk subscribes to allMids: {:?}",
        coverage.subscriptions
    );
    // the beacon keeps speaking: a second later there are more frames, and still no trip
    let frames = beacon["frames"].as_u64().unwrap();
    let later = desk
        .state_where("more beacon frames", |s| {
            s["feed_watchdog"]["beacon"]["frames"]
                .as_u64()
                .is_some_and(|now| now > frames)
        })
        .await;
    assert_eq!(later["feed_watchdog"]["trips"], 0);
    stop(desk).await;
}

fn spot_orders(requests: &[MockRequest]) -> Vec<Value> {
    order_actions(requests)
        .into_iter()
        .flat_map(|r| r.action["orders"].as_array().cloned().unwrap_or_default())
        .filter(|o| {
            o["a"]
                .as_u64()
                .is_some_and(|a| (10_000..100_000).contains(&a))
        })
        .collect()
}

/// A Cash & Carry pair under FLATTEN ALL with the saved default (`Unwind spot carry legs` on):
/// the pair sells its spot and buys its short back, every request without a builder code, and the
/// account ends with neither leg.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_closes_both_legs_of_a_carry_pair_without_a_builder_code() {
    let (mock, desk) = desk_on(&[SPOT_COIN, PERP_COIN]).await;
    open_carry(&mock, &desk).await;
    assert_eq!(mock.position(PERP_COIN), d("-2.5"));
    assert!(mock.spot_total(BASE_TOKEN) > d("2.4"));
    let policy = desk.state();
    assert_eq!(flatten_state(&policy)["unwind_spot"], true, "on by default");
    let pressed = mock.requests().len();
    let answer = desk
        .handle
        .request(ApiRequest::FlattenAll { sell_spot: None })
        .await
        .unwrap();
    assert_eq!(answer["pairs_closing"], 1, "{answer}");
    assert_eq!(answer["spot_unwinding"], 1, "{answer}");
    assert_eq!(answer["spot_unhedged"], 0, "{answer}");
    until("neither leg left on the exchange", || {
        mock.position(PERP_COIN).is_zero() && mock.spot_total(BASE_TOKEN) < d("0.05")
    })
    .await;
    let requests = mock.requests();
    let closing = order_actions(&requests[pressed..]);
    assert!(closing.len() >= 2, "{closing:?}");
    for request in &closing {
        assert!(
            !has_builder(request),
            "a leg closed by FLATTEN ALL with a builder code: {}",
            request.action
        );
    }
    let sold = spot_orders(&requests[pressed..]);
    assert!(
        !sold.is_empty() && sold.iter().all(|o| o["b"] == false && o["r"] == false),
        "the spot leg is sold (spot has no reduce-only): {sold:?}"
    );
    stop(desk).await;
}

// Spot and a perp short held with NO pair behind them: since v1.2.0 FLATTEN ALL never sells that
// spot. The test of the rule on the exchange is in `mock_v120_tests.rs`.
