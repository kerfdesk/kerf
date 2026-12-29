// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The reads have filled their share of the minute and a position with its stop is closed (the live run of 25.12):
//! FLATTEN ALL closed it within a second, the account was read 28 s later. The stop the exchange had taken off went back
//! up on a flat account, and the desk told of a position that remained.

use super::mock_chaos_tests::{desk_on, flat_and_empty, long_position, maker, stop_at};
use super::*;
use crate::mock_exchange::{MockExchange, PERP_COIN};
use hl_core::client::ip_weight;

/// A long of 0.05 ETH with a stop and a target on the exchange, in a minute the reads have filled.
async fn protected_in_a_full_minute() -> (MockExchange, mock_exchange_tests::LiveDesk) {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    let cfg = BracketConfig {
        tp_pct: Some(5.0),
        ..stop_at(3.0).unwrap()
    };
    desk.handle
        .request(ApiRequest::PositionStop {
            coin: "ETH".into(),
            cfg,
        })
        .await
        .unwrap();
    mock_exchange_tests::wait_for("the stop and the target on the exchange", || async {
        (triggers(&mock) == 2).then_some(())
    })
    .await;
    // the reads that are on their way are answered before the door is there
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    ip_weight::pace_host(&mock.api_url);
    let share = ip_weight::cap() * ip_weight::POSITIONS_SHARE_PCT / 100;
    ip_weight::note(&mock.api_url, share, now_ms());
    (mock, desk)
}

fn triggers(mock: &MockExchange) -> usize {
    mock.orders()
        .iter()
        .filter(|o| o.trigger_px.is_some())
        .count()
}

/// The trigger orders sent since request `from`.
fn stops_sent(mock: &MockExchange, from: usize) -> Vec<Value> {
    mock.requests()[from..]
        .iter()
        .flat_map(|r| r.action["orders"].as_array().cloned().unwrap_or_default())
        .filter(|o| o["t"]["trigger"].is_object())
        .collect()
}

/// The desk shows no position within `most`, and nothing is placed for it until ten seconds after the close (a stop the
/// exchange took off goes back up after five).
async fn closed_and_known(
    mock: &MockExchange,
    desk: &mock_exchange_tests::LiveDesk,
    from: usize,
    most: Duration,
) {
    let began = Instant::now();
    flat_and_empty(mock).await;
    let known = desk
        .state_within("the desk knows that it is flat", most, |s| {
            s["positions"].as_array().is_some_and(|p| p.is_empty())
        })
        .await;
    println!(
        "MEASURE known after {:?}: {}",
        began.elapsed(),
        known["positions"]
    );
    tokio::time::sleep(Duration::from_secs(10)).await;
    let sent = stops_sent(mock, from);
    assert!(sent.is_empty(), "a stop for a closed position: {sent:?}");
    assert_eq!(mock.orders().len(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_in_a_full_minute_reads_the_account_and_leaves_no_stop() {
    let (mock, mut desk) = protected_in_a_full_minute().await;
    // an order takes its second to the exchange, as it did: the look at the cancels is over before the close fills
    mock.delay_arrival(1_100);
    let from = mock.requests().len();
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(false),
        })
        .await
        .unwrap();
    closed_and_known(&mock, &desk, from, Duration::from_secs(4)).await;
    let state = desk.state();
    let last = &state["flatten"]["last"];
    println!("flatten.last = {last}");
    assert_eq!(last["state"], "flat");
    assert_eq!(last["rounds_sent"], 1, "closed once, not asked again");
    assert_eq!(state["flatten"]["residual"], json!([]));
    desk.handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_close_in_a_full_minute_leaves_no_stop() {
    let (mock, mut desk) = protected_in_a_full_minute().await;
    let from = mock.requests().len();
    desk.handle
        .request(ApiRequest::ClosePosition {
            coin: "ETH".into(),
            fraction: 1.0,
            maker: false,
        })
        .await
        .unwrap();
    closed_and_known(&mock, &desk, from, Duration::from_secs(4)).await;
    desk.handle.shutdown().await;
}

/// FORCE FLATTEN reads the account before its first close: that read does not wait for room either.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn force_flatten_in_a_full_minute_reads_the_account_at_once() {
    let (mock, mut desk) = protected_in_a_full_minute().await;
    let (from, asked) = (mock.requests().len(), account_reads(&mock));
    desk.handle.request(ApiRequest::FlattenForce).await.unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(account_reads(&mock) > asked, "asked with the press");
    closed_and_known(&mock, &desk, from, Duration::from_secs(4)).await;
    desk.handle.shutdown().await;
}

/// How often the account's positions were asked for.
fn account_reads(mock: &MockExchange) -> usize {
    mock.info_requests()
        .iter()
        .filter(|r| r.kind() == "clearinghouseState")
        .count()
}

/// Two positions with a stop and a target each close at once: the exchange takes four orders off, and that is not
/// four reads of the account.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stops_taken_off_together_are_one_read_of_the_account() {
    let coins = ["ETH", PERP_COIN];
    let (mock, mut desk) = desk_on(&coins).await;
    for coin in coins {
        desk.handle
            .request(ApiRequest::MarketOrder(
                serde_json::from_value(json!({ "coin": coin, "is_buy": true, "usd": 100.0 }))
                    .unwrap(),
            ))
            .await
            .unwrap();
        desk.state_where("the position", |s| {
            s["positions"].to_string().contains(coin)
        })
        .await;
        let cfg = BracketConfig {
            tp_pct: Some(5.0),
            ..stop_at(3.0).unwrap()
        };
        desk.handle
            .request(ApiRequest::PositionStop {
                coin: coin.into(),
                cfg,
            })
            .await
            .unwrap();
    }
    mock_exchange_tests::wait_for("four triggers", || async {
        (triggers(&mock) == 4).then_some(())
    })
    .await;
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    let (from, asked) = (mock.requests().len(), account_reads(&mock));
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(false),
        })
        .await
        .unwrap();
    closed_and_known(&mock, &desk, from, Duration::from_secs(4)).await;
    let reads = account_reads(&mock) - asked;
    println!("MEASURE reads of the account in ten seconds: {reads}");
    assert!(reads <= 12, "{reads}");
    desk.handle.shutdown().await;
}

/// The account cannot be read at all, and the fill of the close was lost: the stop waits half a minute, then goes back up
/// for the position the desk knows, and comes off when the account answers. The run says that it does not know what is left, not that a position remains.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_removed_stop_goes_back_up_when_the_account_stays_unread() {
    let (mock, mut desk) = protected_in_a_full_minute().await;
    let from = mock.requests().len();
    mock.fail_info("clearinghouseState", None, 502, 100_000);
    mock.drop_fills(true);
    let began = Instant::now();
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(false),
        })
        .await
        .unwrap();
    flat_and_empty(&mock).await;
    let said = desk
        .state_within("the run has ended", Duration::from_secs(40), |s| {
            s["flatten"]["residual"]
                .as_array()
                .is_some_and(|r| !r.is_empty())
        })
        .await;
    println!(
        "MEASURE after {:?}: {}",
        began.elapsed(),
        said["flatten"]["residual"]
    );
    assert_eq!(said["flatten"]["residual"][0]["confirmed"], false);
    let told = said["alerts"].to_string();
    assert!(told.contains("FLATTEN ALL UNVERIFIED"), "{told}");
    assert!(!told.contains("RESIDUAL POSITION REMAINS"), "{told}");
    while began.elapsed() < Duration::from_secs(25) {
        assert!(
            stops_sent(&mock, from).is_empty(),
            "at {:?}",
            began.elapsed()
        );
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    // (the mock refuses a stop without a position, Hyperliquid lets it rest)
    mock_exchange_tests::wait_for("the stop is sent again", || async {
        (!stops_sent(&mock, from).is_empty()).then_some(())
    })
    .await;
    println!("MEASURE the stop is sent again after {:?}", began.elapsed());
    mock.heal_info();
    desk.state_within(
        "the account is read, and flat",
        Duration::from_secs(20),
        |s| s["positions"].as_array().is_some_and(|p| p.is_empty()),
    )
    .await;
    flat_and_empty(&mock).await;
    desk.handle.shutdown().await;
}

/// The account cannot be read, but the fill of the close says that nothing is left: the stop is not sent again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_removed_stop_stays_off_when_the_fill_says_the_position_is_closed() {
    let (mock, mut desk) = protected_in_a_full_minute().await;
    let from = mock.requests().len();
    mock.fail_info("clearinghouseState", None, 502, 100_000);
    let began = Instant::now();
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(false),
        })
        .await
        .unwrap();
    flat_and_empty(&mock).await;
    while began.elapsed() < Duration::from_secs(36) {
        assert!(
            stops_sent(&mock, from).is_empty(),
            "at {:?}",
            began.elapsed()
        );
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    desk.handle.shutdown().await;
}

/// The account cannot be read and the closes are refused: the run ends without knowing what is left. Read again, the
/// position is there: it is called what it is, once, and the reads wait for their turn again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_position_that_did_remain_is_called_so_once_the_account_is_read() {
    let (mock, mut desk) = protected_in_a_full_minute().await;
    let gone = "Order could not immediately match against any resting orders. asset=1";
    mock.refuse("ETH", Some("Ioc"), gone, 100);
    mock.fail_info("clearinghouseState", None, 502, 100_000);
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(false),
        })
        .await
        .unwrap();
    let row = |s: &Value| s["flatten"]["residual"][0].clone();
    let told = |s: &Value, words: &str| {
        s["alerts"].as_array().map_or(0, |all| {
            all.iter()
                .filter(|a| a["message"].as_str().is_some_and(|m| m.contains(words)))
                .count()
        })
    };
    let ended = desk
        .state_within("the run has ended", Duration::from_secs(60), |s| {
            row(s)["coin"] == "ETH" && s["flatten"]["running"].is_null()
        })
        .await;
    println!("MEASURE unread: {}", row(&ended));
    assert_eq!(row(&ended)["confirmed"], false);
    assert_eq!(told(&ended, "FLATTEN ALL UNVERIFIED"), 1);
    assert_eq!(told(&ended, "RESIDUAL POSITION REMAINS"), 0);
    // the minute is as full as it was
    let share = ip_weight::cap() * ip_weight::POSITIONS_SHARE_PCT / 100;
    let used = ip_weight::used(&mock.api_url, now_ms());
    ip_weight::note(&mock.api_url, share.saturating_sub(used), now_ms());
    mock.heal_info();
    let read = desk
        .state_within("the account is read", Duration::from_secs(8), |s| {
            row(s)["confirmed"] == true
        })
        .await;
    println!("MEASURE read: {}", row(&read));
    assert_eq!(row(&read)["szi"], "0.05");
    assert_eq!(told(&read, "RESIDUAL POSITION REMAINS"), 1);
    // what was on its way is answered; then nothing is read past the door any more
    tokio::time::sleep(Duration::from_secs(1)).await;
    let asked = account_reads(&mock);
    tokio::time::sleep(Duration::from_secs(12)).await;
    assert_eq!(account_reads(&mock), asked, "the reads wait again");
    assert_eq!(told(&desk.state(), "RESIDUAL POSITION REMAINS"), 1);
    assert_eq!(mock.position("ETH"), Decimal::new(5, 2));
    assert_eq!(triggers(&mock), 2, "and it keeps its stop and its target");
    desk.handle.shutdown().await;
}
