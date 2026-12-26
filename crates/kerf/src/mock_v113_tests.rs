// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.1.3 failure-mode tests: the desk in LIVE mode against the mock exchange while the things
//! the full-stack audit named go wrong - a revoked builder approval under FLATTEN ALL, an agent
//! wallet the exchange no longer knows, a closing round sized on an account read that lags, a
//! stream that outruns the REST answer, a socket whose pong lives while its data is dead.

use super::mock_chaos_tests::{
    bots, chase, critical_alerts, d, desk_on, flat_and_empty, flatten_state, long_position, maker,
    resting_where, shown_position, start_maker, stop, thin_eth_book, until,
};
use super::*;
use crate::mock_exchange::{MockRequest, PERP_COIN};

/// Every order of every `order` action in `requests`: (the order, whether its action carried a
/// builder code).
fn orders_of(requests: &[MockRequest]) -> Vec<(Value, bool)> {
    requests
        .iter()
        .filter(|r| r.kind() == "order")
        .flat_map(|r| {
            let stamped = r.action.get("builder").is_some_and(|b| !b.is_null());
            r.action["orders"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(move |order| (order, stamped))
        })
        .collect()
}

/// The account revoked the builder fee approval and FLATTEN ALL is pressed. Since v1.1.4 the
/// closing order of a FLATTEN ALL round carries no builder code from its first attempt, so the
/// revoked approval costs it nothing: one request, the position closed in the same round, no
/// alert. An order that opens is still refused and never loses its fee.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_closes_although_the_builder_fee_was_revoked() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    mock.revoke_builder(true);
    let pressed = mock.requests().len();
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .await
        .unwrap();
    flat_and_empty(&mock).await;
    let done = desk
        .state_where("the run ended flat", |s| {
            flatten_state(s)["last"]["state"] == "flat" && flatten_state(s)["running"].is_null()
        })
        .await;
    assert_eq!(
        flatten_state(&done)["last"]["rounds_sent"],
        1,
        "the retry is part of the same round: {}",
        flatten_state(&done)["last"]
    );
    let sent = orders_of(&mock.requests()[pressed..]);
    assert_eq!(sent.len(), 1, "one closing order, no retry: {sent:?}");
    assert!(
        !sent[0].1,
        "without the builder code from the first attempt"
    );
    assert_eq!(sent[0].0["r"], true, "reduce-only");
    assert!(
        !critical_alerts(&done)
            .iter()
            .any(|a| a.contains("sent again at once without it")),
        "nothing was refused, nothing sent twice: {:?}",
        critical_alerts(&done)
    );
    assert!(
        !critical_alerts(&done)
            .iter()
            .any(|a| a.contains("could not close") || a.contains("RESIDUAL")),
        "{:?}",
        critical_alerts(&done)
    );

    // an order that opens: refused for its builder code, and that is the end of it
    let before = mock.requests().len();
    let id = start_maker(&desk, bots(maker(PERP_COIN, true, 1.0))).await;
    let ended = desk
        .state_where("the maker failed", |s| !chase(s, id)["outcome"].is_null())
        .await;
    assert_eq!(chase(&ended, id)["outcome"], "failed");
    tokio::time::sleep(Duration::from_millis(500)).await;
    let opening = orders_of(&mock.requests()[before..]);
    assert!(
        !opening.is_empty() && opening.iter().all(|(_, stamped)| *stamped),
        "an opening order is never sent without its builder code: {opening:?}"
    );
    assert_eq!(mock.open_orders(), 0);
    stop(desk).await;
}

/// The same with an exchange stop: a protective reduce-only trigger placed after the approval was
/// revoked lands on the exchange at its first attempt (a stop-loss carries no builder code).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exchange_stop_is_placed_although_the_builder_fee_was_revoked() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    mock.revoke_builder(true);
    desk.handle
        .request(ApiRequest::PositionStop {
            coin: "ETH".into(),
            cfg: BracketConfig {
                stop_pct: Some(5.0),
                stop_px: None,
                tp_pct: None,
                tp_px: None,
                tp_ladder: Vec::new(),
            },
        })
        .await
        .unwrap();
    until("the stop on the exchange", || mock.open_triggers() == 1).await;
    let sent = orders_of(&mock.requests());
    let triggers: Vec<&(Value, bool)> = sent
        .iter()
        .filter(|(order, _)| !order["t"]["trigger"].is_null())
        .collect();
    assert_eq!(triggers.len(), 1, "one request for the stop: {sent:?}");
    let (order, stamped) = triggers[0];
    assert!(
        !stamped,
        "no builder code on a stop-loss, from the first attempt"
    );
    assert_eq!(order["r"], true);
    assert_eq!(mock.position("ETH"), d("0.05"));
    stop(desk).await;
}

/// The exchange answers "User or API Wallet ... does not exist." (the agent expired or was
/// replaced). The first refusal stops everything: a working Smart Maker does not retry, further
/// orders are refused inside the desk without a request, and one alert says what to do.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unknown_agent_stops_the_retries_and_raises_one_alert() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    resting_where(&mock, PERP_COIN, "the order at the best bid", |o| {
        o.px == d("40.01")
    })
    .await;
    mock.forget_agent(true);
    // the market moves away: the maker wants to follow, and its request is refused
    mock.set_book(
        PERP_COIN,
        &[("40.03", "0.6"), ("40.02", "5")],
        &[("40.05", "5")],
    );
    let held = desk
        .state_where("the agent reported invalid", |s| s["agent_invalid"] == true)
        .await;
    let alerts: Vec<String> = critical_alerts(&held)
        .into_iter()
        .filter(|a| a.starts_with("AGENT WALLET NOT VALID"))
        .collect();
    assert_eq!(alerts.len(), 1, "{alerts:?}");
    assert!(
        alerts[0].contains("approve the agent again"),
        "{}",
        alerts[0]
    );
    let hits = mock.agent_gone_hits();
    assert!(hits >= 1);
    // a manual order, a second maker, three seconds of a moving market: nothing reaches the exchange
    let second = desk
        .handle
        .request(ApiRequest::ChaseStart(maker(PERP_COIN, false, 1.0)))
        .await;
    for step in 0..6 {
        let bid = format!("40.0{}", 3 + step % 2);
        mock.set_book(PERP_COIN, &[(bid.as_str(), "0.6")], &[("40.07", "5")]);
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let after = mock.agent_gone_hits();
    assert!(
        after <= hits + 1,
        "{} request(s) went out after the agent was known invalid (second maker: {second:?})",
        after - hits
    );
    let now = desk.state();
    assert_eq!(
        critical_alerts(&now)
            .iter()
            .filter(|a| a.starts_with("AGENT WALLET NOT VALID"))
            .count(),
        1,
        "said once"
    );
    assert!(chase(&now, id)["outcome"].is_null() || chase(&now, id)["outcome"] != "done");
    stop(desk).await;
}

/// Every closing order of FLATTEN ALL - each round of the escalating mode and FORCE FLATTEN - is
/// reduce-only on the wire, also when the account read lags and a round is sized on a position
/// that is already smaller: the exchange can then fill no more than what is open, and the
/// position never turns into the other side.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_flatten_round_is_reduce_only_and_never_reverses() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    desk.handle
        .request(ApiRequest::FlattenConfig(Some(
            crate::core::FlattenConfig {
                mode: Some(crate::core::FlattenMode::Escalating),
                slippage_cap_pct: None,
                unwind_spot: None,
            },
        )))
        .await
        .unwrap();
    thin_eth_book(&mock, "0.02");
    tokio::time::sleep(Duration::from_millis(400)).await;
    // the account the desk reads stays the one from before the press for a while: its second
    // round is decided on a position the first round already cut
    mock.freeze_account(1_500);
    let pressed = mock.requests().len();
    let fills_before = mock.fills().len();
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .await
        .unwrap();
    desk.state_where("the run over", |s| {
        flatten_state(s)["running"].is_null() && !flatten_state(s)["last"].is_null()
    })
    .await;
    // whatever it left, FORCE FLATTEN takes (refused when nothing is open)
    let _ = desk.handle.request(ApiRequest::FlattenForce).await;
    flat_and_empty(&mock).await;
    let flat = desk
        .state_where("flat", |s| {
            flatten_state(s)["running"].is_null() && shown_position(s, "ETH").is_zero()
        })
        .await;
    assert!(shown_position(&flat, "ETH").is_zero());
    let sent = orders_of(&mock.requests()[pressed..]);
    assert!(sent.len() >= 2, "more than one round: {sent:?}");
    for (order, _) in &sent {
        assert_eq!(
            order["r"], true,
            "a closing order without reduce-only: {order}"
        );
        assert_eq!(order["b"], false, "only sells close a long: {order}");
        assert_eq!(order["t"]["limit"]["tif"], "Ioc", "{order}");
    }
    // over the fills: the long only shrinks, to exactly zero
    let mut position = d("0.05");
    for fill in &mock.fills()[fills_before..] {
        assert!(!fill.is_buy, "{fill:?}");
        position -= fill.sz;
        assert!(position >= Decimal::ZERO, "sold through zero: {fill:?}");
    }
    assert!(position.is_zero());
    assert_eq!(mock.position("ETH"), Decimal::ZERO);
    stop(desk).await;
}

/// The "living corpse": the socket stays open and every ping is answered, but the exchange's
/// fan-out has stalled - no book, no trade, no account event, and no beacon (BTC's `bbo`). The
/// transport contour sees a healthy connection (pongs every two seconds). The beacon contour does
/// not: once BTC's `bbo`, which never rests on a live exchange, has been silent for ten seconds the desk
/// raises STALE_FEED, holds the engines, opens the sockets again and re-reads orders and account
/// over REST. When the streams come back the hold ends and the engine works again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_pong_with_a_dead_market_stream_trips_stale_feed() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    resting_where(&mock, PERP_COIN, "the order at the best bid", |o| {
        o.px == d("40.01")
    })
    .await;
    // the beacon has to be known alive first: three frames, a second apart on the mock
    tokio::time::sleep(Duration::from_millis(3_500)).await;
    let calm = desk.state();
    assert_eq!(
        calm["feed_watchdog"]["trips"], 0,
        "{}",
        calm["feed_watchdog"]
    );
    let sockets_before = mock.sockets();
    mock.stall_streams(true);
    let started = std::time::Instant::now();

    // the pong keeps the transport alive: for the first eight seconds nothing trips
    while started.elapsed() < Duration::from_secs(8) {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let now = desk.state();
        assert_eq!(
            now["feed_watchdog"]["trips"],
            0,
            "{:?} into the stall: {}",
            started.elapsed(),
            now["feed_watchdog"]
        );
        assert!(
            now["feed"]["silent_ms"].as_u64().unwrap_or(0) < 4_500,
            "the socket itself is not silent: {}",
            now["feed"]
        );
    }
    let tripped = desk
        .state_where("STALE_FEED raised by the beacon", |s| {
            s["feed_watchdog"]["beacon_trips"].as_u64() == Some(1)
        })
        .await;
    let took = started.elapsed();
    println!("beacon trip after {took:?}: {}", tripped["feed_watchdog"]);
    assert!(
        took >= Duration::from_secs(9) && took < Duration::from_secs(14),
        "{took:?}"
    );
    let alert = critical_alerts(&tripped)
        .into_iter()
        .find(|a| a.starts_with("STALE_FEED"))
        .expect("a critical alert");
    assert!(
        alert.contains("still answers pings") && alert.contains("BTC bbo beacon"),
        "{alert}"
    );
    // the sockets were opened again by the desk itself
    until("new sockets", || mock.sockets().0 > sockets_before.0).await;
    // while the fan-out is still dead a new entry is refused: the market has no fresh data
    let refused = desk
        .handle
        .request(ApiRequest::ChaseStart(maker(PERP_COIN, true, 1.0)))
        .await;
    assert!(refused.is_err(), "{refused:?}");

    mock.stall_streams(false);
    let healed = desk
        .state_where("the hold over", |s| {
            s["feed_watchdog"]["state"] == "ok" && s["ws"]["connected"] == true
        })
        .await;
    assert!(healed["feed_watchdog"]["trips"].as_u64().unwrap() >= 1);
    // the engine is where it was, and the desk takes a new entry again
    resting_where(&mock, PERP_COIN, "the order still at the best bid", |o| {
        o.px == d("40.01")
    })
    .await;
    assert!(chase(&desk.state(), id)["outcome"].is_null());
    let mut again = desk
        .handle
        .request(ApiRequest::ChaseStart(maker(PERP_COIN, true, 1.0)))
        .await;
    for _ in 0..20 {
        if again.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        again = desk
            .handle
            .request(ApiRequest::ChaseStart(maker(PERP_COIN, true, 1.0)))
            .await;
    }
    assert!(again.is_ok(), "{again:?}");
    stop(desk).await;
}

/// The streams outrun the REST answer. The exchange rests the order and a taker fills it in full
/// at once; `orderUpdates` and `userFills` reach the desk over the socket while the answer to the
/// POST ("resting", with the order id) is still on its way and arrives hundreds of milliseconds
/// later. The client order id was made before the POST, so the fill is the task's from the first
/// frame; the late "resting" does not bring a filled order back to life: the fill is counted
/// once, the task is done, no order is listed and nothing more is sent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fills_over_the_socket_ahead_of_the_rest_answer_are_counted_once() {
    for delay_ms in [30u64, 400] {
        let (mock, desk) = desk_on(&[PERP_COIN]).await;
        mock.delay_answers(delay_ms);
        let before = mock.requests().len();
        let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
        // on the exchange's book before its answer has left
        resting_where(&mock, PERP_COIN, "the order on the book", |o| {
            o.px == d("40.01")
        })
        .await;
        let placed = mock.requests()[before..].last().unwrap().action.clone();
        assert!(
            placed["orders"][0]["c"]
                .as_str()
                .is_some_and(|c| c.len() == 34),
            "a 128-bit client id travels with the order: {placed}"
        );
        mock.taker(PERP_COIN, false, "40.01", "1000");
        let done = desk
            .state_where("the task done", |s| chase(s, id)["outcome"] == "done")
            .await;
        assert_eq!(
            chase(&done, id)["filled_sz"],
            "1",
            "{delay_ms} ms: {}",
            chase(&done, id)
        );
        // long enough for the late answer and every periodic read to have come round
        tokio::time::sleep(Duration::from_millis(delay_ms + 1_500)).await;
        let settled = desk.state();
        let task = chase(&settled, id);
        assert_eq!(
            (task["outcome"].as_str(), task["filled_sz"].as_str()),
            (Some("done"), Some("1")),
            "{delay_ms} ms: {task}"
        );
        assert_eq!(shown_position(&settled, PERP_COIN), d("1"), "{delay_ms} ms");
        assert_eq!(mock.position(PERP_COIN), d("1"));
        assert!(
            settled["orders"].as_array().is_none_or(|o| o.is_empty()),
            "{delay_ms} ms: a filled order is listed again: {}",
            settled["orders"]
        );
        let sent: Vec<String> = mock.requests()[before..]
            .iter()
            .map(|r| r.kind().to_string())
            .collect();
        assert_eq!(
            sent,
            ["order"],
            "{delay_ms} ms: one order, nothing after it"
        );
        assert_eq!(mock.open_orders(), 0);
        mock.delay_answers(0);
        stop(desk).await;
    }
}
