// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! One read of the account is no word on an order: a read of the open orders that lacks one, a state that lacks a fill.
//! A child module of `core`.

use super::core_bot_asks_tests::{grant, place, status, Live, ASSET};
use super::*;
use crate::bot_wall::Limits;
use crate::bots::{BotGrant, BotMode};
use hl_core::client::ip_weight;

async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

fn eth(buy: bool, px: &str, sz: &str, tif: &str, n: usize) -> Value {
    json!({ "a": ASSET, "b": buy, "p": px, "s": sz, "r": false, "c": format!("0x{:032x}", 0x0E15_0000usize + n), "t": { "limit": { "tif": tif } } })
}

/// A bot whose largest position is $30: 0.01 ETH fits, 0.02 does not.
fn small_bot(id: u32) -> BotGrant {
    BotGrant {
        coins: vec!["ETH".into()],
        limits: Limits {
            max_position_usd: 30.0,
            max_orders_min: 0,
            ..Limits::default()
        },
        ..grant(id, BotMode::Live)
    }
}

/// The exchange answered that a bot's order filled, and the streams say nothing of the fill: the order keeps its place
/// in the bot's largest position until the fill is here, however long that takes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bots_filled_order_keeps_its_place_while_its_fill_is_not_seen() {
    let live = Live::start().await;
    let me = small_bot(161);
    live.mock.stall_streams(true);
    let first = live
        .act(&me, place(eth(true, "2100", "0.01", "Ioc", 1)))
        .await;
    assert!(status(&first).get("filled").is_some(), "{first}");
    let mut answers = Vec::new();
    for n in 2..=5 {
        pause(2_000).await;
        answers.push(
            live.act(&me, place(eth(true, "2100", "0.01", "Ioc", n)))
                .await,
        );
    }
    live.mock.stall_streams(false);
    pause(1_000).await;
    let held = live.mock.position("ETH");
    assert!(
        held <= Decimal::new(1, 2),
        "the largest position is $30 and the bot holds {held} ETH: {answers:?}"
    );
}

/// A read that lacks orders comes while 90% of the minute's weight is spent: the exchange is asked about them at once,
/// a few at a time, while the periodic reads wait for room.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_questions_about_missing_orders_do_not_wait_for_room_in_the_minutes_weight() {
    let live = Live::start().await;
    let me = BotGrant {
        coins: vec!["ETH".into()],
        ..grant(163, BotMode::Live)
    };
    const RESTING: usize = 12;
    for n in 0..RESTING {
        let px = format!("{}", 1_890 - 5 * n);
        let rests = live
            .act(&me, place(eth(true, &px, "0.01", "Gtc", 20 + n)))
            .await;
        assert!(status(&rests)["resting"].is_object(), "{rests}");
    }
    pause(2_500).await;
    let host = live.mock.api_url.trim_end_matches('/').to_string();
    ip_weight::pace_host(&host);
    ip_weight::note_kind(&host, "test", ip_weight::cap() * 9 / 10, now_ms());
    let counted = |kind: &str| live.mock.coverage().info.get(kind).copied().unwrap_or(0);
    let (asked, states) = (counted("orderStatus"), counted("clearinghouseState"));
    let lacks = || ResyncSnapshot {
        dexs: None,
        reason: "periodic check",
        requested_ms: now_ms(),
        expected: Vec::new(),
        orders: Some(Vec::new()),
        fills: Some(Vec::new()),
    };
    let _ = live.desk.handle.tx.send(CoreMsg::Resync(lacks()));
    pause(5_000).await;
    let questions = counted("orderStatus") - asked;
    assert!(
        (RESTING..=2 * RESTING).contains(&(questions as usize)),
        "{questions} questions about {RESTING} orders"
    );
    assert!(
        counted("clearinghouseState") <= states + 1,
        "a periodic read did not wait"
    );
    let listed = live.desk.state()["orders"].as_array().map_or(0, Vec::len);
    assert_eq!((listed, live.mock.open_orders()), (RESTING, RESTING));
}

/// A read of the open orders that lacks a bot's resting order, 5 s after it came to rest (the node that answered is
/// behind): the order stays on the page and in the bot's largest position.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bots_resting_order_that_a_read_lacks_keeps_its_place() {
    let live = Live::start().await;
    let me = small_bot(162);
    let rests = live
        .act(&me, place(eth(true, "1890", "0.01", "Gtc", 11)))
        .await;
    let oid = status(&rests)["resting"]["oid"].as_u64().expect("it rests");
    pause(5_000).await;
    let _ = live.desk.handle.tx.send(CoreMsg::Resync(ResyncSnapshot {
        dexs: None,
        reason: "periodic check",
        requested_ms: now_ms(),
        expected: Vec::new(),
        orders: Some(Vec::new()),
        fills: Some(Vec::new()),
    }));
    let mut answers = Vec::new();
    for n in 12..=15 {
        pause(2_000).await;
        answers.push(
            live.act(&me, place(eth(true, "1890", "0.01", "Gtc", n)))
                .await,
        );
    }
    assert_eq!(live.mock.open_orders(), 1, "{answers:?}");
    let listed = live.desk.state()["orders"].to_string();
    assert!(listed.contains(&oid.to_string()), "{listed}");
}
