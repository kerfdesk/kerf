// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! 1.3.0 RC7: every read goes through one door. A burst of reads (the account at the switch to
//! LIVE, a bot loading its markets) spreads over seconds and the minute stays under the share the
//! reads may fill; FLATTEN ALL's own reads do not wait.

use super::mock_chaos_tests::{desk_on, ready, stop};
use super::mock_exchange_tests::LiveDesk;
use super::*;
use crate::mock_exchange::{MockExchange, PERP_COIN};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_burst_of_reads_waits_at_the_door_and_the_minute_stays_under_its_share() {
    use hl_core::client::ip_weight;
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    ip_weight::pace_host(&mock.api_url);
    let desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, &["ETH"]).await;

    let share = ip_weight::cap() * ip_weight::READ_SHARE_PCT / 100;
    let now = hl_core::now_ms();
    let used = ip_weight::used(&mock.api_url, now);
    // the minute nearly full, with weight that leaves the window in 1.5 s
    ip_weight::note(&mock.api_url, share.saturating_sub(used + 10), now - 58_500);
    let reader = Arc::new(
        hl_core::client::HlClient::with_test_endpoint(Network::Mainnet, &mock.api_url).unwrap(),
    );
    let started = hl_core::now_ms();
    let mut burst = tokio::task::JoinSet::new();
    for _ in 0..40 {
        let reader = reader.clone();
        let body = json!({ "type": "clearinghouseState", "user": user.to_hex(), "dex": "" });
        burst.spawn(async move { reader.info::<Value>(body).await.is_ok() });
    }
    let mut most = 0;
    let mut answered = 0;
    while answered < 40 {
        tokio::select! {
            done = burst.join_next() => {
                assert!(done.unwrap().unwrap(), "every read of the burst is answered");
                answered += 1;
            }
            _ = tokio::time::sleep(Duration::from_millis(10)) => {}
        }
        most = most.max(ip_weight::used(&mock.api_url, hl_core::now_ms()));
    }
    let took = hl_core::now_ms() - started;
    // the desk's own actions on top of the reads are few: a little room over the share is theirs
    assert!(
        most <= share + 20,
        "the minute went to {most} of a share of {share}"
    );
    assert!(
        took >= 1_000,
        "the burst waited for the heavy minute to leave: {took} ms"
    );
    assert!(took < 15_000, "and not longer: {took} ms");

    // FLATTEN ALL in a full minute: its look at the orders does not wait
    ip_weight::note(&mock.api_url, share, hl_core::now_ms());
    let since = hl_core::now_ms();
    desk.handle
        .request(ApiRequest::FlattenAll { sell_spot: None })
        .await
        .unwrap();
    let state = desk
        .state_where("the REST check of the press", |s| {
            s["panic"]["verify"]["started_ms"]
                .as_u64()
                .is_some_and(|at| at >= since)
                && s["panic"]["verify"]["state"] == "clean"
        })
        .await;
    assert!(
        hl_core::now_ms() - since < 10_000,
        "the exit's reads went at once: {}",
        state["panic"]["verify"]
    );
}

/// A line of an order sent in LIVE carries what the exchange was sent: the time of the send, the
/// nonce it was signed with, its client order id and its builder code.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_live_order_line_carries_its_send_time_nonce_cloid_and_builder() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let params = LadderParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        total_usd: 200.0,
        orders: 4,
        start_bps: 10.0,
        end_bps: 40.0,
        start_px: None,
        end_px: None,
        profile: hl_engines::ladder::Profile::Flat,
        skew: 3.0,
        tp_bps: None,
        exchange_stop: None,
        max_total_usd: None,
        risk_usd: None,
        limit: false,
    };
    desk.handle
        .request(ApiRequest::LadderStart(params))
        .await
        .expect("the ladder starts");
    let state = desk
        .state_where("the batch answered", |s| {
            s["exec_log"]
                .as_array()
                .is_some_and(|rows| rows.iter().any(|r| r["kind"] == "batch"))
        })
        .await;
    let row = state["exec_log"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["kind"] == "batch")
        .cloned()
        .unwrap();
    let sent = mock
        .requests()
        .into_iter()
        .find(|r| r.kind() == "order")
        .expect("the ladder's request");
    assert_eq!(row["cloid"], sent.action["orders"][0]["c"], "{row}");
    assert!(
        row["nonce"].as_u64().is_some_and(|n| n > 1_700_000_000_000),
        "{row}"
    );
    assert!(row["send_us"].as_u64().is_some(), "{row}");
    let builder = row["builder"].as_str().unwrap_or_default();
    let expected = match sent.action["builder"]["f"].as_u64() {
        Some(f) => format!("kerf:{f}"),
        None => "none".to_string(),
    };
    assert_eq!(builder, expected, "{row}");
    stop(desk).await;
}
