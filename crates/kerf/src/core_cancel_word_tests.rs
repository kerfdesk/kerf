// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! An order leaves the desk's list on the word of the exchange, not because a cancel of it was answered. A cancel the
//! exchange turned away (HTTP 429) or whose answer was lost says nothing: the order stays on the page, the next cancel
//! goes out and takes it off. An order the exchange said is canceled or gone leaves the list although the order stream
//! says nothing of it, and the account is read.
//! A child module of `core`.

use super::core_bot_asks_tests::{place, status, ASSET};
use super::core_bot_leftovers_tests::{act, live_bot, live_order, pause, Stage};
use super::mock_chaos_tests::{d, desk_on, maker, resting_where, start_maker, stop};
use super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::{MockExchange, PERP_COIN};

/// Past every look the desk takes after the answer to a cancel, and past the read of the account that follows it.
const LOOKED_MS: u64 = 5_000;

fn listed(desk: &LiveDesk) -> Vec<u64> {
    let state = desk.state();
    let orders = state["orders"].as_array().into_iter().flatten();
    orders.filter_map(|o| o["oid"].as_u64()).collect()
}

fn held(mock: &MockExchange) -> Vec<u64> {
    mock.orders().iter().map(|o| o.oid).collect()
}

fn reads(mock: &MockExchange) -> u64 {
    let coverage = mock.coverage();
    let read = coverage.info.get("frontendOpenOrders");
    read.copied().unwrap_or(0)
}

async fn until_both(
    desk: &LiveDesk,
    mock: &MockExchange,
    what: &str,
    check: impl Fn(&[u64]) -> bool,
) {
    wait_for(what, || {
        let (shown, there) = (listed(desk), held(mock));
        let done = shown == there && check(&there);
        async move { done.then_some(()) }
    })
    .await
}

/// A person's 1-click bid for ETH at 1950, on the exchange and on the page.
async fn a_bid_of_a_person(mock: &MockExchange, desk: &LiveDesk) -> u64 {
    let unlock = ApiRequest::OneClickArm { on: true };
    desk.handle.request(unlock).await.unwrap();
    let bid = ApiRequest::OneClickOrder {
        coin: "ETH".into(),
        is_buy: true,
        px: 1_950.0,
        usd: 40.0,
        reduce_only: false,
    };
    desk.handle.request(bid).await.unwrap();
    until_both(desk, mock, "the bid of the person", |there| {
        there.len() == 1
    })
    .await;
    held(mock)[0]
}

fn cancel_of(oid: u64) -> ApiRequest {
    ApiRequest::CancelOrder {
        coin: "ETH".into(),
        oid,
    }
}

fn move_of(oid: u64, px: f64) -> ApiRequest {
    ApiRequest::MoveOrder {
        coin: "ETH".into(),
        kind: tasks::MoveKind::Limit,
        px,
        oid: Some(oid),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_order_a_person_cancels_stays_until_the_exchange_takes_it_off() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    for failure in [429, 502] {
        let bid = a_bid_of_a_person(&mock, &desk).await;
        mock.fail_exchange(failure, 1, false);
        desk.handle.request(cancel_of(bid)).await.unwrap();
        pause(LOOKED_MS).await;
        assert_eq!(held(&mock), [bid], "{failure}: the cancel did not arrive");
        assert_eq!(listed(&desk), [bid], "{failure}: it rests, and the page");
        desk.handle.request(cancel_of(bid)).await.unwrap();
        until_both(&desk, &mock, "the next cancel", |there| there.is_empty()).await;
    }
    stop(desk).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_order_a_person_moves_stays_until_the_exchange_takes_it_off() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    for failure in [429, 502] {
        let bid = a_bid_of_a_person(&mock, &desk).await;
        mock.fail_exchange(failure, 1, false);
        desk.handle.request(move_of(bid, 1_940.0)).await.unwrap();
        pause(LOOKED_MS).await;
        assert_eq!(held(&mock), [bid], "{failure}: the cancel did not arrive");
        assert_eq!(listed(&desk), [bid], "{failure}: it rests, and the page");
        let again = desk.handle.request(move_of(bid, 1_940.0)).await;
        assert!(again.is_ok(), "{failure}: {again:?}");
        until_both(&desk, &mock, "the order moved", |there| {
            there.len() == 1 && there[0] != bid
        })
        .await;
        let moved = mock.orders()[0].clone();
        assert_eq!(moved.px, d("1940"), "{failure}");
        desk.handle.request(cancel_of(moved.oid)).await.unwrap();
        until_both(&desk, &mock, "the cancel", |there| there.is_empty()).await;
    }
    stop(desk).await;
}

/// The desk sends a bot's cancel four times. All four fail; the bot is told so, and asks again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_order_a_bot_cancels_stays_until_the_exchange_takes_it_off() {
    for (failure, id) in [(429, 451), (502, 452)] {
        let stage = Stage::new().await;
        let me = live_bot(id);
        let desk = stage.desk(&me).await;
        let bid = act(&desk, &me, place(live_order(true, "1950", "Gtc", false, 1))).await;
        let bid = status(&bid)["resting"]["oid"].as_u64().expect("it rests");
        until_both(&desk, &stage.mock, "the bid", |there| there == [bid]).await;
        let cancel = json!({ "type": "cancel", "cancels": [{ "a": ASSET, "o": bid }] });
        stage.mock.fail_exchange(failure, 4, false);
        let told = act(&desk, &me, cancel.clone()).await;
        assert!(status(&told)["error"].is_string(), "{failure}: {told}");
        pause(LOOKED_MS).await;
        assert_eq!(held(&stage.mock), [bid], "{failure}: no cancel arrived");
        assert_eq!(listed(&desk), [bid], "{failure}: it rests, and the page");
        let told = act(&desk, &me, cancel).await;
        assert_eq!(status(&told), &json!("success"), "{failure}: {told}");
        until_both(&desk, &stage.mock, "the cancel", |there| there.is_empty()).await;
        stop(desk).await;
    }
}

/// A Smart Maker is stopped, and its cancels fail for a while: the page shows its order for as long as it rests, and
/// the engine takes it off.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_order_an_engine_cancels_stays_until_the_exchange_takes_it_off() {
    for failure in [429, 502] {
        let (mock, desk) = desk_on(&[PERP_COIN]).await;
        let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
        let order = resting_where(&mock, PERP_COIN, "the bid of the Smart Maker", |_| true).await;
        until_both(&desk, &mock, "the bid on the page", |there| {
            there == [order.oid]
        })
        .await;
        mock.fail_exchange(failure, 10_000, false);
        let cancel = ApiRequest::ChaseCancel { id: id as u32 };
        desk.handle.request(cancel).await.unwrap();
        pause(LOOKED_MS).await;
        assert_eq!(held(&mock), [order.oid], "{failure}: no cancel arrived");
        assert_eq!(
            listed(&desk),
            [order.oid],
            "{failure}: it rests, and the page"
        );
        mock.heal();
        until_both(&desk, &mock, "the engine's cancel", |there| {
            there.is_empty()
        })
        .await;
        stop(desk).await;
    }
}

/// The exchange carried the cancel out and the order stream says nothing: with the answer (200), and with the answer
/// lost (502). The order leaves the list, and the account was read.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_order_that_is_gone_leaves_the_list_without_the_stream() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    for answer in [200, 502] {
        let bid = a_bid_of_a_person(&mock, &desk).await;
        pause(2_500).await;
        mock.drop_order_updates(true);
        mock.fail_exchange(answer, 1, true);
        let before = reads(&mock);
        desk.handle.request(cancel_of(bid)).await.unwrap();
        until_both(&desk, &mock, "the order gone", |there| there.is_empty()).await;
        wait_for("a read of the account", || {
            let read = reads(&mock) > before;
            async move { read.then_some(()) }
        })
        .await;
        mock.drop_order_updates(false);
    }
    stop(desk).await;
}

/// One answer for several orders: each of them is judged by its own.
#[test]
fn each_order_of_a_batch_is_judged_by_its_own_answer() {
    let (mut core, _rx, _ui) = offline_core(4);
    core.exec_mode = ExecMode::Live;
    let refusal = |kind| ExecResult::Rejected {
        kind,
        message: String::new(),
    };
    let answers = [
        ExecResult::Canceled,
        refusal(RejectKind::MissingOrder),
        refusal(RejectKind::RateLimited),
        refusal(RejectKind::Transport),
        refusal(RejectKind::Blocked),
        refusal(RejectKind::Other),
    ];
    let oids: Vec<u64> = (1..=answers.len() as u64).collect();
    let coin = core.universe.markets[0].coin.clone();
    for oid in &oids {
        let order = json!({ "oid": oid, "coin": coin, "side": "B", "limitPx": "9", "sz": "2", "origSz": "2" });
        core.live_orders.insert(*oid, order_view_from_wire(&order));
    }
    let left = |core: &Core| {
        let mut left: Vec<u64> = core.live_orders.values().map(|o| o.oid).collect();
        left.sort_unstable();
        left
    };
    let t = now_ms();
    let asked = (Owner::Manual, 7);
    core.cancel_oids.insert(asked, oids.clone());
    core.cancel_answered(asked, &ExecResult::Batch(answers.to_vec()), t);
    assert_eq!(left(&core), oids, "the stream has a moment to say it");
    core.cancel_watch_tick(t + CANCEL_GONE_CHECK_MS);
    assert_eq!(left(&core), [1, 3, 4, 5, 6], "gone before the cancel");
    core.cancel_watch_tick(t + CANCEL_STREAM_WAIT_MS);
    assert_eq!(left(&core), [3, 4, 5, 6], "canceled");
    core.cancel_watch_tick(t + 60_000);
    assert_eq!(left(&core), [3, 4, 5, 6], "no word: they rest");
    for oid in [3, 4, 5, 6] {
        assert!(!core.listed_but_closed(oid, t + 60_000), "{oid}");
    }
    // the whole request refused
    for kind in [RejectKind::RateLimited, RejectKind::Transport] {
        core.cancel_oids.insert(asked, vec![3, 4]);
        core.cancel_answered(asked, &refusal(kind), t);
        core.cancel_watch_tick(t + 60_000);
        assert_eq!(left(&core), [3, 4, 5, 6]);
    }
}
