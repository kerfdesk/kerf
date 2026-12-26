// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The read of a carry's leverage over an exchange that does not answer it (1.2.3): the preview
//! kept asking every 3 s - up to 400 of the 1,200 weight a minute an address has. Now each ask
//! that gets no answer doubles the wait (see `core_spot.rs`, `leverage_retry_wait_ms`).

use super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::{MockExchange, PERP_COIN, SPOT_COIN};

/// A page that asks for the preview of a carry every 100 ms for thirteen seconds after the desk
/// first asked the exchange for the perp's leverage, which answers HTTP 503 to every read. The
/// asks come at 0, 3 and 9 s (the 3 s rule asked at 0, 3, 6, 9 and 12), and the preview says all
/// along that the leverage is unread.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_preview_asks_less_and_less_for_a_leverage_the_exchange_does_not_give() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    mock.set_perp_account("12", PERP_COIN, 2);
    mock.fail_info("activeAssetData", None, 503, 10_000);
    let mut desk = LiveDesk::start(&mock, user, agent);
    let asked = || {
        mock.info_requests()
            .iter()
            .filter(|r| r.kind() == "activeAssetData" && r.request["coin"] == PERP_COIN)
            .count()
    };
    let preview = || async {
        desk.handle
            .request(ApiRequest::CarryPreview {
                spot: SPOT_COIN.into(),
                perp: PERP_COIN.into(),
                usd: 100.0,
            })
            .await
            .ok()
    };
    let first = wait_for("the desk's first ask for the perp's leverage", || async {
        let _ = preview().await;
        (asked() >= 1).then(Instant::now)
    })
    .await;
    while first.elapsed() < Duration::from_millis(13_000) {
        let _ = preview().await;
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let count = asked();
    assert!(
        (2..=3).contains(&count),
        "{count} asks in the first 13 s: the waits are 3 s and 6 s, not 3 s each (that was 5)"
    );
    let unread = preview().await.expect("a preview");
    assert_eq!(unread["leverage_source"], "unread", "{unread}");
    assert!(
        unread["reason"]
            .as_str()
            .is_some_and(|r| r.contains("could not be read from Hyperliquid (")),
        "{unread}"
    );
    desk.handle.shutdown().await;
    let _ = std::fs::remove_dir_all(&desk.dir);
}
