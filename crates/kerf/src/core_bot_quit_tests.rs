// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A clean quit with LIVE bots on the mock exchange.

use super::super::core_bot_asks_tests::{grant, place, status, Live, ASSET};
use super::*;
use crate::bots::BotMode;

fn order(buy: bool, px: &str, sz: &str, tif: &str, n: usize) -> Value {
    json!({ "a": ASSET, "b": buy, "p": px, "s": sz, "r": false, "c": format!("0x{n:032x}"), "t": { "limit": { "tif": tif } } })
}

/// A bot holds a position with its stop and has three orders that open. The quit takes the three off and leaves the stop
/// and the position.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_quit_takes_off_what_can_open_and_leaves_the_stops() {
    let mut live = Live::start().await;
    let one = grant(70, BotMode::Live);
    let filled = live
        .act(&one, place(order(true, "2100", "0.02", "Ioc", 1)))
        .await;
    assert!(status(&filled)["filled"].is_object(), "{filled}");
    let stop = json!({ "a": ASSET, "b": false, "p": "1700", "s": "0.02", "r": true,
        "t": { "trigger": { "isMarket": true, "triggerPx": "1800", "tpsl": "sl" } } });
    let placed = live.act(&one, place(stop)).await;
    assert!(status(&placed)["resting"].is_object(), "{placed}");
    for (px, n) in [("1900", 2), ("1890", 3), ("1880", 4)] {
        let bid = live
            .act(&one, place(order(true, px, "0.01", "Gtc", n)))
            .await;
        assert!(status(&bid)["resting"].is_object(), "{bid}");
    }
    let open = |live: &Live| (live.mock.open_orders(), live.mock.open_triggers());
    let before = open(&live);
    live.desk.handle.stop_everything().await;
    let after = open(&live);
    assert_eq!(
        before.0 - after.0,
        3,
        "the three that open: {before:?} -> {after:?}"
    );
    assert_eq!(after.1, 1, "the stop stays");
    // the door is closed: what still comes in is not sent
    let late = live
        .act(&one, place(order(true, "1880", "0.01", "Gtc", 5)))
        .await;
    assert!(late.to_string().contains("KERF is closing"), "{late}");
    live.desk.handle.shutdown().await;
    assert_eq!(
        live.mock.position("ETH"),
        Decimal::from_str("0.02").unwrap()
    );
}

/// The exchange takes no cancel while KERF quits: the deadline the bot was told of stays on the exchange and does it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_quit_that_could_not_cancel_leaves_the_deadline_on_the_exchange() {
    let mut live = Live::start().await;
    let me = grant(72, BotMode::Live);
    let bid = live
        .act(&me, place(order(true, "1900", "0.01", "Gtc", 11)))
        .await;
    assert!(status(&bid)["resting"].is_object(), "{bid}");
    let on = live.desk.handle.request(ApiRequest::DmsEnable { on: true });
    on.await.unwrap();
    let time = json!({ "type": "scheduleCancel", "time": now_ms() + 60_000 });
    assert_eq!(live.act(&me, time).await["status"], "ok");
    live.mock.fail_exchange(503, 10_000, false);
    let started = Instant::now();
    live.desk.handle.stop_everything().await;
    assert!(started.elapsed() < Duration::from_secs(14), "bounded");
    live.desk.handle.shutdown().await;
    live.mock.fail_exchange(503, 0, false);
    let (_, deadline, _) = live.mock.dead_mans_switch();
    assert_eq!(live.mock.open_orders(), 1);
    assert!(deadline.is_some(), "the exchange still holds the deadline");
}

/// With nothing of a bot there a quit waits for nobody, and the switch comes off as before.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_quit_with_no_bots_order_is_as_quick_as_before() {
    let mut live = Live::start().await;
    let started = Instant::now();
    live.desk.handle.stop_everything().await;
    assert!(started.elapsed() < Duration::from_millis(1_500));
    live.desk.handle.shutdown().await;
    assert!(live.mock.dead_mans_switch().1.is_none());
}
