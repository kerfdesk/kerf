// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! (v1.2.3) `expiresAfter` on the mock exchange: an ordinary placement carries an expiry in the
//! exchange's time, everything else carries none; an action that arrives late is refused with a
//! reason of its own and not sent again, two in a row turn the expiry off for the session, and a
//! clock that cannot be trusted sends none. The mock refuses an action that arrives after its
//! `expiresAfter` (its words are an assumption: Hyperliquid's are not documented) and counts what
//! such a refusal costs of the address-based rate limit (five times the usual).

use super::mock_chaos_tests::{desk_on, desk_on_prepared, maker, ready, stop};
use super::mock_exchange_tests::{texts_shown, wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::{MockExchange, MockRequest, PERP_COIN};

/// The `/exchange` requests of the mock that are orders or modifies.
fn placements(mock: &MockExchange) -> Vec<MockRequest> {
    mock.requests()
        .into_iter()
        .filter(|r| matches!(r.kind(), "order" | "batchModify"))
        .collect()
}

/// Whether an action closes or protects: a reduce-only order, a trigger, a cancel.
fn takes_risk_off(request: &MockRequest) -> bool {
    let wires = request.action["orders"]
        .as_array()
        .cloned()
        .or_else(|| {
            request.action["modifies"]
                .as_array()
                .map(|m| m.iter().map(|x| x["order"].clone()).collect())
        })
        .unwrap_or_default();
    let placement = matches!(request.kind(), "order" | "batchModify");
    !placement
        || wires
            .iter()
            .any(|o| o["r"] == true || o["t"].get("trigger").is_some())
}

/// Waits until the desk has measured the exchange's clock (a frame of a book it follows).
async fn clock_measured(desk: &LiveDesk) -> i64 {
    let state = desk
        .state_where("the exchange's clock measured", |s| {
            s["expires_after"]["offset_ms"].is_i64()
        })
        .await;
    state["expires_after"]["offset_ms"].as_i64().unwrap()
}

async fn arm(desk: &LiveDesk) {
    desk.handle
        .request(ApiRequest::OneClickArm { on: true })
        .await
        .unwrap();
}

/// A resting bid of the person's, well under the market.
async fn ticket(desk: &LiveDesk, px: f64) {
    desk.handle
        .request(ApiRequest::OneClickOrder {
            coin: PERP_COIN.into(),
            is_buy: true,
            px,
            usd: 15.0,
            reduce_only: false,
        })
        .await
        .unwrap();
}

async fn market_order(desk: &LiveDesk, is_buy: bool, size: f64, reduce_only: bool) {
    desk.handle
        .request(ApiRequest::MarketOrder(MarketOrderParams {
            coin: PERP_COIN.into(),
            is_buy,
            usd: None,
            size: Some(size),
            slippage_bps: None,
            reduce_only,
        }))
        .await
        .unwrap();
}

async fn requests_reach(mock: &MockExchange, what: &str, count: usize) -> Vec<MockRequest> {
    wait_for(what, || {
        let all = mock.requests();
        async move { (all.len() >= count).then_some(all) }
    })
    .await
}

fn dec(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

/// Every kind of order the desk sends on a live account, one after another: which of them carry
/// an `expiresAfter`, read off what the exchange received. An ordinary placement carries one,
/// 30 s after the exchange's own time; a cancel, a reduce-only close, a stop, a close sent
/// without the flag and CANCEL ALL carry none.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ordinary_placements_carry_an_expiry_and_nothing_else_does() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let offset = clock_measured(&desk).await;
    assert!(
        offset.abs() < 1_000,
        "the mock's clock is this machine's: {offset}"
    );
    let carries = |request: &MockRequest| -> bool {
        let expires = request.expires_after.expect("an expiry");
        // the exchange's time when it arrived, and 30 s after it (the desk's own clock and the
        // measure of the exchange's differ by a few ms)
        (expires as i64 - request.time as i64 - 30_000).abs() < 1_500
    };
    arm(&desk).await;

    // a limit ticket of the person's
    ticket(&desk, 39.8).await;
    let seen = requests_reach(&mock, "the ticket", 1).await;
    assert_eq!(seen[0].kind(), "order");
    assert!(carries(&seen[0]), "{:?}", seen[0].expires_after);

    // a market ticket opens a long
    market_order(&desk, true, 1.0, false).await;
    wait_for("the long", || {
        let held = mock.position(PERP_COIN);
        async move { (held == dec("1")).then_some(()) }
    })
    .await;
    let opened = placements(&mock).pop().unwrap();
    assert!(carries(&opened), "{:?}", opened.expires_after);

    // a Smart Maker's quote
    desk.handle
        .request(ApiRequest::ChaseStart(maker(PERP_COIN, true, 0.5)))
        .await
        .expect("the Smart Maker starts");
    let quote = wait_for("the Smart Maker's quote", || {
        let quotes: Vec<MockRequest> = placements(&mock).into_iter().skip(2).collect();
        async move { quotes.into_iter().next() }
    })
    .await;
    assert!(carries(&quote), "{:?}", quote.expires_after);

    // CANCEL ALL: cancels carry none
    let before = mock.requests().len();
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    let after = requests_reach(&mock, "the cancels", before + 1).await;
    for cancel in after[before..]
        .iter()
        .filter(|r| r.kind().starts_with("cancel"))
    {
        assert_eq!(cancel.expires_after, None, "{:?}", cancel.action);
    }

    // an exchange stop and a take-profit on the position
    let before = mock.requests().len();
    desk.handle
        .request(ApiRequest::PositionStop {
            coin: PERP_COIN.into(),
            cfg: BracketConfig {
                stop_pct: Some(5.0),
                stop_px: None,
                tp_pct: Some(10.0),
                tp_px: None,
                tp_ladder: Vec::new(),
            },
        })
        .await
        .unwrap();
    let after = requests_reach(&mock, "the stop", before + 1).await;
    for stop in after[before..].iter().filter(|r| r.kind() == "order") {
        assert!(takes_risk_off(stop), "a stop: {:?}", stop.action);
        assert_eq!(stop.expires_after, None, "{:?}", stop.action);
    }

    // a sell without the reduce-only flag that meets a long: it takes risk off, so it carries none
    let before = mock.requests().len();
    market_order(&desk, false, 0.5, false).await;
    let after = requests_reach(&mock, "the sell", before + 1).await;
    let sell = after[before..]
        .iter()
        .find(|r| r.kind() == "order")
        .expect("the sell reached the exchange");
    assert_eq!(sell.action["orders"][0]["r"], false);
    assert_eq!(sell.expires_after, None, "{:?}", sell.action);

    // a reduce-only close
    let before = mock.requests().len();
    market_order(&desk, false, 0.3, true).await;
    let after = requests_reach(&mock, "the reduce-only close", before + 1).await;
    let close = after[before..]
        .iter()
        .find(|r| r.kind() == "order")
        .unwrap();
    assert_eq!(close.action["orders"][0]["r"], true);
    assert_eq!(close.expires_after, None);

    // FLATTEN ALL: its closes are emergency closes
    let before = mock.requests().len();
    desk.handle
        .request(ApiRequest::FlattenAll { sell_spot: None })
        .await
        .unwrap();
    wait_for("the account flat", || {
        let held = mock.position(PERP_COIN);
        async move { (held == Decimal::ZERO).then_some(()) }
    })
    .await;
    for request in &mock.requests()[before..] {
        assert_eq!(request.expires_after, None, "{:?}", request.action);
    }

    // what the exchange received, whole: only ordinary placements carry an expiry
    for request in mock.requests() {
        if takes_risk_off(&request) {
            assert_eq!(request.expires_after, None, "{:?}", request.action);
        }
    }
    let view = desk.state()["expires_after"].clone();
    assert_eq!(
        (view["seconds"].as_u64(), view["on"].as_bool()),
        (Some(30), Some(true))
    );
    assert!(view["sent"].as_u64().unwrap() >= 3, "{view}");
    stop(desk).await;
}

/// A desk whose allowance is `seconds`.
async fn desk_allowing(
    seconds: u64,
    prepare: impl FnOnce(&MockExchange),
) -> (MockExchange, LiveDesk) {
    let user = hl_core::signing::Wallet::random().address();
    let agent = hl_core::signing::Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    prepare(&mock);
    let dir = std::env::temp_dir().join(format!(
        "kerf-mock-exchange-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let desk = LiveDesk::start_tweaked(&mock, user, agent, dir, move |core| {
        core.cfg.expires_after_s = seconds
    });
    ready(&mock, &desk, &[PERP_COIN]).await;
    (mock, desk)
}

/// An order that arrives after its expiry is refused with a reason of its own, once, and the
/// desk does not send it again. The refusal costs five times the usual address-based rate limit, as
/// Hyperliquid's documentation says. Another order that is in time is placed, and starts the count
/// of refusals again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_late_order_is_refused_with_its_own_reason_and_not_sent_again() {
    let (mock, desk) = desk_allowing(1, |_| {}).await;
    clock_measured(&desk).await;
    arm(&desk).await;
    mock.delay_arrival(1_600);
    ticket(&desk, 39.8).await;
    let state = desk
        .state_where("the refusal for expiry in the log", |s| {
            texts_shown(s).iter().any(|t| t.starts_with("KERF expiry"))
        })
        .await;
    let said = texts_shown(&state)
        .into_iter()
        .find(|t| t.starts_with("KERF expiry"))
        .unwrap();
    assert!(
        said.contains("1 s after it was signed") && said.contains("not sent again"),
        "{said}"
    );
    assert_eq!(
        mock.expired_refusals(),
        (1, 5),
        "one refusal, five times the usual cost"
    );
    // never sent again: one request reached the exchange, and a quiet stretch changes nothing
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert_eq!(placements(&mock).len(), 1, "{:?}", placements(&mock));
    assert_eq!(mock.orders().len(), 0, "nothing rests");
    // in time: placed, and the count starts again
    mock.delay_arrival(0);
    ticket(&desk, 39.7).await;
    wait_for("the bid", || {
        let resting = mock.orders().len();
        async move { (resting == 1).then_some(()) }
    })
    .await;
    assert_eq!(desk.state()["expires_after"]["stopped"], false);
    stop(desk).await;
}

/// Two refusals for expiry in a row: the desk sends no more expiry for the session and says so
/// once; the next order is placed without one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_late_orders_in_a_row_turn_the_expiry_off_for_the_session() {
    let (mock, desk) = desk_allowing(1, |_| {}).await;
    clock_measured(&desk).await;
    arm(&desk).await;
    mock.delay_arrival(1_600);
    ticket(&desk, 39.8).await;
    wait_for("the first refusal", || {
        let refused = mock.expired_refusals().0;
        async move { (refused == 1).then_some(()) }
    })
    .await;
    ticket(&desk, 39.7).await;
    desk.state_where("the expiry turned off", |s| {
        s["expires_after"]["stopped"] == true
    })
    .await;
    assert_eq!(mock.expired_refusals(), (2, 10));
    let state = desk.state();
    let off: Vec<String> = texts_shown(&state)
        .into_iter()
        .filter(|t| t.contains("for the rest of this session"))
        .collect();
    assert!(!off.is_empty(), "said in the log");
    // said once in the log and once as an alert (texts_shown lists both)
    assert!(off.len() <= 2, "{off:?}");
    // the next order carries no expiry, even arriving late, and rests
    let before = placements(&mock).len();
    ticket(&desk, 39.6).await;
    wait_for("the bid", || {
        let resting = mock.orders().len();
        async move { (resting == 1).then_some(()) }
    })
    .await;
    let third = &placements(&mock)[before];
    assert_eq!(third.expires_after, None, "{:?}", third.action);
    assert_eq!(mock.expired_refusals().0, 2);
    stop(desk).await;
}

/// The exchange's clock 3 s ahead of this machine's: the expiry is in the exchange's time, so
/// the order is in time. 20 s ahead: too far to trust - no expiry is sent at all, and the order
/// is placed all the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_clock_that_differs_is_corrected_or_the_expiry_is_left_out() {
    let (mock, desk) = desk_on_prepared(&[PERP_COIN], |mock| mock.skew_clock(3_000)).await;
    let offset = clock_measured(&desk).await;
    assert!((offset - 3_000).abs() < 600, "measured {offset}");
    arm(&desk).await;
    ticket(&desk, 39.8).await;
    let placed = wait_for("the bid", || {
        let first = placements(&mock).into_iter().next();
        async move { first }
    })
    .await;
    let expires = placed.expires_after.expect("an expiry");
    assert!(
        (expires as i64 - placed.time as i64 - 30_000).abs() < 1_500,
        "30 s after the exchange's time: {expires} vs {}",
        placed.time
    );
    assert_eq!(
        mock.expired_refusals().0,
        0,
        "in time by the exchange's clock"
    );
    wait_for("the bid resting", || {
        let resting = mock.orders().len();
        async move { (resting == 1).then_some(()) }
    })
    .await;
    stop(desk).await;

    let (mock, desk) = desk_on_prepared(&[PERP_COIN], |mock| mock.skew_clock(20_000)).await;
    let offset = clock_measured(&desk).await;
    assert!((offset - 20_000).abs() < 1_000, "measured {offset}");
    arm(&desk).await;
    ticket(&desk, 39.8).await;
    let placed = wait_for("the bid", || {
        let first = placements(&mock).into_iter().next();
        async move { first }
    })
    .await;
    assert_eq!(placed.expires_after, None, "too far apart: no expiry");
    wait_for("the bid resting", || {
        let resting = mock.orders().len();
        async move { (resting == 1).then_some(()) }
    })
    .await;
    stop(desk).await;
}
