// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Volume-Tiered VIP against the mock exchange over real sockets: the desk reads the account's
//! `referral` and `userFees`, the tier shows on `GET /api/fee-tier`, the orders that go out carry
//! the rate of the tier or no `builder` field at all, `setReferrer` goes through the approved
//! agent only on the person's request, and a restart starts from the numbers kept on disk. Nothing
//! here reaches a real exchange: the mock answers, and records what was sent.

use super::mock_chaos_tests::{
    bots, chase, desk_on, desk_on_prepared, maker, ready, start_maker, stop,
};
use super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::{MockExchange, PERP_COIN};

async fn view(desk: &LiveDesk) -> Value {
    desk.handle
        .request(ApiRequest::FeeTier)
        .await
        .expect("the fee tier view")
}

/// The view once the desk has read the exchange (`updated_ms` set).
async fn read_view(desk: &LiveDesk) -> Value {
    wait_for("the first read of the fee tier", || async {
        let view = view(desk).await;
        (!view["updated_ms"].is_null()).then_some(view)
    })
    .await
}

/// A post-only order of an algorithm: a bot's Smart Maker of 0.5 on the market, cancelled once its
/// first order is at the exchange. Returns that `order` action as the mock received it: the one
/// kind of order the builder code rides on, at the account's tier.
async fn send_order(desk: &LiveDesk, mock: &MockExchange) -> Value {
    let before = mock
        .requests()
        .iter()
        .filter(|r| r.kind() == "order")
        .count();
    let id = start_maker(desk, bots(maker(PERP_COIN, true, 0.5))).await;
    let order = wait_for("the Smart Maker's order at the exchange", || {
        let orders: Vec<_> = mock
            .requests()
            .into_iter()
            .filter(|r| r.kind() == "order")
            .collect();
        async move { (orders.len() > before).then(|| orders[before].action.clone()) }
    })
    .await;
    assert_eq!(order["orders"][0]["t"]["limit"]["tif"], "Alo", "{order}");
    desk.handle
        .request(ApiRequest::ChaseCancel { id: id as u32 })
        .await
        .expect("the Smart Maker is cancelled");
    wait_for("the Smart Maker's order off the book", || async {
        (mock.open_orders() == 0).then_some(())
    })
    .await;
    // the desk hears of it a moment after the exchange: until then a non-trading action waits
    desk.state_where("the Smart Maker has ended", |s| {
        chase(s, id)["outcome"] == "canceled"
    })
    .await;
    order
}

/// A taker order of $20 on the market through the desk's copier path (an order action built like
/// any other: the certified path). Returns the `order` action the mock received: since 1.3 an
/// order that takes carries no `builder` field at any tier.
async fn send_taker(desk: &LiveDesk, mock: &MockExchange) -> Value {
    let before = mock
        .requests()
        .iter()
        .filter(|r| r.kind() == "order")
        .count();
    desk.handle
        .request(ApiRequest::CopyOrder(CopyOrderParams {
            coin: PERP_COIN.into(),
            is_buy: true,
            reduce_sz: 0.0,
            open_sz: 0.5,
            slippage_bps: 100.0,
            max_order_usd: None,
            max_position_usd: None,
            source: "fee tier test".into(),
        }))
        .await
        .unwrap();
    wait_for("the order at the exchange", || {
        let orders: Vec<_> = mock
            .requests()
            .into_iter()
            .filter(|r| r.kind() == "order")
            .collect();
        async move { (orders.len() > before).then(|| orders[before].action.clone()) }
    })
    .await
}

fn builder_of(action: &Value) -> Option<u64> {
    action
        .get("builder")
        .filter(|b| !b.is_null())
        .map(|b| b["f"].as_u64().unwrap())
}

/// 14 days of $3M: $42M, a Pro account.
fn pro_volume(mock: &MockExchange) {
    mock.set_daily_volume(14, "2000000.0", "1000000.0");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_account_pays_the_standard_fee() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let view = read_view(&desk).await;
    assert_eq!(view["tier"], "standard", "{view}");
    assert_eq!(view["source"], "exchange");
    assert_eq!(view["vol_14d_usd"], 0.0);
    assert_eq!(view["cum_vlm_usd"], 0.0);
    assert_eq!(view["is_kerf_referral"], false);
    assert_eq!(view["referred_by"], Value::Null);
    assert_eq!(view["can_set_referrer"], true);
    assert_eq!(
        (
            view["effective_f"].as_u64(),
            view["effective_f_growth"].as_u64()
        ),
        (Some(5), Some(2))
    );
    assert_eq!(
        (
            view["effective_bps"].as_f64(),
            view["effective_bps_growth"].as_f64()
        ),
        (Some(0.5), Some(0.2))
    );
    assert_eq!(
        (view["cap_reached"].clone(), view["stale"].clone()),
        (json!(false), json!(false))
    );
    // a bot's Smart Maker carries the published rate; an order that takes and a person's own
    // order, as the ticket estimates it, carry none
    let order = send_order(&desk, &mock).await;
    assert_eq!(builder_of(&order), Some(5), "{order}");
    let taker = send_taker(&desk, &mock).await;
    assert_eq!(
        builder_of(&taker),
        Some(0),
        "the code at a fee of 0: {taker}"
    );
    let impact = desk
        .handle
        .request(ApiRequest::Impact {
            coin: PERP_COIN.into(),
            is_buy: true,
            usd: 20.0,
        })
        .await
        .unwrap();
    assert_eq!(
        impact["builder_fee_bps"], 0.0,
        "the ticket prices a person's order"
    );
    stop(desk).await;
}

/// A Pro account under the referral code KERF: no `builder` field on the order, no fee in the
/// estimates, the view says 0.0 bps. The same account without the code pays 0.2 bps.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pro_account_under_the_kerf_code_sends_its_orders_without_a_builder_field() {
    let (mock, desk) = desk_on_prepared(&[PERP_COIN], |mock| {
        pro_volume(mock);
        mock.set_referral(Some("KERF"), "130000000.0");
    })
    .await;
    let view = read_view(&desk).await;
    assert_eq!(view["tier"], "pro", "{view}");
    assert_eq!(view["vol_14d_usd"], 42_000_000.0);
    assert_eq!(view["cum_vlm_usd"], 130_000_000.0);
    assert_eq!(view["is_kerf_referral"], true);
    assert_eq!(view["referred_by"], "KERF");
    assert_eq!(view["can_set_referrer"], false);
    assert_eq!(view["effective_f"], Value::Null);
    assert_eq!(view["effective_f_growth"], Value::Null);
    assert_eq!(
        (
            view["effective_bps"].as_f64(),
            view["effective_bps_growth"].as_f64()
        ),
        (Some(0.0), Some(0.0))
    );
    let order = send_order(&desk, &mock).await;
    assert!(
        order.get("builder").is_none(),
        "no builder field at all: {order}"
    );
    // the estimates and the paper-style accounting follow
    let impact = desk
        .handle
        .request(ApiRequest::Impact {
            coin: PERP_COIN.into(),
            is_buy: true,
            usd: 20.0,
        })
        .await
        .unwrap();
    assert_eq!(impact["builder_fee_bps"], 0.0);
    stop(desk).await;

    // the same volume without the code: 0.2 bps on every market
    let (mock, desk) = desk_on_prepared(&[PERP_COIN], pro_volume).await;
    let view = read_view(&desk).await;
    assert_eq!(view["tier"], "pro", "{view}");
    assert_eq!(
        (
            view["effective_f"].as_u64(),
            view["effective_f_growth"].as_u64()
        ),
        (Some(2), Some(2))
    );
    assert_eq!(view["can_set_referrer"], true);
    let order = send_order(&desk, &mock).await;
    assert_eq!(builder_of(&order), Some(2), "{order}");
    stop(desk).await;
}

/// The program's $1B cap: past it the code waives nothing, and a Desk account pays 0.1 bps.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_desk_account_past_the_referral_cap_pays_a_tenth_of_a_bp() {
    let (mock, desk) = desk_on_prepared(&[PERP_COIN], |mock| {
        // 14 days of $10M: $140M, a Desk account
        mock.set_daily_volume(14, "6000000.0", "4000000.0");
        mock.set_referral(Some("KERF"), "1000000000.0");
    })
    .await;
    let view = read_view(&desk).await;
    assert_eq!(view["tier"], "desk", "{view}");
    assert_eq!(view["cap_reached"], true);
    assert_eq!(view["is_kerf_referral"], true);
    assert_eq!(
        (view["effective_f"].as_u64(), view["effective_bps"].as_f64()),
        (Some(1), Some(0.1))
    );
    let order = send_order(&desk, &mock).await;
    assert_eq!(builder_of(&order), Some(1), "{order}");
    let taker = send_taker(&desk, &mock).await;
    assert_eq!(
        builder_of(&taker),
        Some(0),
        "the code at a fee of 0: {taker}"
    );
    stop(desk).await;
}

/// The code is bound through the approved agent when the person asks, once, and the next order
/// of the account goes without a builder field.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_code_is_bound_through_the_agent_on_request() {
    let (mock, desk) = desk_on_prepared(&[PERP_COIN], pro_volume).await;
    let view = read_view(&desk).await;
    assert_eq!(view["effective_f"], 2);
    assert_eq!(mock.referral_code(), None);
    assert_eq!(builder_of(&send_order(&desk, &mock).await), Some(2));

    // another code is not applied from here, and nothing is sent
    let sent = mock.requests().len();
    let refused = desk
        .handle
        .request(ApiRequest::ReferralApply {
            code: "SOMEONE".into(),
        })
        .await
        .unwrap_err();
    assert!(refused.contains("only the code KERF"), "{refused}");
    assert_eq!(mock.requests().len(), sent);

    // the exchange's own refusal is passed on in its words
    mock.refuse_referrer(Some("Cannot set referrer: the account has traded too much"));
    let refused = desk
        .handle
        .request(ApiRequest::ReferralApply {
            code: "kerf".into(),
        })
        .await
        .unwrap_err();
    assert!(
        refused.contains("Hyperliquid did not bind the code")
            && refused.contains("the account has traded too much"),
        "{refused}"
    );
    assert_eq!(mock.referral_code(), None);
    mock.refuse_referrer(None);

    let bound = desk
        .handle
        .request(ApiRequest::ReferralApply {
            code: "KERF".into(),
        })
        .await
        .expect("the code is bound");
    assert_eq!(mock.referral_code().as_deref(), Some("KERF"));
    let action = mock
        .requests()
        .into_iter()
        .rev()
        .find(|r| r.kind() == "setReferrer" && r.status == 200)
        .expect("a setReferrer reached the exchange");
    assert_eq!(
        action.action,
        json!({ "type": "setReferrer", "code": "KERF" })
    );
    // the answer is the tier read again
    assert_eq!(bound["is_kerf_referral"], true, "{bound}");
    assert_eq!(bound["effective_f"], Value::Null);
    assert_eq!(bound["tier"], "pro");
    assert_eq!(bound["can_set_referrer"], false);
    assert_eq!(builder_of(&send_order(&desk, &mock).await), None);
    let order = mock
        .requests()
        .into_iter()
        .rfind(|r| r.kind() == "order")
        .unwrap();
    assert!(order.action.get("builder").is_none());

    // bound already: nothing is sent a second time
    let sent = mock.coverage().actions.get("setReferrer").copied();
    let again = desk
        .handle
        .request(ApiRequest::ReferralApply {
            code: "KERF".into(),
        })
        .await
        .unwrap();
    assert_eq!(again["is_kerf_referral"], true);
    assert_eq!(mock.coverage().actions.get("setReferrer").copied(), sent);
    stop(desk).await;
}

/// An account bound to another code is told so, and no request is sent for it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_account_bound_to_another_code_is_not_asked_again() {
    let (mock, desk) = desk_on_prepared(&[PERP_COIN], |mock| {
        pro_volume(mock);
        mock.set_referral(Some("FRIEND"), "5000000.0");
    })
    .await;
    let view = read_view(&desk).await;
    assert_eq!(view["referred_by"], "FRIEND");
    assert_eq!(view["is_kerf_referral"], false);
    assert_eq!(
        view["effective_f"], 2,
        "another code does not waive KERF's fee"
    );
    let refused = desk
        .handle
        .request(ApiRequest::ReferralApply {
            code: "KERF".into(),
        })
        .await
        .unwrap_err();
    assert!(
        refused.contains("already bound to the referral code FRIEND"),
        "{refused}"
    );
    assert_eq!(mock.coverage().actions.get("setReferrer").copied(), None);
    stop(desk).await;
}

/// The numbers kept on disk for `user`, their read moved `by_ms` into the past: what a desk
/// finds that was stopped that long ago.
fn age_kept_numbers(dir: &std::path::Path, user: &Address, by_ms: u64) -> u64 {
    let key = super::fee_desk::cache_key(Network::Testnet, user);
    let (numbers, problem) = super::fee_desk::load_cache(dir, &key);
    assert_eq!(problem, None);
    let mut numbers = numbers.expect("the numbers of the first run");
    numbers.updated_ms -= by_ms;
    super::fee_desk::save_cache(dir, &key, &numbers);
    numbers.updated_ms
}

/// A restart begins from the numbers kept on disk, also when the exchange does not answer. (The
/// desk was stopped more than a refresh ago, so its first read is due at once.)
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restart_starts_from_the_kept_numbers() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let agent_key = agent.expose_private_key_hex();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    pro_volume(&mock);
    mock.set_referral(Some("KERF"), "70000000.0");
    let mut desk = LiveDesk::start(&mock, user, agent);
    let first = read_view(&desk).await;
    assert_eq!(first["tier"], "pro", "{first}");
    let dir = desk.dir.clone();
    wait_for("the numbers kept next to the config", || {
        let kept = dir.join(super::fee_desk::FILE).exists();
        async move { kept.then_some(()) }
    })
    .await;
    desk.handle.shutdown().await;
    let kept_ms = age_kept_numbers(&dir, &user, super::fee_desk::REFRESH_MS + 1_000);
    assert_eq!(
        first["updated_ms"].as_u64(),
        Some(kept_ms + super::fee_desk::REFRESH_MS + 1_000)
    );

    // the exchange does not answer the two reads now; the desk comes up on the same folder
    mock.fail_info("referral", None, 500, 100);
    mock.fail_info("userFees", None, 500, 100);
    let agent = Wallet::from_hex(&agent_key).unwrap();
    let mut again = LiveDesk::start_in(&mock, user, agent, dir.clone());
    // (the failed read is noticed: the view says so, and the tier is still Pro, as kept)
    let view = wait_for("the failed read noticed", || async {
        let view = view(&again).await;
        (view["stale"] == true).then_some(view)
    })
    .await;
    assert_eq!(view["tier"], "pro", "{view}");
    assert_eq!(view["is_kerf_referral"], true);
    assert_eq!(view["effective_f"], Value::Null);
    assert_eq!(
        view["updated_ms"].as_u64(),
        Some(kept_ms),
        "the numbers of the first run"
    );
    mock.heal_info();
    again.handle.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A desk restarted within a refresh of its last read (the LIVE lock was opened, or the program
/// was started again within ten minutes) has numbers as fresh as a running desk's: it shows them
/// at once and asks the exchange for neither `referral` nor `userFees` on top of its start.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restart_within_a_refresh_does_not_read_the_numbers_again() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let agent_key = agent.expose_private_key_hex();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    pro_volume(&mock);
    mock.set_referral(Some("KERF"), "70000000.0");
    let mut desk = LiveDesk::start(&mock, user, agent);
    // (up: its markets are discovered - a core stopped before that hands none over)
    ready(&mock, &desk, &[]).await;
    let first = read_view(&desk).await;
    let dir = desk.dir.clone();
    wait_for("the numbers kept next to the config", || {
        let kept = dir.join(super::fee_desk::FILE).exists();
        async move { kept.then_some(()) }
    })
    .await;
    desk.handle.shutdown().await;
    let asked = |kind: &str| mock.coverage().info.get(kind).copied().unwrap_or(0);
    let (referral, user_fees) = (asked("referral"), asked("userFees"));
    assert_eq!(referral, 1, "the first run read it once");

    let agent = Wallet::from_hex(&agent_key).unwrap();
    let mut again = LiveDesk::start_in(&mock, user, agent, dir.clone());
    let view = read_view(&again).await;
    assert_eq!(view["tier"], "pro", "{view}");
    assert_eq!(view["stale"], false, "{view}");
    assert_eq!(view["updated_ms"], first["updated_ms"]);
    // the desk is up (its account was read) and has still asked for neither
    again
        .state_where("the account of the second run", |s| {
            !s["account"]["balance"].is_null()
        })
        .await;
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert_eq!(
        (asked("referral"), asked("userFees")),
        (referral, user_fees),
        "not read again within a refresh"
    );
    again.handle.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}
