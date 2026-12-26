// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A fill asks for the positions at once, and the stop takes its size from that look. A look that brings nothing (the
//! exchange refuses it, or answers with the account of the moment before the fill) is made again at once: in a full
//! minute the next one by the clock is half a minute to a minute away, and the stop covers the old size until then.

use super::mock_chaos_tests::{long_position, maker, ready, stop_at, until};
use super::mock_exchange_tests::LiveDesk;
use super::*;
use crate::mock_exchange::{MockExchange, PERP_COIN};
use hl_core::client::ip_weight;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Look {
    Answered,
    Refused,
    BeforeTheFill,
}

fn covered(mock: &MockExchange, size: &str) -> bool {
    let size = Decimal::from_str(size).unwrap();
    let mut stops = mock.orders().into_iter().filter(|o| o.trigger_px.is_some());
    stops.any(|o| o.sz == size)
}

/// The seconds until the stop covers a position that grew in a minute filled up to `share_pct`.
async fn stop_follows(look: Look, share_pct: u32) -> f64 {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    mock.list_more_dexes(9);
    let mut desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, &["ETH", PERP_COIN]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    let cfg = stop_at(3.0).unwrap();
    let coin = "ETH".to_string();
    desk.handle
        .request(ApiRequest::PositionStop { coin, cfg })
        .await
        .unwrap();
    until("the stop", || covered(&mock, "0.05")).await;
    desk.state_where("the start-up check", |s| s["startup"]["clean"].is_boolean())
        .await;
    tokio::time::sleep(Duration::from_millis(3_500)).await;
    ip_weight::pace_host(&mock.api_url);
    let goal = ip_weight::cap() * share_pct / 100;
    let used = ip_weight::used(&mock.api_url, now_ms());
    ip_weight::note(&mock.api_url, goal.saturating_sub(used), now_ms());
    // (a look asked for before that has come back)
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    match look {
        Look::Answered => {}
        Look::Refused => mock.fail_info("clearinghouseState", None, 503, 1),
        Look::BeforeTheFill => mock.freeze_account(1_500),
    }
    let buy = json!({ "coin": "ETH", "is_buy": true, "size": 0.05 });
    let buy = ApiRequest::MarketOrder(serde_json::from_value(buy).unwrap());
    desk.handle.request(buy).await.unwrap();
    let began = Instant::now();
    let size = Decimal::from_str("0.1").unwrap();
    until("the bought size", || mock.position("ETH") == size).await;
    while !covered(&mock, "0.1") && began.elapsed() < Duration::from_secs(70) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let took = began.elapsed().as_secs_f64();
    let used = ip_weight::used(&mock.api_url, now_ms());
    println!("MEASURE {look:?}, {share_pct} % of the minute: the stop follows after {took:.1} s ({used})");
    desk.handle.shutdown().await;
    took
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_look_at_the_positions_that_brought_nothing_after_a_fill_is_made_again_at_once() {
    let mut late = Vec::new();
    for share in [30, 64, 73] {
        let looks = [Look::Answered, Look::Refused, Look::BeforeTheFill];
        let took = looks.map(|look| stop_follows(look, share));
        for (look, took) in looks.iter().zip(futures_util::future::join_all(took).await) {
            if took > 5.0 {
                late.push(format!("{look:?} at {share} %: {took:.1} s"));
            }
        }
    }
    assert!(late.is_empty(), "the stop kept the old size: {late:?}");
}
