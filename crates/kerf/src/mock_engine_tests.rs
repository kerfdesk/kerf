// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The order types of the execution terminal in LIVE mode against the mock exchange over real
//! sockets: Scaled Entry (the grid on the exchange's tick and lot grids, the $10 minimum, its
//! bounds dragged), Chase Close (a partial passive fill, then the rest by a reduce-only IOC when
//! the market runs), the bulk closes, a basket split by weight, and the DOM ladder's 1-click order
//! dragged to another price. Each test ends with what the exchange holds.

use super::mock_chaos_tests::{desk_on, stop};
use super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::{MockExchange, MockOrder, PERP_COIN};
use hl_engines::ladder::Profile;

fn d(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

/// The account's resting limit orders on `coin`.
fn resting(mock: &MockExchange, coin: &str) -> Vec<MockOrder> {
    mock.orders()
        .into_iter()
        .filter(|o| o.coin == coin && o.trigger_px.is_none())
        .collect()
}

async fn resting_count(mock: &MockExchange, coin: &str, what: &str, n: usize) -> Vec<MockOrder> {
    wait_for(what, || {
        let orders = resting(mock, coin);
        async move { (orders.len() == n).then_some(orders) }
    })
    .await
}

async fn position_is(mock: &MockExchange, coin: &str, what: &str, want: Decimal) {
    wait_for(what, || {
        let now = mock.position(coin);
        async move { (now == want).then_some(()) }
    })
    .await;
}

/// An IOC of the desk itself (the order a copier sends is one; nothing is copied here).
async fn ioc(desk: &LiveDesk, coin: &str, is_buy: bool, size: f64) {
    let order = CopyOrderParams {
        coin: coin.into(),
        is_buy,
        reduce_sz: 0.0,
        open_sz: size,
        slippage_bps: 100.0,
        max_order_usd: None,
        max_position_usd: None,
        source: "test order".into(),
    };
    desk.handle
        .request(ApiRequest::CopyOrder(order))
        .await
        .expect("the IOC goes out");
}

/// A HYPE perp price on its grid: five significant figures, so three decimals at 40.
fn on_tick(px: Decimal) -> bool {
    px.normalize().scale() <= 3
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn scaled_entry_rests_on_the_grids_and_moves_with_its_bounds() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let ladder = |total: f64, orders: u32| LadderParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        total_usd: total,
        orders,
        start_bps: 0.0,
        end_bps: 0.0,
        start_px: Some(39.9123),
        end_px: Some(39.7),
        profile: Profile::Linear,
        skew: 2.0,
        tp_bps: None,
        exchange_stop: None,
        max_total_usd: None,
        risk_usd: None,
        limit: false,
    };
    // four levels of a $30 grid are under the $10 minimum each: refused before anything goes out
    let refused = desk
        .handle
        .request(ApiRequest::LadderStart(ladder(30.0, 4)))
        .await
        .unwrap_err();
    assert!(refused.contains("$10"), "{refused}");
    assert!(resting(&mock, PERP_COIN).is_empty());

    let id = desk
        .handle
        .request(ApiRequest::LadderStart(ladder(80.0, 4)))
        .await
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    let orders = resting_count(&mock, PERP_COIN, "four bids", 4).await;
    for order in &orders {
        assert!(order.is_buy, "{order:?}");
        assert!(on_tick(order.px), "a price off the tick grid: {order:?}");
        assert!(
            order.sz.normalize().scale() <= 2,
            "a size off the lot grid: {order:?}"
        );
        assert!(order.px * order.sz >= d("10"), "under $10: {order:?}");
        assert!(
            order.px <= d("39.913") && order.px >= d("39.7"),
            "{order:?}"
        );
    }
    let total: Decimal = orders.iter().map(|o| o.px * o.sz).sum();
    assert!(
        (total - d("80")).abs() < d("2"),
        "the grid's total: {total}"
    );
    // linear profile: the sizes grow toward the far end
    let mut by_px = orders.clone();
    by_px.sort_by_key(|o| std::cmp::Reverse(o.px));
    assert!(
        by_px.first().unwrap().sz < by_px.last().unwrap().sz,
        "{by_px:?}"
    );

    // the bounds dragged on the chart: the old bids go first, then the grid between the new ones
    desk.handle
        .request(ApiRequest::LadderMove(LadderMoveParams {
            id,
            start_px: 39.6,
            end_px: 39.5,
        }))
        .await
        .unwrap();
    let moved = wait_for("the grid between the new bounds", || {
        let orders = resting(&mock, PERP_COIN);
        async move {
            (orders.len() == 4
                && orders
                    .iter()
                    .all(|o| o.px <= d("39.6") && o.px >= d("39.5")))
            .then_some(orders)
        }
    })
    .await;
    assert!(moved
        .iter()
        .all(|o| on_tick(o.px) && o.px * o.sz >= d("10")));
    // never both grids at once on the exchange
    assert!(mock
        .orders()
        .iter()
        .all(|o| o.coin != PERP_COIN || o.px <= d("39.6")));
    // the grid that works the rest is a ladder of its own
    let moved_id = wait_for("the moved grid on the desk", || {
        let state = desk.state();
        async move {
            state["ladders"].as_array()?.iter().find_map(|l| {
                (l["id"] != id && l["phase"] == "working" && l["resting"] == 4)
                    .then(|| l["id"].as_u64())
                    .flatten()
            })
        }
    })
    .await as u32;
    desk.handle
        .request(ApiRequest::LadderCancel { id: moved_id })
        .await
        .unwrap();
    resting_count(&mock, PERP_COIN, "the grid canceled", 0).await;
    assert_eq!(mock.position(PERP_COIN), Decimal::ZERO);
    stop(desk).await;
}

fn buy_grid(total: f64, orders: u32, start_px: f64, end_px: f64) -> LadderParams {
    LadderParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        total_usd: total,
        orders,
        start_bps: 0.0,
        end_bps: 0.0,
        start_px: Some(start_px),
        end_px: Some(end_px),
        profile: Profile::Linear,
        skew: 2.0,
        tp_bps: None,
        exchange_stop: None,
        max_total_usd: None,
        risk_usd: None,
        limit: false,
    }
}

fn ladder_row(state: &Value, id: u32) -> Option<Value> {
    state["ladders"]
        .as_array()?
        .iter()
        .find(|l| l["id"] == id)
        .cloned()
}

/// A moved grid lives under a new id. A cancel sent with the id the ladder had before the move
/// (the one the caller knows) must take the grid that rests now off the exchange.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_moved_grid_is_canceled_by_the_id_it_had_before_the_move() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let id = desk
        .handle
        .request(ApiRequest::LadderStart(buy_grid(80.0, 4, 39.9, 39.7)))
        .await
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    resting_count(&mock, PERP_COIN, "four bids", 4).await;
    let moving = desk
        .handle
        .request(ApiRequest::LadderMove(LadderMoveParams {
            id,
            start_px: 39.6,
            end_px: 39.5,
        }))
        .await
        .unwrap();
    assert_eq!(moving["id"], id);
    assert_eq!(moving["asked"], id);
    let new_id = wait_for("the old row names the new grid", || {
        let state = desk.state();
        async move { ladder_row(&state, id)?["moved_to"].as_u64() }
    })
    .await as u32;
    assert_ne!(new_id, id);
    let state = desk.state();
    let new_row = ladder_row(&state, new_id).expect("the new grid is listed");
    assert_eq!(new_row["moved_from"], id);
    assert_eq!(new_row["origin"], id);
    assert_eq!(new_row["moved_to"], Value::Null);
    resting_count(&mock, PERP_COIN, "the moved grid rests", 4).await;

    // a second move by the first id moves the grid that works now
    let again = desk
        .handle
        .request(ApiRequest::LadderMove(LadderMoveParams {
            id,
            start_px: 39.4,
            end_px: 39.3,
        }))
        .await
        .unwrap();
    assert_eq!(again["id"], new_id);
    assert_eq!(again["asked"], id);
    let third_id = wait_for("the second move's grid", || {
        let state = desk.state();
        async move { ladder_row(&state, new_id)?["moved_to"].as_u64() }
    })
    .await as u32;
    let third =
        wait_for("the third grid rests", || {
            let orders = resting(&mock, PERP_COIN);
            async move {
                (orders.len() == 4 && orders.iter().all(|o| o.px <= d("39.4"))).then_some(orders)
            }
        })
        .await;
    assert_eq!(third.len(), 4);
    assert_eq!(
        ladder_row(&desk.state(), third_id).unwrap()["origin"],
        id,
        "the chain keeps its first id"
    );

    // the cancel by the very first id: nothing of the ladder stays on the exchange
    let canceled = desk
        .handle
        .request(ApiRequest::LadderCancel { id })
        .await
        .unwrap();
    assert_eq!(canceled["id"], third_id);
    assert_eq!(canceled["asked"], id);
    assert_eq!(canceled["move_dropped"], false);
    resting_count(&mock, PERP_COIN, "the grid canceled by its first id", 0).await;
    assert!(mock.orders().iter().all(|o| o.coin != PERP_COIN));
    assert_eq!(mock.position(PERP_COIN), Decimal::ZERO);
    stop(desk).await;
}

/// A cancel that arrives while a move is still waiting for the old entries to leave the book
/// drops the move: the new grid never starts, and the exchange holds nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cancel_during_a_move_leaves_no_grid_behind() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let id = desk
        .handle
        .request(ApiRequest::LadderStart(buy_grid(80.0, 4, 39.9, 39.7)))
        .await
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    resting_count(&mock, PERP_COIN, "four bids", 4).await;
    desk.handle
        .request(ApiRequest::LadderMove(LadderMoveParams {
            id,
            start_px: 39.6,
            end_px: 39.5,
        }))
        .await
        .unwrap();
    let canceled = desk
        .handle
        .request(ApiRequest::LadderCancel { id })
        .await
        .unwrap();
    assert_eq!(canceled["id"], id);
    assert_eq!(canceled["move_dropped"], true);
    resting_count(&mock, PERP_COIN, "the old entries off the book", 0).await;
    // well past the wait of a move: no grid came back
    tokio::time::sleep(Duration::from_millis(3_500)).await;
    assert!(
        resting(&mock, PERP_COIN).is_empty(),
        "a grid started after the cancel: {:?}",
        resting(&mock, PERP_COIN)
    );
    let state = desk.state();
    let row = ladder_row(&state, id).expect("the ladder is listed");
    assert_eq!(row["moved_to"], Value::Null);
    assert_eq!(row["move_pending"], false);
    assert_eq!(state["ladders"].as_array().unwrap().len(), 1);

    // the same for CANCEL on the market
    let id = desk
        .handle
        .request(ApiRequest::LadderStart(buy_grid(80.0, 4, 39.9, 39.7)))
        .await
        .unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    resting_count(&mock, PERP_COIN, "four bids again", 4).await;
    desk.handle
        .request(ApiRequest::LadderMove(LadderMoveParams {
            id,
            start_px: 39.6,
            end_px: 39.5,
        }))
        .await
        .unwrap();
    desk.handle
        .request(ApiRequest::CancelMarket {
            coin: PERP_COIN.into(),
        })
        .await
        .unwrap();
    resting_count(&mock, PERP_COIN, "the market canceled", 0).await;
    tokio::time::sleep(Duration::from_millis(3_500)).await;
    assert!(resting(&mock, PERP_COIN).is_empty());
    assert_eq!(mock.position(PERP_COIN), Decimal::ZERO);
    stop(desk).await;
}

/// CHASE EXIT: half of a long is closed by a reduce-only sell that follows the best ask down
/// and is filled there as a maker. The market running against the position never turns it into
/// an order at market.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn chase_exit_follows_the_touch_and_never_goes_to_market() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    ioc(&desk, PERP_COIN, true, 2.0).await;
    position_is(&mock, PERP_COIN, "a long of 2", d("2")).await;
    wait_for("the desk's position", || {
        let state = desk.state();
        async move {
            state["positions"]
                .as_array()
                .is_some_and(|p| p.iter().any(|p| p["coin"] == PERP_COIN && p["szi"] == "2"))
                .then_some(())
        }
    })
    .await;
    mock.set_book(
        PERP_COIN,
        &[("40.000", "5"), ("39.990", "5")],
        &[("40.060", "1"), ("40.070", "5")],
    );
    super::mock_exchange_tests::book_ask_is(&desk, PERP_COIN, 40.06).await;
    let exit = |fraction: f64| {
        ApiRequest::ChaseExit(ChaseExitParams {
            coin: PERP_COIN.into(),
            fraction,
            max_chase_bps: None,
        })
    };
    let sells_before: Decimal = mock
        .fills()
        .iter()
        .filter(|f| f.coin == PERP_COIN && !f.is_buy)
        .map(|f| f.sz)
        .sum();
    let sent_before = mock.requests().len();
    let started = desk.handle.request(exit(0.5)).await.unwrap();
    assert_eq!(started["size"], "1");
    assert_eq!(started["side"], "sell");
    assert_eq!(started["reduce_only"], true);
    assert_eq!(started["passive"], true);
    let id = started["id"].as_u64().unwrap();
    // The other trader's order at 40.06 is exactly the size of ours, and the exchange's answer can
    // reach the desk before the book frame that shows both. The level the engine holds then - one
    // order of 1 - is his, from before ours arrived, and not our echo: the order stays at the ask
    // it joined. (Up to v1.1.4 it was taken for the echo: the order went a tick up, and came back
    // only with the next book frame after a second.) The book stands still here, well past that
    // second, and nothing but the one placement is sent.
    let order = wait_for("the reduce-only sell at the ask", || {
        let orders = resting(&mock, PERP_COIN);
        async move {
            match orders.as_slice() {
                [o] if !o.is_buy && o.reduce_only && o.sz == d("1") => Some(o.clone()),
                _ => None,
            }
        }
    })
    .await;
    assert_eq!(order.px, d("40.06"), "{order:?}");
    tokio::time::sleep(Duration::from_millis(1_800)).await;
    let still = resting(&mock, PERP_COIN);
    assert!(
        matches!(still.as_slice(), [o] if o.oid == order.oid && o.px == d("40.06")),
        "the order that was placed, where it was placed: {still:?}"
    );
    let touched: Vec<String> = mock.requests()[sent_before..]
        .iter()
        .map(|r| r.kind().to_string())
        .filter(|kind| kind != "scheduleCancel")
        .collect();
    assert_eq!(touched, ["order"], "placed once, never moved");
    assert_eq!(order.px, d("40.06"), "{order:?}");
    // the page is told which Smart Maker is the exit
    wait_for("the exit listed", || {
        let state = desk.state();
        async move {
            state["chase_exits"]
                .as_array()
                .is_some_and(|ids| ids.iter().any(|v| v.as_u64() == Some(id)))
                .then_some(())
        }
    })
    .await;
    // a second exit on the same market is refused while this one works
    let refused = desk.handle.request(exit(0.5)).await.unwrap_err();
    assert!(refused.contains("already working"), "{refused}");
    // the market drops 1 %, far past any escalation threshold: the order follows the ask down,
    // nothing is sold at market
    mock.shock(PERP_COIN, "-1");
    let followed = wait_for("the sell at the new best ask", || {
        let orders = resting(&mock, PERP_COIN);
        async move {
            match orders.as_slice() {
                [o] if !o.is_buy && o.reduce_only && o.px < d("40.0") => Some(o.clone()),
                _ => None,
            }
        }
    })
    .await;
    assert_eq!(mock.position(PERP_COIN), d("2"), "nothing went to market");
    // a buyer lifts every ask up to its price: the other traders' first, then ours
    mock.taker(PERP_COIN, true, &followed.px.to_string(), "500");
    position_is(&mock, PERP_COIN, "half closed", d("1")).await;
    resting_count(&mock, PERP_COIN, "nothing left resting", 0).await;
    let sold: Decimal = mock
        .fills()
        .iter()
        .filter(|f| f.coin == PERP_COIN && !f.is_buy)
        .map(|f| f.sz)
        .sum();
    assert_eq!(sold - sells_before, d("1"), "exactly the half was sold");
    // no position, no exit
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(false),
        })
        .await
        .unwrap();
    position_is(&mock, PERP_COIN, "flat", Decimal::ZERO).await;
    let refused = wait_for("the desk flat", || async {
        desk.handle
            .request(exit(1.0))
            .await
            .err()
            .filter(|e| e == "no position on this market")
    })
    .await;
    assert_eq!(refused, "no position on this market");
    stop(desk).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn chase_close_fills_in_part_then_escalates_to_a_reduce_only_ioc() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    ioc(&desk, PERP_COIN, true, 2.0).await;
    position_is(&mock, PERP_COIN, "a long of 2", d("2")).await;
    // wait until the desk sees the position it is to close
    wait_for("the desk's position", || {
        let state = desk.state();
        async move {
            state["positions"]
                .as_array()
                .is_some_and(|p| p.iter().any(|p| p["coin"] == PERP_COIN && p["szi"] == "2"))
                .then_some(())
        }
    })
    .await;
    // a book with one known order of another trader at the best ask, which the close joins
    mock.set_book(
        PERP_COIN,
        &[("40.000", "5"), ("39.990", "5")],
        &[("40.060", "1"), ("40.070", "5")],
    );
    super::mock_exchange_tests::book_ask_is(&desk, PERP_COIN, 40.06).await;
    let started = desk
        .handle
        .request(ApiRequest::ChaseClose(ChaseCloseParams {
            coin: PERP_COIN.into(),
            fraction: 1.0,
            escalate_bps: Some(20.0),
        }))
        .await
        .unwrap();
    assert_eq!(started["size"], "2");
    let order = wait_for("the reduce-only sell at the ask", || {
        let orders = resting(&mock, PERP_COIN);
        async move {
            match orders.as_slice() {
                [o] if !o.is_buy && o.reduce_only && o.sz == d("2") => Some(o.clone()),
                _ => None,
            }
        }
    })
    .await;
    // a buyer takes 1.8 there: the other trader's 1 first, then 0.8 of ours
    assert_eq!(order.px, d("40.06"), "{order:?}");
    mock.taker(PERP_COIN, true, "40.060", "1.8");
    position_is(
        &mock,
        PERP_COIN,
        "1.2 left after the passive fill",
        d("1.2"),
    )
    .await;
    // the market runs 1% against the long: far past 20 bps
    mock.shock(PERP_COIN, "-1");
    position_is(&mock, PERP_COIN, "flat after the IOC", Decimal::ZERO).await;
    resting_count(&mock, PERP_COIN, "nothing left resting", 0).await;
    // exactly the position was sold: 0.8 passively and 1.2 by the IOC, never a short
    let sold: Decimal = mock
        .fills()
        .iter()
        .filter(|f| f.coin == PERP_COIN && !f.is_buy)
        .map(|f| f.sz)
        .sum();
    assert_eq!(sold, d("2"));
    let passive = mock
        .fills()
        .iter()
        .filter(|f| f.coin == PERP_COIN && !f.is_buy && !f.crossed)
        .map(|f| f.sz)
        .sum::<Decimal>();
    assert_eq!(passive, d("0.8"));
    stop(desk).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bulk_closes_the_losers_then_the_winners() {
    let (mock, desk) = desk_on(&[PERP_COIN, "ETH"]).await;
    ioc(&desk, PERP_COIN, true, 0.5).await;
    ioc(&desk, "ETH", true, 0.01).await;
    position_is(&mock, PERP_COIN, "a HYPE long", d("0.5")).await;
    position_is(&mock, "ETH", "an ETH long", d("0.01")).await;
    // HYPE falls, ETH rises
    mock.shock(PERP_COIN, "-2");
    mock.shock("ETH", "2");
    let signs = |state: &Value| -> Option<(f64, f64)> {
        let positions = state["positions"].as_array()?;
        let upnl = |coin: &str| {
            positions
                .iter()
                .find(|p| p["coin"] == coin)
                .and_then(|p| p["upnl"].as_f64())
        };
        Some((upnl(PERP_COIN)?, upnl("ETH")?))
    };
    wait_for("a loser and a winner", || {
        let state = desk.state();
        async move { signs(&state).filter(|(h, e)| *h < 0.0 && *e > 0.0) }
    })
    .await;
    let losers = desk
        .handle
        .request(ApiRequest::PositionsBulk(BulkParams {
            action: BulkAction::CloseLosers,
            fraction: None,
            maker: false,
        }))
        .await
        .unwrap();
    assert_eq!(
        losers["closed"].as_array().map(Vec::len),
        Some(1),
        "{losers}"
    );
    position_is(&mock, PERP_COIN, "the loser closed", Decimal::ZERO).await;
    assert_eq!(mock.position("ETH"), d("0.01"), "the winner stays");
    let winners = desk
        .handle
        .request(ApiRequest::PositionsBulk(BulkParams {
            action: BulkAction::CloseWinners,
            fraction: None,
            maker: false,
        }))
        .await
        .unwrap();
    assert_eq!(
        winners["closed"].as_array().map(Vec::len),
        Some(1),
        "{winners}"
    );
    position_is(&mock, "ETH", "the winner closed", Decimal::ZERO).await;
    stop(desk).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_basket_splits_its_total_by_weight() {
    let (mock, desk) = desk_on(&[PERP_COIN, "ETH"]).await;
    let basket = BasketParams {
        legs: vec![
            BasketLeg {
                coin: PERP_COIN.into(),
                is_buy: true,
                weight: 2.0,
            },
            BasketLeg {
                coin: "ETH".into(),
                is_buy: false,
                weight: 1.0,
            },
        ],
        total_usd: 60.0,
        maker: false,
        slippage_bps: Some(50.0),
    };
    let answer = desk
        .handle
        .request(ApiRequest::Basket(basket.clone()))
        .await
        .unwrap();
    assert_eq!(answer["legs"].as_array().map(Vec::len), Some(2), "{answer}");
    // $40 of HYPE long at ~40.03 and $20 of ETH short at ~2000, on their lot grids
    position_is(&mock, PERP_COIN, "the HYPE leg", d("0.99")).await;
    position_is(&mock, "ETH", "the ETH leg", d("-0.01")).await;
    // a leg under $10 refuses the whole basket before anything goes out
    let fills = mock.fills().len();
    let small = BasketParams {
        total_usd: 25.0,
        ..basket
    };
    let refused = desk
        .handle
        .request(ApiRequest::Basket(small))
        .await
        .unwrap_err();
    assert!(refused.contains("$10"), "{refused}");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(mock.fills().len(), fills, "nothing was sent");
    stop(desk).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dom_one_click_order_is_dragged_to_another_price() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let order = || ApiRequest::OneClickOrder {
        coin: PERP_COIN.into(),
        is_buy: true,
        px: 39.8,
        usd: 15.0,
        reduce_only: false,
    };
    let locked = desk.handle.request(order()).await.unwrap_err();
    assert!(locked.to_lowercase().contains("1-click"), "{locked}");
    desk.handle
        .request(ApiRequest::OneClickArm { on: true })
        .await
        .unwrap();
    desk.handle.request(order()).await.unwrap();
    let placed = wait_for("the 1-click bid", || {
        let orders = resting(&mock, PERP_COIN);
        async move {
            match orders.as_slice() {
                [o] if o.is_buy && o.px == d("39.8") => Some(o.clone()),
                _ => None,
            }
        }
    })
    .await;
    assert!(placed.px * placed.sz >= d("10"));
    // a person drags what the desk shows: it rests at the exchange a moment before the desk has read the answer
    wait_for("the order in the desk's own list", || {
        let state = desk.state();
        async move {
            let orders = state["orders"].as_array()?;
            orders.iter().find(|o| o["oid"] == placed.oid).map(|_| ())
        }
    })
    .await;
    // dragged on the ladder to 39.7: the old order goes, then the same size rests there
    desk.handle
        .request(ApiRequest::MoveOrder {
            coin: PERP_COIN.into(),
            kind: tasks::MoveKind::Limit,
            px: 39.7,
            oid: Some(placed.oid),
        })
        .await
        .unwrap();
    let moved = wait_for("the bid at 39.7", || {
        let orders = resting(&mock, PERP_COIN);
        async move {
            match orders.as_slice() {
                [o] if o.px == d("39.7") => Some(o.clone()),
                _ => None,
            }
        }
    })
    .await;
    assert_eq!((moved.sz, moved.is_buy), (placed.sz, true));
    assert_ne!(moved.oid, placed.oid);
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    resting_count(&mock, PERP_COIN, "canceled", 0).await;
    stop(desk).await;
}

/// The ticket's Limit on the exchange: post-only is an `Alo`; a plain one is a `Gtc` that takes
/// what the book has up to its price and leaves the rest of itself there. Neither has KERF's fee.
/// An answer that was lost is asked about by the order's id, and no second order is sent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_limit_order_goes_out_once_with_its_own_price() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let order = |px: f64, usd: f64, post_only: bool| {
        ApiRequest::LimitOrder(LimitOrderParams {
            coin: PERP_COIN.into(),
            is_buy: true,
            px,
            usd: Some(usd),
            size: None,
            reduce_only: false,
            post_only,
            far_ok: false,
        })
    };
    let sent = |mock: &MockExchange| {
        mock.requests()
            .into_iter()
            .filter(|r| r.kind() == "order")
            .collect::<Vec<_>>()
    };
    let before = sent(&mock).len();
    // the lock of the 1-click clicks is on, and does not concern it
    desk.handle.request(order(39.8, 15.0, true)).await.unwrap();
    wait_for("the bid at 39.8", || {
        let orders = resting(&mock, PERP_COIN);
        async move { matches!(orders.as_slice(), [o] if o.is_buy && o.px == d("39.8")).then_some(()) }
    })
    .await;
    let first = sent(&mock);
    assert_eq!(first.len(), before + 1);
    let action = &first[before].action;
    assert_eq!(action["orders"][0]["t"]["limit"]["tif"], "Alo", "{action}");
    assert_eq!(
        action["builder"]["f"].as_u64().unwrap_or(0),
        0,
        "no KERF fee: {action}"
    );
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    resting_count(&mock, PERP_COIN, "canceled", 0).await;
    // through the touch: the first level is taken whole, the rest waits at the price
    mock.set_book(
        PERP_COIN,
        &[("39.9", "50")],
        &[("40.1", "1"), ("40.9", "50")],
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    mock.fail_exchange(502, 1, true); // the exchange has it, its answer is lost
    let done = desk
        .handle
        .request(order(40.1, 120.3, false))
        .await
        .unwrap();
    assert_eq!(done["crosses"], true, "{done}");
    wait_for("one HYPE bought and the rest at 40.1", || {
        let (orders, held) = (resting(&mock, PERP_COIN), mock.position(PERP_COIN));
        async move {
            matches!(orders.as_slice(), [o] if o.px == d("40.1") && held == d("1")).then_some(())
        }
    })
    .await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let all = sent(&mock);
    assert_eq!(all.len(), before + 2, "no second order for a lost answer");
    let action = &all[before + 1].action;
    assert_eq!(action["orders"][0]["t"]["limit"]["tif"], "Gtc", "{action}");
    assert_eq!(
        action["builder"]["f"].as_u64().unwrap_or(0),
        0,
        "no KERF fee: {action}"
    );
    // the desk lists what rests of it, so a person can take it back
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    resting_count(&mock, PERP_COIN, "canceled", 0).await;
    stop(desk).await;
}

/// CANCEL ALL pressed while a 1-click order is on its way: the exchange has put it on the book,
/// its answer has not come back yet, so the desk does not list it. It is canceled the moment the
/// answer says it rests.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_all_catches_an_order_on_its_way() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    desk.handle
        .request(ApiRequest::OneClickArm { on: true })
        .await
        .unwrap();
    // the answer is slow and the order stream says nothing: only the answer can tell the desk
    mock.delay_answers(600);
    mock.drop_order_updates(true);
    desk.handle
        .request(ApiRequest::OneClickOrder {
            coin: PERP_COIN.into(),
            is_buy: true,
            px: 39.8,
            usd: 15.0,
            reduce_only: false,
        })
        .await
        .unwrap();
    resting_count(&mock, PERP_COIN, "the bid on the book, its answer held", 1).await;
    let answer = desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    assert_eq!(
        answer["orders"], 0,
        "the desk does not list it yet: {answer}"
    );
    mock.delay_answers(0);
    resting_count(&mock, PERP_COIN, "canceled on arrival", 0).await;
    wait_for("the log line", || {
        let state = desk.state();
        async move {
            state["exec_log"]
                .as_array()?
                .iter()
                .any(|e| {
                    e["detail"]
                        .as_str()
                        .is_some_and(|d| d.contains("canceled on arrival"))
                })
                .then_some(())
        }
    })
    .await;
    stop(desk).await;
}
