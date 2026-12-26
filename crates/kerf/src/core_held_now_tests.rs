// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A close pressed after a fill and before the account is read again closes what is held, not what the last read showed.
//! Found on the test account on 25.12: 5 s after an entry of 0.0088 ETH a close of 100 % sold 0.0075, the size of the
//! position before it, and the next one sold the rest of the entry together with a position of its own.

use super::mock_chaos_tests::{d, desk_on, long_position, maker, thin_eth_book};
use super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::MockExchange;

async fn ask(desk: &LiveDesk, request: ApiRequest) -> Value {
    desk.handle
        .request(request)
        .await
        .unwrap_or_else(|e| panic!("refused: {e}"))
}

fn market(is_buy: bool, size: f64) -> ApiRequest {
    let body = json!({ "coin": "ETH", "is_buy": is_buy, "size": size });
    ApiRequest::MarketOrder(serde_json::from_value(body).unwrap())
}

fn close(fraction: f64) -> ApiRequest {
    ApiRequest::ClosePosition {
        coin: "ETH".into(),
        fraction,
        maker: false,
    }
}

/// The exchange holds `size`, and the desk has heard of the fill that made it so.
async fn held(mock: &MockExchange, desk: &LiveDesk, size: &str) {
    wait_for("the position on the exchange", || async {
        (mock.position("ETH") == d(size)).then_some(())
    })
    .await;
    let fills = mock.fills().len();
    desk.state_where("every fill heard", |s| {
        s["exec_log"]
            .as_array()
            .map_or(0, |all| all.iter().filter(|e| e["kind"] == "fill").count())
            >= fills
    })
    .await;
}

/// A long of 0.05 ETH the desk has read, and from here on no read of the account is answered.
async fn blind_after_the_first() -> (MockExchange, LiveDesk) {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    thin_eth_book(&mock, "5");
    mock.fail_info("clearinghouseState", None, 503, 100_000);
    // a read that was on its way when they stopped
    tokio::time::sleep(Duration::from_millis(500)).await;
    (mock, desk)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_close_right_after_an_entry_closes_the_entry_too() {
    let (mock, desk) = blind_after_the_first().await;
    ask(&desk, market(true, 0.03)).await;
    held(&mock, &desk, "0.08").await;
    assert_eq!(ask(&desk, close(1.0)).await["size"], "0.08");
    held(&mock, &desk, "0").await;
    // flat by the fills, and the last read still shows the first long: nothing is sold short, nothing is left
    let refused = desk.handle.request(close(1.0)).await.unwrap_err();
    assert!(refused.contains("no position"), "{refused}");
    // a position nobody has read yet: half of it, and half of what is left
    ask(&desk, market(true, 0.04)).await;
    held(&mock, &desk, "0.04").await;
    assert_eq!(ask(&desk, close(0.5)).await["size"], "0.02");
    held(&mock, &desk, "0.02").await;
    assert_eq!(ask(&desk, close(0.5)).await["size"], "0.01");
    held(&mock, &desk, "0.01").await;
    assert_eq!(
        mock.fills().len(),
        desk.state()["exec_log"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["kind"] == "fill")
            .count()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reverse_right_after_an_entry_turns_all_of_it() {
    let (mock, desk) = blind_after_the_first().await;
    ask(&desk, market(true, 0.03)).await;
    held(&mock, &desk, "0.08").await;
    let params = json!({ "coin": "ETH" });
    ask(
        &desk,
        ApiRequest::Reverse(serde_json::from_value(params).unwrap()),
    )
    .await;
    held(&mock, &desk, "-0.08").await;
    // and a reduce-only order takes no more than the short that is there
    let over = json!({ "coin": "ETH", "is_buy": true, "size": 0.2, "reduce_only": true });
    ask(
        &desk,
        ApiRequest::MarketOrder(serde_json::from_value(over).unwrap()),
    )
    .await;
    held(&mock, &desk, "0").await;
}

/// Chase Close of a position the account has not been read with: when the market runs, the rest goes to market.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chase_close_right_after_an_entry_closes_the_rest_at_market() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    desk.state_where("the account read", |s| s["positions"].is_array())
        .await;
    mock.fail_info("clearinghouseState", None, 503, 100_000);
    tokio::time::sleep(Duration::from_millis(500)).await;
    ask(&desk, market(true, 0.03)).await;
    held(&mock, &desk, "0.03").await;
    assert_eq!(desk.state()["positions"], json!([]), "not read yet");
    let started = ask(
        &desk,
        ApiRequest::ChaseClose(ChaseCloseParams {
            coin: "ETH".into(),
            fraction: 1.0,
            escalate_bps: Some(20.0),
        }),
    )
    .await;
    assert_eq!(started["size"], "0.03");
    wait_for("the passive close rests", || async {
        mock.orders()
            .iter()
            .any(|o| o.coin == "ETH" && !o.is_buy)
            .then_some(())
    })
    .await;
    // 1 % against the long: past the 20 bps
    mock.shock("ETH", "-1");
    held(&mock, &desk, "0").await;
}
