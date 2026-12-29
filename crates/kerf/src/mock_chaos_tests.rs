// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk in LIVE mode against the mock exchange ([`crate::mock_exchange`]) while things go
//! wrong: fills racing a `batchModify`, refusals after a partial fill, HTTP 429 / 502 / 503, a spent
//! request budget, duplicated and lost stream messages, an account snapshot that lags, a funding
//! flip, HIP-3 markets with a thin book, a 20% move within a second. Each test ends with what the
//! exchange holds: its orders, its positions and its fills are the truth the desk is checked against.

use super::mock_exchange_tests::{
    carry_params, fees_booked, number, pair, size, subscribed, texts_shown, wait_for, LiveDesk,
    WAIT,
};
use super::*;
use crate::journal::TaskKind;
use crate::mock_exchange::{
    MockExchange, MockFill, MockOrder, MockRequest, BASE_TOKEN, HIP3_GROWTH_COIN,
    HIP3_STANDARD_COIN, PERP_COIN, SPOT_COIN,
};

pub(super) fn d(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

/// The mock and a LIVE desk on it, up: markets discovered, the account read, the books of `coins`
/// followed and fresh.
pub(super) async fn desk_on(coins: &[&str]) -> (MockExchange, LiveDesk) {
    desk_on_prepared(coins, |_| {}).await
}

/// [`desk_on`] with the mock set up by `prepare` before the desk starts reading it (what the
/// desk reads once, at its start, has to be there then).
pub(super) async fn desk_on_prepared(
    coins: &[&str],
    prepare: impl FnOnce(&MockExchange),
) -> (MockExchange, LiveDesk) {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    prepare(&mock);
    let desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, coins).await;
    (mock, desk)
}

/// Waits until a desk started on `mock` is up: markets discovered, the account read, the books
/// of `coins` followed and fresh.
pub(super) async fn ready(mock: &MockExchange, desk: &LiveDesk, coins: &[&str]) {
    let (handle, exchange) = (&desk.handle, mock);
    wait_for("the account and the markets", || async move {
        let request = ApiRequest::CarryPreview {
            spot: SPOT_COIN.into(),
            perp: PERP_COIN.into(),
            usd: 100.0,
        };
        let funded = handle
            .request(request)
            .await
            .ok()
            .is_some_and(|p| p["funds_ok"] == true);
        (funded && exchange.coverage().info.contains_key("userRole")).then_some(())
    })
    .await;
    // (v1.2.2) the start-up check is made on what was read: an intent sent before it is refused
    desk.state_where("the start-up check", |s| s["startup"]["clean"].is_boolean())
        .await;
    follow(desk, coins).await;
}

/// Follows the books of `coins` (they stay followed for a minute, longer while a task works them).
async fn follow(desk: &LiveDesk, coins: &[&str]) {
    let handle = &desk.handle;
    let wanted: Vec<String> = coins.iter().map(|c| c.to_string()).collect();
    for coin in coins {
        wait_for("a fresh book", || {
            let wanted = wanted.clone();
            async move {
                handle
                    .request(ApiRequest::Warm { coins: wanted })
                    .await
                    .ok()?;
                handle
                    .request(ApiRequest::Impact {
                        coin: coin.to_string(),
                        is_buy: true,
                        usd: 20.0,
                    })
                    .await
                    .ok()
            }
        })
        .await;
    }
}

/// A Smart Maker in the fast mode (`batchModify` where the engine allows it), shield off so only
/// the test moves it.
pub(super) fn maker(coin: &str, is_buy: bool, size: f64) -> ChaseParams {
    ChaseParams {
        coin: coin.to_string(),
        is_buy,
        usd: None,
        size: Some(size),
        offset_ticks: 0,
        max_chase_bps: 300.0,
        slice_usd: None,
        reduce_only: false,
        min_requote_ms: Some(50),
        shield_enabled: Some(false),
        exchange_stop: None,
        stealth: false,
        split: false,
        zero_overfill: false,
        toxicity: None,
        urgency: None,
        join_best: false,
        from_bot: false,
        limit_px: None,
    }
}

pub(super) async fn start_maker(desk: &LiveDesk, params: ChaseParams) -> u64 {
    desk.handle
        .request(ApiRequest::ChaseStart(params))
        .await
        .expect("the Smart Maker starts")["id"]
        .as_u64()
        .unwrap()
}

pub(super) fn chase(state: &Value, id: u64) -> Value {
    state["chases"]
        .as_array()
        .and_then(|tasks| tasks.iter().find(|c| c["id"] == id))
        .cloned()
        .unwrap_or(Value::Null)
}

/// The account's resting limit orders on `coin`, as the exchange holds them.
fn resting(mock: &MockExchange, coin: &str) -> Vec<MockOrder> {
    mock.orders()
        .into_iter()
        .filter(|o| o.coin == coin && o.trigger_px.is_none())
        .collect()
}

/// Waits until the account has exactly one resting limit order on `coin` that `check` accepts.
pub(super) async fn resting_where(
    mock: &MockExchange,
    coin: &str,
    what: &str,
    check: impl Fn(&MockOrder) -> bool,
) -> MockOrder {
    wait_for(what, || {
        let orders = resting(mock, coin);
        let found = match orders.as_slice() {
            [order] if check(order) => Some(order.clone()),
            _ => None,
        };
        async move { found }
    })
    .await
}

pub(super) async fn until(what: &str, check: impl Fn() -> bool) {
    wait_for(what, || {
        let done = check();
        async move { done.then_some(()) }
    })
    .await
}

fn kinds(requests: &[MockRequest]) -> Vec<&str> {
    requests.iter().map(MockRequest::kind).collect()
}

fn fills_of<'a>(fills: &'a [MockFill], coin: &str) -> Vec<&'a MockFill> {
    fills.iter().filter(|f| f.coin == coin).collect()
}

pub(super) fn critical_alerts(state: &Value) -> Vec<String> {
    state["alerts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|a| a["level"] == "critical")
        .filter_map(|a| a["message"].as_str().map(String::from))
        .collect()
}

pub(super) async fn stop(desk: LiveDesk) {
    let mut desk = desk;
    desk.handle.shutdown().await;
    let _ = std::fs::remove_dir_all(&desk.dir);
}

/// What another trader bids at 40.020 in the two tests below (the order of the Smart Maker is 1).
/// Never the size of that order: a book that shows a level of exactly the order's size at its price
/// reads as the order alone in front, and a desk that holds such a level (the picture from before
/// the other bid, or from before the order moved there) steps back from it by cancel + replace.
/// The mock's frames and the answers to the desk's requests take 3 to 18 ms each, in no fixed
/// order, so whether the picture is still held when the answer comes is a matter of milliseconds:
/// under load the desk pulled its own order before the taker the test sends had reached it.
const OTHER_BID: &str = "0.8";

/// Waits until the desk itself shows the Smart Maker `id` resting at `px` with `sz` left: the
/// answer to its request has come and nothing is in flight. What the mock holds says only that
/// the request arrived there, and a test that moves the market on that evidence races the answer.
async fn desk_rests(desk: &LiveDesk, id: u64, px: &str, sz: &str) {
    let (px, sz) = (d(px), d(sz));
    desk.state_where(&format!("the desk to hold its order at {px}"), |s| {
        let task = chase(s, id);
        let shown = |key: &str| task[key].as_str().and_then(|t| Decimal::from_str(t).ok());
        task["phase"] == "resting"
            && shown("resting_px") == Some(px)
            && shown("resting_sz") == Some(sz)
    })
    .await;
}

/// The order as a bot's task: the Smart Maker that carries KERF's builder code.
pub(super) fn bots(params: ChaseParams) -> ChaseParams {
    ChaseParams {
        from_bot: true,
        limit_px: None,
        ..params
    }
}

/// A buy resting at the best bid of the HYPE perp (40.010, behind the 0.6 of another trader),
/// then another trader bids 40.020 (`OTHER_BID`): the Smart Maker follows with one `batchModify`.
/// Returns once the desk too has the order at 40.020, so what the test does next reaches an order
/// the desk knows to rest there, and the 40.020 level it sees (the other bid and the order) is the
/// one the exchange holds.
async fn maker_followed_to(mock: &MockExchange, desk: &LiveDesk, size: f64) -> u64 {
    let id = start_maker(desk, bots(maker(PERP_COIN, true, size))).await;
    let size = size.to_string();
    resting_where(mock, PERP_COIN, "the order at the best bid", |o| {
        o.px == d("40.01")
    })
    .await;
    // the book moves only once the desk knows its order rests: a bid that reaches it while the
    // order is still being placed is a different test
    desk_rests(desk, id, "40.01", &size).await;
    mock.quote(PERP_COIN, true, "40.02", OTHER_BID);
    resting_where(mock, PERP_COIN, "the order moved up", |o| {
        o.px == d("40.02")
    })
    .await;
    desk_rests(desk, id, "40.02", &size).await;
    id
}

/// Fast mode, the exchange keeping the builder fee across `batchModify` (as Hyperliquid does):
/// every re-price that chases the market is one `batchModify`, every fill of a modified order pays
/// the builder fee, and the task stays in that mode. Left alone in front after a partial fill, the
/// order steps back to the next level by cancel + replace: at the touch it could fill before a
/// `batchModify` lands.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn builder_fee_survives_batch_modify() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    mock.modify_keeps_builder(true);
    let id = maker_followed_to(&mock, &desk, 1.0).await;
    // the other trader's 0.8 go first, 0.5 of the order after them
    mock.taker(PERP_COIN, false, "40.02", "1.3");
    desk.state_where("half filled", |s| chase(s, id)["filled_sz"] == "0.5")
        .await;
    resting_where(&mock, PERP_COIN, "the rest back at the next level", |o| {
        o.px == d("40.01") && o.sz == d("0.5")
    })
    .await;
    desk_rests(&desk, id, "40.01", "0.5").await;
    mock.quote(PERP_COIN, true, "40.025", "1");
    resting_where(&mock, PERP_COIN, "the rest moved up", |o| {
        o.px == d("40.025") && o.sz == d("0.5")
    })
    .await;
    desk_rests(&desk, id, "40.025", "0.5").await;
    mock.taker(PERP_COIN, false, "40.025", "1.5");
    let done = desk
        .state_where("the task done", |s| chase(s, id)["outcome"] == "done")
        .await;
    let task = chase(&done, id);
    assert_eq!(
        (
            task["filled_sz"].as_str(),
            task["builder_lost_on_modify"].as_bool(),
            task["reprice_mode"].as_str()
        ),
        (Some("1"), Some(false), Some("modify")),
        "{task}"
    );
    assert_eq!(done["session"]["modify_strips_builder"], false);
    let requests = mock.requests();
    assert_eq!(
        kinds(&requests),
        ["order", "batchModify", "cancel", "order", "batchModify"],
        "{requests:#?}"
    );
    let fills = mock.fills();
    assert_eq!(fills.len(), 2, "{fills:#?}");
    for fill in &fills {
        let builder = (fill.px * fill.sz * d("0.00005")).round_dp(6);
        assert!(
            !fill.crossed && fill.builder_fee == Some(builder),
            "{fill:?}"
        );
    }
    let paid: Decimal = fills.iter().filter_map(|f| f.builder_fee).sum();
    assert!(
        (number(&done["session"]["builder_fees_usd"]) - to_f64(paid)).abs() < 1e-9,
        "{}",
        done["session"]
    );
    assert_eq!((mock.position(PERP_COIN), mock.open_orders()), (d("1"), 0));
    stop(desk).await;
}

/// An exchange that drops the builder fee on `batchModify`: the first fill of a modified order
/// shows it, the task switches to cancel + replace (orders that carry the builder code again), the
/// desk says so once, and the next task starts in that mode.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn lost_builder_fee_switches_to_cancel_and_replace() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let id = maker_followed_to(&mock, &desk, 1.0).await;
    // the other trader's 0.8 go first, 0.5 of the order after them
    mock.taker(PERP_COIN, false, "40.02", "1.3");
    let switched = desk
        .state_where("the switch", |s| {
            chase(s, id)["builder_lost_on_modify"] == true
                && s["session"]["modify_strips_builder"] == true
        })
        .await;
    assert_eq!(chase(&switched, id)["reprice_mode"], "cancel_replace");
    let said: Vec<&Value> = switched["alerts"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|a| {
            a["message"]
                .as_str()
                .is_some_and(|m| m.contains("carried no builder fee"))
        })
        .collect();
    assert_eq!(said.len(), 1, "{:?}", switched["alerts"]);
    assert!(mock.fills()[0].builder_fee.is_none());
    resting_where(&mock, PERP_COIN, "the rest back at the next level", |o| {
        o.px == d("40.01") && o.sz == d("0.5")
    })
    .await;
    desk_rests(&desk, id, "40.01", "0.5").await;
    let before = mock.requests().len();
    mock.quote(PERP_COIN, true, "40.025", "1");
    let moved = resting_where(&mock, PERP_COIN, "the rest re-posted", |o| {
        o.px == d("40.025") && o.sz == d("0.5")
    })
    .await;
    assert_eq!(
        moved.builder_tenths, 5,
        "the new order carries the builder code"
    );
    mock.taker(PERP_COIN, false, "40.025", "1.5");
    desk.state_where("the task done", |s| chase(s, id)["outcome"] == "done")
        .await;
    let requests = mock.requests();
    assert_eq!(
        kinds(&requests[before..]),
        ["cancel", "order"],
        "re-priced by cancel + replace"
    );
    let fills = mock.fills();
    assert_eq!(
        fills[1].builder_fee,
        Some((fills[1].px * fills[1].sz * d("0.00005")).round_dp(6)),
        "{fills:#?}"
    );
    let next = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    let state = desk
        .state_where("the next task", |s| !chase(s, next).is_null())
        .await;
    assert_eq!(chase(&state, next)["reprice_mode"], "cancel_replace");
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    until("nothing resting", || mock.open_orders() == 0).await;
    stop(desk).await;
}

/// The race `batchModify` cannot avoid: a taker fills 0.4 of the order while the re-price is on
/// its way, and the exchange gives the replacement the full size asked. Seeing the fill, the desk
/// pulls the oversized replacement and posts what is really left: the task ends at its size.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fill_racing_a_modify_is_cut_back() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    resting_where(&mock, PERP_COIN, "the order at the best bid", |o| {
        o.px == d("40.01")
    })
    .await;
    mock.race_next_modify(PERP_COIN, "0.4", false);
    mock.quote(PERP_COIN, true, "40.02", "1");
    resting_where(
        &mock,
        PERP_COIN,
        "the replacement cut to what is left",
        |o| o.sz == d("0.6"),
    )
    .await;
    assert_eq!(mock.position(PERP_COIN), d("0.4"));
    let (bid, _) = mock.bbo(PERP_COIN);
    mock.taker(PERP_COIN, false, "39.9", "50");
    let done = desk
        .state_where("the task done", |s| chase(s, id)["outcome"] == "done")
        .await;
    assert_eq!(chase(&done, id)["filled_sz"], "1", "{}", chase(&done, id));
    assert_eq!(
        (mock.position(PERP_COIN), mock.open_orders()),
        (d("1"), 0),
        "bid was {bid:?}"
    );
    assert!(kinds(&mock.requests()).contains(&"batchModify"));
    stop(desk).await;
}

/// The worst case of that race: the replacement fills in full before the desk can pull it. The
/// task over-fills by what the old order filled unseen - less than that order's size, the bound
/// the fast mode documents - shows the real total, and sends nothing more.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fast_mode_overfill_stays_within_the_old_order() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    let old = resting_where(&mock, PERP_COIN, "the order at the best bid", |o| {
        o.px == d("40.01")
    })
    .await;
    mock.race_next_modify(PERP_COIN, "0.4", true);
    mock.quote(PERP_COIN, true, "40.02", "1");
    let done = desk
        .state_where("the task done", |s| chase(s, id)["outcome"] == "done")
        .await;
    let task = chase(&done, id);
    assert_eq!(task["filled_sz"], "1.4", "{task}");
    let over = mock.position(PERP_COIN) - d("1");
    assert!(over == d("0.4") && over < old.sz, "over-filled by {over}");
    let sent = mock.requests().len();
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert_eq!(
        (mock.requests().len(), mock.open_orders()),
        (sent, 0),
        "nothing more is sent"
    );
    assert_eq!(number(&desk.state()["session"]["fills"]), 2.0);
    stop(desk).await;
}

/// A `batchModify` the exchange refuses as post-only leaves the old order on the book: the desk
/// cancels it and posts a new one. Exactly one order rests afterwards.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn refused_modify_falls_back_to_cancel_and_replace() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    let first = resting_where(&mock, PERP_COIN, "the order at the best bid", |o| {
        o.px == d("40.01")
    })
    .await;
    mock.refuse(
        PERP_COIN,
        Some("Alo"),
        "Post only order would have immediately matched, bbo was 40.02@40.03. asset=2",
        1,
    );
    mock.quote(PERP_COIN, true, "40.02", "1");
    let second = resting_where(&mock, PERP_COIN, "a new order", |o| o.oid != first.oid).await;
    assert!(second.px <= d("40.02") && second.sz == d("1"), "{second:?}");
    let requests = mock.requests();
    assert_eq!(
        kinds(&requests)[..4],
        ["order", "batchModify", "cancel", "order"],
        "{requests:#?}"
    );
    assert!(chase(&desk.state(), id)["outcome"].is_null());
    desk.handle
        .request(ApiRequest::ChaseCancel { id: id as u32 })
        .await
        .unwrap();
    desk.state_where("the task canceled", |s| {
        chase(s, id)["outcome"] == "canceled"
    })
    .await;
    assert_eq!(
        (mock.open_orders(), mock.position(PERP_COIN)),
        (0, Decimal::ZERO)
    );
    stop(desk).await;
}

/// One order of a ladder's batch refused by the exchange: the other levels rest, the log says
/// which answer came for the batch, and CANCEL ALL takes every level off.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn refused_batch_order_leaves_rest_working() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    mock.refuse(
        PERP_COIN,
        Some("Alo"),
        "Insufficient margin to place order. asset=2",
        1,
    );
    let params = LadderParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        total_usd: 200.0,
        orders: 4,
        start_bps: 10.0,
        end_bps: 40.0,
        start_px: None,
        end_px: None,
        profile: Profile::Flat,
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
    until("three levels resting", || {
        resting(&mock, PERP_COIN).len() == 3
    })
    .await;
    let state = desk
        .state_where("the batch answered", |s| {
            s["exec_log"].as_array().is_some_and(|rows| {
                rows.iter().any(|r| {
                    r["kind"] == "batch"
                        && r["result"].as_str().is_some_and(|t| t.starts_with("3/4"))
                })
            })
        })
        .await;
    let row = state["exec_log"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["kind"] == "batch")
        .cloned()
        .unwrap();
    assert!(
        row["result"]
            .as_str()
            .unwrap()
            .contains("1 rejected: Insufficient margin"),
        "{row}"
    );
    assert_eq!(
        kinds(&mock.requests()),
        ["order"],
        "one request for the whole grid"
    );
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    until("nothing resting", || mock.open_orders() == 0).await;
    assert!(mock.fills().is_empty());
    stop(desk).await;
}

/// The account's position on `coin` as the desk shows it (zero when it lists none).
pub(super) fn shown_position(state: &Value, coin: &str) -> Decimal {
    state["positions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|p| p["coin"] == coin)
        .map(|p| size(&p["szi"]))
        .unwrap_or_default()
}

/// A long of `sz` on a perp, bought passively at the best bid `bid` (another trader sells into
/// it), known to the desk.
pub(super) async fn long_position(
    mock: &MockExchange,
    desk: &LiveDesk,
    params: ChaseParams,
    bid: &str,
) -> u64 {
    let (coin, sz) = (
        params.coin.clone(),
        Decimal::from_str(&params.size.unwrap().to_string()).unwrap(),
    );
    let id = start_maker(desk, params).await;
    let order = resting_where(mock, &coin, "the buy at the best bid", |o| o.px == d(bid)).await;
    assert_eq!(order.sz, sz);
    mock.taker(&coin, false, bid, "1000");
    desk.state_where("the long", |s| {
        chase(s, id)["outcome"] == "done" && shown_position(s, &coin) == sz
    })
    .await;
    id
}

pub(super) fn stop_at(pct: f64) -> Option<BracketConfig> {
    Some(BracketConfig {
        stop_pct: Some(pct),
        stop_px: None,
        tp_pct: None,
        tp_px: None,
        tp_ladder: Vec::new(),
    })
}

/// The limit of every IOC the desk sent in `requests` stays within `cap_bps` of the touch it
/// found on the exchange (one tick of rounding allowed).
fn assert_iocs_capped(requests: &[MockRequest], cap_bps: i64) {
    let cap = Decimal::new(cap_bps, 4);
    for request in requests.iter().filter(|r| r.kind() == "order") {
        for order in request.action["orders"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|o| o["t"]["limit"]["tif"] == "Ioc")
        {
            let limit = size(&order["p"]);
            let slack = limit * Decimal::new(1, 4);
            match (order["b"].as_bool(), request.touch) {
                (Some(true), (_, Some(ask))) => assert!(
                    limit <= ask * (Decimal::ONE + cap) + slack,
                    "buy {limit} against an ask of {ask}"
                ),
                (Some(false), (Some(bid), _)) => assert!(
                    limit >= bid * (Decimal::ONE - cap) - slack,
                    "sell {limit} against a bid of {bid}"
                ),
                other => panic!("an IOC into an empty side: {other:?} {order}"),
            }
        }
    }
}

/// Over the account's fills in order: the perp short never exceeds the tokens held by more than
/// one lot (the fee a spot buy pays in the token is the crumb between them).
fn assert_never_naked_short(fills: &[MockFill]) {
    let (mut held, mut short) = (Decimal::ZERO, Decimal::ZERO);
    for fill in fills {
        if fill.coin == SPOT_COIN {
            held += if fill.is_buy {
                fill.sz - fill.fee
            } else {
                -fill.sz
            };
        } else if fill.coin == PERP_COIN {
            short += if fill.is_buy { -fill.sz } else { fill.sz };
        }
        assert!(
            short <= held + d("0.01"),
            "short {short} against {held} held after {fill:?}"
        );
    }
}

/// A carry open on the mock: 2.5 HYPE bought on spot, 2.5 short on the perp, every fill known to
/// the desk.
pub(super) async fn open_carry(mock: &MockExchange, desk: &LiveDesk) -> u64 {
    let id = desk
        .handle
        .request(ApiRequest::PairStart(carry_params()))
        .await
        .expect("the carry starts")["id"]
        .as_u64()
        .unwrap();
    desk.state_where("the carry open and hedged", |s| {
        let p = pair(s, id);
        p["state"] == "open"
            && p["leg_b"]["position"] == "-2.5"
            && number(&s["session"]["fills"]) as usize == mock.fills().len()
    })
    .await;
    id
}

/// The sockets go silent while a carry is unwound (`moment`: the unwind has just been asked for, a first piece of the
/// spot is sold, everything is sold and bought back). What happened in the silence is read after the desk has dropped
/// the silent connection: the unwind ends, sells no token twice, and its fees are those of the exchange.
/// (`live_carry_round_trip_reconciles_with_the_exchange` was red once in a run on a loaded machine: the close had
/// waited 30 s for the stream of fills. These are the ways a stream can stop there, made on purpose.)
async fn unwound_through_a_silence(moment: usize) {
    let (mock, desk) = desk_on(&[SPOT_COIN, PERP_COIN]).await;
    let id = open_carry(&mock, &desk).await;
    let bought = mock.spot_total(BASE_TOKEN);
    let sold = || {
        let fills = mock.fills();
        let sales = fills.iter().filter(|f| f.coin == SPOT_COIN && !f.is_buy);
        sales.map(|f| f.sz).sum::<Decimal>()
    };
    desk.handle
        .request(ApiRequest::PairClose {
            id: id as u32,
            mode: Some(CloseMode::Maker),
        })
        .await
        .unwrap();
    if moment > 0 {
        wait_for("the moment of the silence", || async {
            let there = match moment {
                1 => !sold().is_zero(),
                _ => mock.position(PERP_COIN).is_zero(),
            };
            there.then_some(())
        })
        .await;
    }
    let silent_at = std::time::Instant::now();
    assert!(mock.silence_sockets() >= 1);
    let closed = desk
        .state_within("the carry closed after the silence", WAIT * 2, |s| {
            let p = pair(s, id);
            p["state"] == "closed" && fees_booked(&p, &mock.fills())
        })
        .await;
    println!(
        "moment {moment}: closed {:?} after the silence began",
        silent_at.elapsed()
    );
    assert!(sold() <= bought, "{} sold of {bought}", sold());
    assert!(bought - sold() < d("0.01"), "{} sold of {bought}", sold());
    assert!(mock.position(PERP_COIN).is_zero(), "{}", pair(&closed, id));
    assert_eq!(mock.open_orders(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_carry_whose_unwind_begins_in_a_silence_ends() {
    unwound_through_a_silence(0).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_carry_whose_unwind_is_cut_by_a_silence_ends() {
    unwound_through_a_silence(1).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_carry_sold_and_bought_back_just_before_a_silence_ends() {
    unwound_through_a_silence(2).await;
}

/// One hour of funding is paid on an open carry. The account value moves by it, and the desk
/// books it apart from the price: the card's funding next to an unchanged PnL, one funding line
/// in the journal, one FUNDING row in both CSV exports, no fill. Then the rate turns negative: the
/// guard starts its window and does not trip before it is over, and the unwind buys the short
/// back before any spot is sold.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn funding_payment_is_booked_apart_from_pnl() {
    let (mock, desk) = desk_on(&[SPOT_COIN, PERP_COIN]).await;
    let id = open_carry(&mock, &desk).await;
    // The last hedge's fee reaches the account value with a later snapshot: the value is taken
    // once it holds still across two account reads (every 5 s), so that the payment is the only
    // change waited for below. On a loaded machine the first read can come before that fee.
    let mut before = desk
        .state_where("the account read", |s| {
            s["session"]["account_value"].is_number()
        })
        .await;
    loop {
        tokio::time::sleep(Duration::from_millis(5_500)).await;
        let again = desk.state();
        if again["session"]["account_value"] == before["session"]["account_value"] {
            break;
        }
        before = again;
    }
    let card = pair(&before, id);
    let fills_before = mock.fills().len();
    let cash = mock.perp_usdc();
    let paid = mock.pay_funding();
    assert_eq!(mock.perp_usdc(), cash - paid);
    // 2.5 short at an oracle of 40.02 and +0.00125% an hour: the short receives, in cents of a
    // cent as the exchange rounds it
    assert_eq!(paid, (d("-2.5") * d("40.02") * d("0.0000125")).round_dp(6));
    let received = to_f64(-paid);
    let value = number(&before["session"]["account_value"]);
    let after = desk
        .state_where("the payment in the account value and on the card", |s| {
            (number(&s["session"]["account_value"]) - value - received).abs() < 1e-6
                && pair(s, id)["funding_payments"] == 1
        })
        .await;
    let now = pair(&after, id);
    assert_eq!(
        (now["pnl_usd"].as_f64(), now["leg_b"]["pnl_usd"].as_f64()),
        (card["pnl_usd"].as_f64(), card["leg_b"]["pnl_usd"].as_f64()),
        "the card's PnL has no funding in it"
    );
    assert!(
        (number(&now["funding_usd"]) - received).abs() < 1e-12
            && (number(&now["leg_b"]["funding_usd"]) - received).abs() < 1e-12
            && number(&now["leg_a"]["funding_usd"]) == 0.0,
        "the perp leg received it: {now}"
    );
    assert!(
        now["funding_guard"]["net_apr_pct"]
            .as_f64()
            .is_some_and(|apr| apr > 0.0),
        "the rate is still shown: {}",
        now["funding_guard"]
    );
    assert_eq!(
        mock.fills().len(),
        fills_before,
        "a funding payment is no fill"
    );
    let journal = crate::journal::read(&desk.journal, crate::journal::JOURNAL_LIMIT);
    assert_eq!(journal.fills.len(), fills_before);
    assert_eq!(journal.funding.len(), 1, "{:?}", journal.funding);
    assert_eq!(
        (journal.funding[0].usdc, journal.funding[0].shares.len()),
        (received, 1)
    );
    let info = desk.handle.request(ApiRequest::JournalInfo).await.unwrap();
    let journal_csv = journal.csv(info["session_start_ms"].as_u64().unwrap());
    let session_csv = desk.handle.request(ApiRequest::SessionCsv).await.unwrap()["csv"]
        .as_str()
        .unwrap()
        .to_string();
    for csv in [&journal_csv, &session_csv] {
        let rows: Vec<&str> = csv.lines().skip(1).filter(|l| !l.is_empty()).collect();
        assert_eq!(rows.len(), fills_before + 1, "{csv}");
        let funding: Vec<&&str> = rows.iter().filter(|r| r.contains(",FUNDING,")).collect();
        assert_eq!(funding.len(), 1, "{csv}");
        assert!(
            funding[0].contains(&format!(",engine#{id},FUNDING,,-2.5,"))
                // (the six cost cells after the rate are empty on a funding row)
                && funding[0]
                    .trim_end_matches(',')
                    .ends_with(&format!(",{received:.6},0.0000125")),
            "{csv}"
        );
    }

    mock.set_funding(PERP_COIN, "-0.0002");
    let below = desk
        .state_where("the guard's window open", |s| {
            pair(s, id)["funding_guard"]["below_since_ms"].is_number()
        })
        .await;
    let guard = pair(&below, id)["funding_guard"].clone();
    assert!(
        number(&guard["net_apr_pct"]) < 0.0 && guard["tripped"] == false,
        "{guard}"
    );
    assert_eq!(
        pair(&below, id)["state"],
        "open",
        "not before the window is over"
    );
    desk.handle
        .request(ApiRequest::PairClose {
            id: id as u32,
            mode: Some(CloseMode::Maker),
        })
        .await
        .unwrap();
    desk.state_where("the carry closed", |s| pair(s, id)["state"] == "closed")
        .await;
    until("nothing open on the exchange", || {
        mock.open_orders() == 0 && mock.perp_positions().is_empty()
    })
    .await;
    assert_never_naked_short(&mock.fills());
    let data = wait_for("the carry's task line", || {
        let data = crate::journal::read(&desk.journal, crate::journal::JOURNAL_LIMIT);
        let written = data.tasks.iter().any(|t| t.kind == TaskKind::Carry);
        async move { written.then_some(data) }
    })
    .await;
    assert_eq!(data.fills.len(), mock.fills().len());
    stop(desk).await;
}

/// HIP-3 markets on the wire: the asset id of the dex (110,000 + index), the builder fee of the
/// market's tier (2 tenths of a bp in growth mode, 5 otherwise) on every order, cancels by the
/// same asset id, and on a thin book a FLATTEN that sells only what bids within its slippage cap.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn hip3_orders_carry_their_asset_and_fee_tier() {
    let (mock, desk) = desk_on(&[HIP3_GROWTH_COIN, HIP3_STANDARD_COIN]).await;
    let growth = start_maker(&desk, bots(maker(HIP3_GROWTH_COIN, true, 0.1))).await;
    let order = resting_where(&mock, HIP3_GROWTH_COIN, "the growth-mode order", |o| {
        o.px == d("249.95")
    })
    .await;
    assert_eq!(order.builder_tenths, 2);
    desk.handle
        .request(ApiRequest::ChaseCancel { id: growth as u32 })
        .await
        .unwrap();
    until("the cancel on the exchange", || mock.open_orders() == 0).await;
    let requests = mock.requests();
    assert_eq!(kinds(&requests), ["order", "cancel"]);
    assert_eq!(
        (
            requests[0].action["orders"][0]["a"].as_u64(),
            requests[0].action["builder"]["f"].as_u64()
        ),
        (Some(110_000), Some(2)),
        "{}",
        requests[0].action
    );
    assert_eq!(
        requests[1].action["cancels"][0]["a"].as_u64(),
        Some(110_000)
    );

    let bought = bots(maker(HIP3_STANDARD_COIN, true, 0.5));
    long_position(&mock, &desk, bought, "99.98").await;
    let requests = mock.requests();
    let placed = &requests[2].action;
    assert_eq!(
        (
            placed["orders"][0]["a"].as_u64(),
            placed["builder"]["f"].as_u64()
        ),
        (Some(110_001), Some(5)),
        "{placed}"
    );
    let fills = mock.fills();
    assert_eq!(
        fills[0].builder_fee,
        Some((fills[0].px * fills[0].sz * d("0.00005")).round_dp(6)),
        "{fills:#?}"
    );

    // a thin book: 0.2 at the touch, the next bid 1% lower
    mock.set_book(
        HIP3_STANDARD_COIN,
        &[("99.98", "0.2"), ("99", "5")],
        &[("100.02", "2")],
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    let before = mock.requests().len();
    desk.handle
        .request(ApiRequest::Flatten {
            coin: HIP3_STANDARD_COIN.into(),
        })
        .await
        .unwrap();
    desk.state_where("what the cap let through", |s| {
        shown_position(s, HIP3_STANDARD_COIN) == d("0.3")
    })
    .await;
    let requests = mock.requests();
    let close = &requests[before].action["orders"][0];
    assert_eq!(
        (
            close["a"].as_u64(),
            close["r"].as_bool(),
            close["t"]["limit"]["tif"].as_str()
        ),
        (Some(110_001), Some(true), Some("Ioc")),
        "{close}"
    );
    assert_eq!(
        size(&close["p"]),
        d("99.48"),
        "50 bps below the bid, on the grid"
    );
    assert_iocs_capped(&requests[before..], 50);
    let fills = mock.fills();
    let sold: Vec<&MockFill> = fills_of(&fills, HIP3_STANDARD_COIN)
        .into_iter()
        .filter(|f| !f.is_buy)
        .collect();
    assert!(
        matches!(sold.as_slice(), [fill] if fill.sz == d("0.2") && fill.px == d("99.98")),
        "nothing below the cap: {sold:?}"
    );
    assert_eq!(mock.position(HIP3_STANDARD_COIN), d("0.3"));
    // with bids again, the rest goes
    mock.set_book(
        HIP3_STANDARD_COIN,
        &[("99.98", "2"), ("99.96", "4")],
        &[("100.02", "2")],
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    desk.handle
        .request(ApiRequest::Flatten {
            coin: HIP3_STANDARD_COIN.into(),
        })
        .await
        .unwrap();
    until("flat", || mock.perp_positions().is_empty()).await;
    stop(desk).await;
}

pub(super) async fn flat_and_empty(mock: &MockExchange) {
    until("no order, no trigger, no position on the exchange", || {
        mock.open_orders() == 0 && mock.open_triggers() == 0 && mock.perp_positions().is_empty()
    })
    .await;
}

/// The whole market falls 20% within a second, in eight steps, while an exchange stop rests under
/// a long, a Smart Maker works a bid and a carry is open. The stop fires on the first step and
/// closes its position within its 10% limit; the maker's bid is run over and its task ends filled;
/// then FLATTEN ALL closes what is left - the carry's short first, its spot as it is uncovered -
/// with every IOC inside its slippage cap, and ends with nothing on the exchange.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flash_crash_then_flatten_all_ends_flat() {
    let (mock, desk) = desk_on(&[SPOT_COIN, PERP_COIN, "ETH", "BTC"]).await;
    long_position(
        &mock,
        &desk,
        ChaseParams {
            exchange_stop: stop_at(2.0),
            ..maker("ETH", true, 0.05)
        },
        "1999.9",
    )
    .await;
    until("the stop resting", || mock.open_triggers() == 1).await;
    let stop_order = mock
        .orders()
        .into_iter()
        .find(|o| o.trigger_px.is_some())
        .unwrap();
    assert_eq!(
        (stop_order.sz, stop_order.reduce_only, stop_order.is_buy),
        (d("0.05"), true, false),
        "{stop_order:?}"
    );
    let trigger = stop_order.trigger_px.unwrap();
    assert!(
        stop_order.px >= trigger * d("0.9") - d("0.1") && stop_order.px <= trigger * d("0.9"),
        "its market order is bounded 10% below the trigger: {stop_order:?}"
    );
    let carry = open_carry(&mock, &desk).await;
    let working = start_maker(&desk, maker("BTC", true, 0.002)).await;
    resting_where(&mock, "BTC", "the working bid", |o| o.px == d("59999")).await;

    let crash_from = mock.requests().len();
    for _ in 0..8 {
        for coin in ["ETH", "BTC", PERP_COIN, SPOT_COIN] {
            mock.shock(coin, "-2.75");
        }
        tokio::time::sleep(Duration::from_millis(110)).await;
    }
    let (bid, _) = mock.bbo("ETH");
    assert!(
        bid.is_some_and(|bid| bid < d("1610") && bid > d("1590")),
        "20% down: {bid:?}"
    );
    let crashed = desk
        .state_where("the stop's fill and the maker's", |s| {
            shown_position(s, "ETH").is_zero()
                && chase(s, working)["outcome"] == "done"
                && shown_position(s, "BTC") == d("0.002")
        })
        .await;
    assert!(
        critical_alerts(&crashed)
            .iter()
            .any(|a| a.contains("exchange stop-loss triggered")),
        "{:?}",
        critical_alerts(&crashed)
    );
    let fills = mock.fills();
    let stopped: Vec<&MockFill> = fills_of(&fills, "ETH")
        .into_iter()
        .filter(|f| !f.is_buy)
        .collect();
    assert!(
        matches!(stopped.as_slice(), [fill] if fill.sz == d("0.05") && fill.px >= stop_order.px && fill.oid == stop_order.oid),
        "{stopped:?}"
    );
    assert_eq!(mock.open_triggers(), 0);
    assert_eq!(
        pair(&crashed, carry)["state"],
        "open",
        "a hedged carry rides the move"
    );

    tokio::time::sleep(Duration::from_millis(400)).await;
    let pressed = mock.requests().len();
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .await
        .unwrap();
    flat_and_empty(&mock).await;
    let done = desk
        .state_where("the desk flat", |s| {
            pair(s, carry)["state"] == "closed"
                && shown_position(s, "BTC").is_zero()
                && shown_position(s, PERP_COIN).is_zero()
        })
        .await;
    let requests = mock.requests();
    assert!(
        kinds(&requests[crash_from..pressed]).is_empty(),
        "the desk sent {:?} into the crash",
        kinds(&requests[crash_from..pressed])
    );
    assert_iocs_capped(&requests[pressed..], 300);
    let fills = mock.fills();
    assert_never_naked_short(&fills);
    assert!(
        mock.spot_total(BASE_TOKEN) < d("0.01"),
        "what is left of the spot is below one lot"
    );
    let failed: Vec<String> = critical_alerts(&done)
        .into_iter()
        .filter(|a| a.contains("could not") || a.contains("failed") || a.contains("still open"))
        .collect();
    assert!(failed.is_empty(), "{failed:#?}");
    assert!(
        done["orders"].as_array().is_some_and(Vec::is_empty),
        "{}",
        done["orders"]
    );
    stop(desk).await;
}

/// The market gaps 20% in one step, through an exchange stop and past the 10% its market order
/// may pay: the stop fires, fills nothing and is gone. The desk says at once that the position is
/// open without it, sends nothing in a loop, and FLATTEN ALL closes the position.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stop_gapped_through_is_raised_and_flatten_closes() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(
        &mock,
        &desk,
        ChaseParams {
            exchange_stop: stop_at(2.0),
            ..maker("ETH", true, 0.05)
        },
        "1999.9",
    )
    .await;
    until("the stop resting", || mock.open_triggers() == 1).await;
    mock.shock("ETH", "-20");
    let raised = desk
        .state_where("the alarm", |s| {
            critical_alerts(s)
                .iter()
                .any(|a| a.contains("ended without closing the position"))
        })
        .await;
    assert_eq!(
        (mock.open_triggers(), mock.position("ETH")),
        (0, d("0.05")),
        "fired, nothing filled"
    );
    let text = critical_alerts(&raised)
        .into_iter()
        .find(|a| a.contains("ended without closing"))
        .unwrap();
    assert!(
        text.contains("stop-loss") && text.contains("close the position by hand"),
        "{text}"
    );
    let sent = mock.requests().len();
    tokio::time::sleep(Duration::from_millis(2_000)).await;
    assert_eq!(
        mock.requests().len(),
        sent,
        "no stop is placed again in a loop: {:?}",
        kinds(&mock.requests()[sent..])
    );
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .await
        .unwrap();
    flat_and_empty(&mock).await;
    assert_iocs_capped(&mock.requests()[sent..], 300);
    let fills = mock.fills();
    let closed = fills.last().unwrap();
    assert!(
        closed.coin == "ETH" && !closed.is_buy && closed.sz == d("0.05") && closed.px > d("1590"),
        "{closed:?}"
    );
    desk.state_where("the desk flat", |s| shown_position(s, "ETH").is_zero())
        .await;
    stop(desk).await;
}

/// A 0.01 partial fill, then the exchange refuses the order that would work the rest, with each
/// of four texts. The task tries once, ends in a final state with the exchange's own words (a
/// remainder "below $10" ends it as done, anything else as failed), keeps the 0.01 it filled and
/// sends nothing more.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn refusal_after_tiny_fill_ends_once() {
    let cases = [
        ("Order must have minimum value of $10. asset=2", "done", "below the exchange's $10 minimum"),
        ("Insufficient margin to place order. asset=2", "failed", "Insufficient margin"),
        ("Order price cannot be more than 95% away from the reference price. Price too far from oracle. asset=2", "failed", "Price too far from oracle"),
        ("Reduce only order would increase position. asset=2", "failed", "Reduce only order would increase position"),
    ];
    for (text, outcome, shown) in cases {
        let (mock, desk) = desk_on(&[PERP_COIN]).await;
        let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
        resting_where(&mock, PERP_COIN, "the order at the best bid", |o| {
            o.px == d("40.01")
        })
        .await;
        // the next post-only order is refused; the one resting fills 0.01 and, alone at the
        // touch then, is pulled to be posted a level back
        mock.refuse(PERP_COIN, Some("Alo"), text, 50);
        let before = mock.requests().len();
        mock.taker(PERP_COIN, false, "40.01", "0.61");
        let ended = desk
            .state_where("a final state", |s| !chase(s, id)["outcome"].is_null())
            .await;
        let task = chase(&ended, id);
        assert_eq!(
            (task["outcome"].as_str(), task["filled_sz"].as_str()),
            (Some(outcome), Some("0.01")),
            "{text}: {task}"
        );
        assert!(
            task["reason"]
                .as_str()
                .is_some_and(|reason| reason.contains(shown)),
            "{text}: {}",
            task["reason"]
        );
        tokio::time::sleep(Duration::from_millis(1_200)).await;
        let requests = mock.requests();
        assert_eq!(
            kinds(&requests[before..]),
            ["cancel", "order"],
            "{text}: one try, then nothing"
        );
        assert_eq!(
            (mock.open_orders(), mock.position(PERP_COIN)),
            (0, d("0.01")),
            "{text}"
        );
        stop(desk).await;
    }
}

/// The carry's spot buy fills its first piece and Hyperliquid refuses the perp hedge for want of
/// margin. One try, then the pair sells the spot back and ends REVERTED; what it still holds is the
/// fee's crumb, and `unhedged_usd` is that crumb at the spot mid, to the cent of a cent. When the
/// sale is refused too, it stops after seven tries and fails with the exact gap in its reason.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn refused_hedge_reports_exact_gap() {
    for sale_refused in [false, true] {
        let (mock, desk) = desk_on(&[SPOT_COIN, PERP_COIN]).await;
        mock.refuse(
            PERP_COIN,
            Some("Ioc"),
            "Insufficient margin to place order. asset=2",
            50,
        );
        if sale_refused {
            mock.refuse(
                SPOT_COIN,
                Some("Ioc"),
                "Insufficient spot balance asset=11035",
                50,
            );
        }
        let id = desk
            .handle
            .request(ApiRequest::PairStart(carry_params()))
            .await
            .expect("the carry starts")["id"]
            .as_u64()
            .unwrap();
        let wanted = if sale_refused { "failed" } else { "reverted" };
        let ended = desk
            .state_where("the carry over", |s| {
                pair(s, id)["state"] == wanted
                    && number(&s["session"]["fills"]) as usize == mock.fills().len()
            })
            .await;
        let p = pair(&ended, id);
        until("the entry off the book", || mock.open_orders() == 0).await;
        assert!(
            mock.perp_positions().is_empty(),
            "never a short without its spot"
        );
        let held = mock.spot_total(BASE_TOKEN);
        let gap = to_f64(held) * number(&p["leg_a"]["mid"]);
        assert!(
            (number(&p["unhedged_usd"]) - gap).abs() < 1e-9,
            "{} against {held} held: {p}",
            p["unhedged_usd"]
        );
        assert_eq!(size(&p["leg_a"]["position"]), held);
        let requests = mock.requests();
        let iocs = |asset: u64| {
            requests
                .iter()
                .filter(|r| {
                    r.kind() == "order"
                        && r.action["orders"][0]["a"] == asset
                        && r.action["orders"][0]["t"]["limit"]["tif"] == "Ioc"
                })
                .count()
        };
        assert_eq!(iocs(2), 1, "a refused hedge is not sent again");
        let reason = p["reason"].as_str().unwrap();
        let texts = texts_shown(&ended);
        assert!(
            texts.iter().all(|t| !t.contains(SPOT_COIN)),
            "a wire coin in a text: {texts:#?}"
        );
        if sale_refused {
            // v1.2.0: the first refusals for the balance on a market are taken for the race of
            // a cancel that has not freed its tokens yet - the sale is sent again shortly, no
            // attempt used up - and after those the engine's own seven attempts, and no more
            assert_eq!(
                iocs(11_035),
                7 + spot_desk::SPOT_BALANCE_RETRIES as usize,
                "the sale is tried three times for the race and seven times of its own, no more"
            );
            assert!(
                held > d("0.9")
                    && reason.contains("LEGS ARE IMBALANCED")
                    && reason.contains(&format!("${gap:.2} unhedged")),
                "{reason}"
            );
            assert!(
                critical_alerts(&ended)
                    .iter()
                    .any(|a| a.contains("failed") && a.contains("Unwind")),
                "{:?}",
                critical_alerts(&ended)
            );
        } else {
            assert_eq!(iocs(11_035), 1);
            assert!(
                held < d("0.01")
                    && reason.contains("spot sold back")
                    && reason.contains("Insufficient margin"),
                "{reason}"
            );
        }
        stop(desk).await;
    }
}

/// (v1.2.2) A carry counts the margin of its perp leg at the account's leverage as Hyperliquid has
/// it, and asks for it itself. The acceptance run of this version found the hole: the desk read a
/// market's leverage only when the market was selected in the asset header, the preview of a
/// carry counted 10x until then and called the funds enough, START passed, the spot was bought and
/// the exchange refused the short for margin. Here the account holds $12 in perps and 2x on the
/// perp, and nobody selects the perp.
///
/// 1. While `activeAssetData` is not answered, the preview has no leverage and no margin and says
///    why; START is refused with the same sentence and no order goes out. The desk asked the
///    exchange itself.
/// 2. Once the exchange answers, the desk has asked again on its own: the preview counts the
///    margin at 2x, the funds are short ($50 against $12) and START is refused before any order.
/// 3. What is left of the old path stays held: the leverage lowered on the exchange behind a
///    reading the desk took a moment ago (10x read, 2x set right after). START passes on the
///    reading, the spot buy fills a piece, the exchange refuses the hedge by its own margin rule
///    (no refusal is scripted), and the pair sells the spot back and ends REVERTED: never a short,
///    no spot left beyond the fee's crumb, a Critical alert with the net of the round trip.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_carry_waits_for_the_accounts_leverage_and_counts_its_margin_at_it() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    mock.set_perp_account("12", PERP_COIN, 2);
    mock.fail_info("activeAssetData", None, 502, 10_000);
    let desk = LiveDesk::start(&mock, user, agent);
    let (handle, exchange) = (&desk.handle, &mock);
    let preview = || async move {
        let request = ApiRequest::CarryPreview {
            spot: SPOT_COIN.into(),
            perp: PERP_COIN.into(),
            usd: 100.0,
        };
        handle.request(request).await.ok()
    };
    let orders = || {
        exchange
            .requests()
            .iter()
            .filter(|r| r.kind() == "order")
            .count()
    };
    let asked = || {
        exchange
            .info_requests()
            .iter()
            .filter(|r| r.kind() == "activeAssetData" && r.request["coin"] == PERP_COIN)
            .count()
    };
    // the desk is up: the markets, the account, the start-up check, the two books (not `ready`:
    // it waits for a carry that can start, and this one cannot yet)
    let first = wait_for("the first preview of the carry", || async move {
        let answer = preview().await?;
        exchange
            .coverage()
            .info
            .contains_key("userRole")
            .then_some(answer)
    })
    .await;
    assert_eq!(
        (
            first["leverage_source"].as_str(),
            first["funds_ok"].as_bool()
        ),
        (Some("unread"), Some(false)),
        "no leverage of the account yet, so no margin at a default and no START: {first}"
    );
    assert!(
        first["leverage"].is_null() && first["perp_margin_usd"].is_null(),
        "{first}"
    );
    desk.state_where("the start-up check", |s| s["startup"]["clean"].is_boolean())
        .await;
    follow(&desk, &[SPOT_COIN, PERP_COIN]).await;
    // 1. the read fails: the preview says so, START is closed, nothing is sent
    let unread = wait_for("the preview to name the failed read", || async move {
        let answer = preview().await?;
        answer["reason"]
            .as_str()
            .is_some_and(|r| r.contains("could not be read from Hyperliquid ("))
            .then_some(answer)
    })
    .await;
    assert_eq!(
        (
            unread["leverage_source"].as_str(),
            unread["funds_ok"].as_bool()
        ),
        (Some("unread"), Some(false)),
        "{unread}"
    );
    assert!(
        asked() >= 1,
        "the desk asked for the account's leverage on the carry's perp itself"
    );
    let refused = handle
        .request(ApiRequest::PairStart(carry_params()))
        .await
        .expect_err("START is closed until the leverage is read");
    assert!(
        refused.starts_with(&format!(
            "The account's leverage on {PERP_COIN} could not be read from Hyperliquid ("
        )),
        "{refused}"
    );
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(orders(), 0, "no order goes out");
    // 2. the exchange answers again: the desk asks by itself (nobody selects the perp) and counts at 2x
    let failed_reads = asked();
    mock.heal_info();
    let read = wait_for("the account's leverage on the perp", || async move {
        let answer = preview().await?;
        (answer["leverage_source"] == "account").then_some(answer)
    })
    .await;
    assert!(asked() > failed_reads, "asked again after the failure");
    assert_eq!(
        (read["leverage"].as_u64(), read["funds_ok"].as_bool()),
        (Some(2), Some(false)),
        "{read}"
    );
    let margin = read["perp_margin_usd"].as_f64().unwrap();
    assert!(
        (margin - read["spot_usd"].as_f64().unwrap() / 2.0).abs() < 1.0,
        "half the leg at 2x: {read}"
    );
    assert!(
        read["reason"]
            .as_str()
            .is_some_and(|r| r.starts_with("Perps collateral is short by $")),
        "{read}"
    );
    let refused = handle
        .request(ApiRequest::PairStart(carry_params()))
        .await
        .expect_err("START is refused: $12 does not back the short at 2x");
    assert!(
        refused.starts_with("Perps collateral is short by $"),
        "{refused}"
    );
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(orders(), 0, "no order goes out");
    // 3. the account's leverage is 10x on the exchange and the desk reads it (the perp selected
    // in the asset header asks at once)...
    mock.set_perp_account("12", PERP_COIN, 10);
    handle
        .request(ApiRequest::Select {
            coin: PERP_COIN.into(),
        })
        .await
        .expect("the perp is selected");
    wait_for("the 10x read", || async move {
        let answer = preview().await?;
        (answer["leverage"] == 10 && answer["funds_ok"] == true).then_some(())
    })
    .await;
    // ...and it is lowered to 2x on the exchange a moment later, behind that reading
    mock.set_perp_account("12", PERP_COIN, 2);
    let id = handle
        .request(ApiRequest::PairStart(carry_params()))
        .await
        .expect("the carry starts on the reading of a moment ago")["id"]
        .as_u64()
        .unwrap();
    let ended = desk
        .state_where("the carry reverted", |s| {
            pair(s, id)["state"] == "reverted"
                && number(&s["session"]["fills"]) as usize == mock.fills().len()
        })
        .await;
    let p = pair(&ended, id);
    until("the entry off the book", || mock.open_orders() == 0).await;
    assert!(
        mock.perp_positions().is_empty(),
        "never a short without its spot"
    );
    let held = mock.spot_total(BASE_TOKEN);
    assert!(held < d("0.01"), "{held} of the token left: {p}");
    let requests = mock.requests();
    let iocs = |asset: u64| {
        requests
            .iter()
            .filter(|r| {
                r.kind() == "order"
                    && r.action["orders"][0]["a"] == asset
                    && r.action["orders"][0]["t"]["limit"]["tif"] == "Ioc"
            })
            .count()
    };
    assert_eq!(
        (iocs(2), iocs(11_035)),
        (1, 1),
        "one hedge refused by the exchange, one sale of the spot"
    );
    let reason = p["reason"].as_str().unwrap();
    assert!(
        reason.contains("spot sold back") && reason.contains("Insufficient margin"),
        "{reason}"
    );
    let told = desk
        .state_where("the alert of the revert", |s| {
            critical_alerts(s)
                .iter()
                .any(|a| a.contains("pair reverted"))
        })
        .await;
    println!(
        "reverted carry: {reason}; alerts {:?}; fees paid {:?}",
        critical_alerts(&told),
        mock.fills()
            .iter()
            .map(MockFill::fee_usd)
            .collect::<Vec<_>>()
    );
    stop(desk).await;
}

/// Whether an `/exchange` request only takes risk off: a cancel, or reduce-only orders.
fn is_exit(request: &MockRequest) -> bool {
    match request.kind() {
        "cancel" | "cancelByCloid" => true,
        "order" => request.action["orders"]
            .as_array()
            .is_some_and(|orders| orders.iter().all(|o| o["r"] == true)),
        _ => false,
    }
}

/// Another trader bids one tick higher every 100 ms, `steps` times from `from_ticks` ticks above
/// 40.005: a market the Smart Maker would follow with a re-price each time.
async fn bids_walk_up(mock: &MockExchange, from_ticks: i64, steps: i64) {
    for step in from_ticks..from_ticks + steps {
        let px = d("40.005") + Decimal::new(step, 3);
        mock.quote(PERP_COIN, true, &px.to_string(), "1");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Hyperliquid answers every request with HTTP 429 while the market runs away from a working
/// Smart Maker. The desk does not hammer: a re-price a second at first, then every two, every
/// four. FLATTEN ALL pressed during the push-back sends its cancel and its reduce-only close and
/// nothing optional; once the exchange accepts requests again, both land and the account is flat.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rate_limit_backs_off_and_exits_go_first() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    long_position(&mock, &desk, maker(PERP_COIN, true, 0.5), "40.01").await;
    let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    resting_where(&mock, PERP_COIN, "the working bid", |o| o.px == d("40.005")).await;
    let storm = mock.requests().len();
    mock.fail_exchange(429, 100_000, false);
    bids_walk_up(&mock, 1, 13).await;
    let requests = mock.requests();
    let sent = &requests[storm..];
    assert!(
        (1..=3).contains(&sent.len()),
        "1.3 s of a running market under HTTP 429: {:?}",
        kinds(sent)
    );
    assert!(
        sent.iter()
            .all(|r| r.status == 429 && r.kind() == "batchModify"),
        "{:?}",
        kinds(sent)
    );
    let state = desk
        .state_where("the push-back shown", |s| {
            s["rate_guard"]["state"] == "backoff"
        })
        .await;
    assert!(
        critical_alerts(&state)
            .iter()
            .any(|a| a.contains("HTTP 429") && a.contains("exits keep going")),
        "{:?}",
        critical_alerts(&state)
    );
    // the IP's limit, not the wallet's: the two are counted apart
    let guard = &state["rate_guard"];
    assert_eq!(guard["ip_429"]["level"], "paused", "{guard}");
    assert!(
        guard["ip_429"]["on_orders"].as_u64().unwrap() >= 1,
        "{guard}"
    );
    assert_eq!(guard["wallet_quota"]["hits"], 0, "{guard}");
    assert_eq!(guard["wallet_quota"]["level"], "ok", "{guard}");

    let pressed = mock.requests().len();
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .await
        .unwrap();
    bids_walk_up(&mock, 14, 8).await;
    let requests = mock.requests();
    let during = &requests[pressed..];
    assert!(
        !during.is_empty() && during.iter().all(is_exit),
        "after the press: {:?}",
        during
            .iter()
            .map(|r| r.action.to_string())
            .collect::<Vec<_>>()
    );
    assert_eq!(during[0].kind(), "cancel", "the cancel goes out at once");
    mock.heal();
    flat_and_empty(&mock).await;
    let requests = mock.requests();
    assert!(
        requests[pressed..].iter().all(is_exit),
        "nothing optional after the press: {:?}",
        kinds(&requests[pressed..])
    );
    assert!(
        requests.len() - pressed <= 12,
        "{} requests to cancel one order and close one position",
        requests.len() - pressed
    );
    let done = desk
        .state_where("the desk flat", |s| {
            chase(s, id)["outcome"] == "canceled" && shown_position(s, PERP_COIN).is_zero()
        })
        .await;
    assert!(
        critical_alerts(&done)
            .iter()
            .all(|a| !a.contains("could not close")),
        "{:?}",
        critical_alerts(&done)
    );
    stop(desk).await;
}

/// "Too many cumulative requests" is the wallet's quota, not the IP's weight: it is counted and
/// shown apart from HTTP 429, starts no IP push-back, stops what is optional, and a CANCEL ALL
/// still goes out at once and is verified against the exchange.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wallet_quota_is_told_from_ip_429_and_cancel_all_still_lands() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    long_position(&mock, &desk, maker(PERP_COIN, true, 0.5), "40.01").await;
    let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    resting_where(&mock, PERP_COIN, "the working bid", |o| o.px == d("40.005")).await;
    mock.refuse(
        PERP_COIN,
        None,
        "Too many cumulative requests sent (10001 > 10000) for cumulative volume traded $1.00. Place taker orders to free up 1 request per USDC traded.",
        1,
    );
    // the market moves a tick: the re-price is refused by the quota
    mock.quote(PERP_COIN, true, "40.006", "1");
    let state = desk
        .state_where("the quota refusal shown", |s| {
            s["rate_guard"]["wallet_quota"]["hits"] == 1
        })
        .await;
    let guard = &state["rate_guard"];
    assert_eq!(guard["wallet_quota"]["level"], "paused", "{guard}");
    assert_eq!(guard["state"], "budget-exhausted", "{guard}");
    assert_eq!(guard["ip_429"]["hits"], 0, "{guard}");
    assert_eq!(guard["ip_429"]["level"], "ok", "{guard}");
    assert_eq!(guard["backoff_ms_left"], 0, "no IP push-back: {guard}");
    assert!(
        critical_alerts(&state)
            .iter()
            .any(|a| a.starts_with("Wallet quota (userRateLimit)")),
        "{:?}",
        critical_alerts(&state)
    );

    // the kill switch is never held by the quota, and the exchange is asked what is left
    let answer = desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    assert_eq!(answer["epoch"], 1, "{answer}");
    let done = desk
        .state_where("CANCEL ALL verified", |s| {
            s["panic"]["verify"]["state"] == "clean"
        })
        .await;
    assert_eq!(mock.open_orders(), 0);
    assert_eq!(chase(&done, id)["outcome"], "canceled");
    assert_eq!(done["panic"]["epoch"], 1);
    stop(desk).await;
}

/// An order that reaches the book in the instant CANCEL ALL is pressed (here: sent from another
/// client right after the press) survives the cancel the desk sent. The sweep reads the open
/// orders over REST, cancels it and looks again until the book is clean.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_all_sweeps_an_order_that_raced_it() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    resting_where(&mock, PERP_COIN, "the working bid", |_| true).await;
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    mock.resting_from_elsewhere(PERP_COIN, true, "39.5", "1");
    let done = desk
        .state_where("the sweep done", |s| {
            matches!(
                s["panic"]["verify"]["state"].as_str(),
                Some("clean" | "leftovers" | "unverified")
            )
        })
        .await;
    let verify = &done["panic"]["verify"];
    assert_eq!(verify["state"], "clean", "{verify}");
    assert_eq!(verify["canceled"], 1, "{verify}");
    assert_eq!(verify["left"], 0, "{verify}");
    assert_eq!(mock.open_orders(), 0, "nothing of the account rests");
    assert!(
        critical_alerts(&done).is_empty(),
        "{:?}",
        critical_alerts(&done)
    );
    stop(desk).await;
}

/// A gateway error on a placement the exchange did execute (HTTP 502, the answer lost): the desk
/// clears the doubt by client id before it posts again, so one order rests, not two. Then three
/// HTTP 503 in a row on a re-price that was not executed: retries with growing pauses, and again
/// exactly one order at the end.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn gateway_errors_never_double_an_order() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    mock.fail_exchange(502, 1, true);
    let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    let state = desk
        .state_where("the doubt cleared and a new order up", |s| {
            chase(s, id)["stats"]["placed"] == 1
        })
        .await;
    assert!(
        chase(&state, id)["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["text"]
                .as_str()
                .is_some_and(|t| t.contains("502") && t.contains("not confirmed"))),
        "{}",
        chase(&state, id)["events"]
    );
    let first = resting_where(&mock, PERP_COIN, "one order", |o| o.px == d("40.01")).await;
    let requests = mock.requests();
    assert_eq!(
        kinds(&requests),
        ["order", "cancelByCloid", "order"],
        "{requests:#?}"
    );
    assert_eq!((requests[0].status, requests[1].status), (502, 200));

    let faulty = requests.len();
    mock.fail_exchange(503, 3, false);
    // (a size unlike the order's: a level of exactly its size reads as the order alone there)
    mock.quote(PERP_COIN, true, "40.02", "3");
    let moved = resting_where(&mock, PERP_COIN, "one order, moved", |o| {
        o.px == d("40.02") && o.oid != first.oid
    })
    .await;
    assert_eq!(moved.sz, d("1"));
    let requests = mock.requests();
    let episode = &requests[faulty..];
    let failed: Vec<&MockRequest> = episode.iter().filter(|r| r.status == 503).collect();
    assert_eq!(failed.len(), 3, "{:?}", kinds(episode));
    assert!(
        failed
            .windows(2)
            .all(|pair| pair[1].time - pair[0].time >= 250),
        "retried without a pause: {:?}",
        failed.iter().map(|r| r.time).collect::<Vec<_>>()
    );
    assert!(episode.len() <= 8, "{:?}", kinds(episode));
    assert!(mock.fills().is_empty());
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    until("nothing resting", || mock.open_orders() == 0).await;
    stop(desk).await;
}

/// The account's request budget is nearly spent (100 of 10,000 left). New entries are held by the
/// rate guard and never reach the exchange; FLATTEN ALL still closes the position.
///
/// The budget is spent from elsewhere here (another program on the same address): the desk sees
/// that at its next read of the budget. Since v1.2.0 that read is once a minute while the budget
/// has room (it was with every snapshot, 240 of the IP address's 1200 weight a minute), so the test
/// waits for it that long; a budget the desk spends itself is counted as it goes, and a refusal
/// of the exchange for the budget is taken at once
/// (`wallet_quota_is_told_from_ip_429_and_cancel_all_still_lands`).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn spent_budget_holds_entries_and_lets_exits_through() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    long_position(&mock, &desk, maker(PERP_COIN, true, 0.5), "40.01").await;
    mock.requests_left(Some(100));
    desk.state_within(
        "the budget shown as spent",
        Duration::from_millis(v120::RATE_READ_EVERY_MS + 15_000),
        |s| s["rate_guard"]["state"] == "budget-exhausted",
    )
    .await;
    let before = mock.requests().len();
    let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    let held = desk
        .state_where("the entry held", |s| {
            chase(s, id)["events"].as_array().is_some_and(|events| {
                events.iter().any(|e| {
                    e["text"]
                        .as_str()
                        .is_some_and(|t| t.contains("KERF rate guard"))
                })
            })
        })
        .await;
    assert!(
        chase(&held, id)["outcome"].is_null(),
        "held, not failed: {}",
        chase(&held, id)
    );
    tokio::time::sleep(Duration::from_millis(1_200)).await;
    assert_eq!(
        mock.requests().len(),
        before,
        "an entry reached the exchange: {:?}",
        kinds(&mock.requests()[before..])
    );
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .await
        .unwrap();
    flat_and_empty(&mock).await;
    let requests = mock.requests();
    assert!(
        !requests[before..].is_empty() && requests[before..].iter().all(is_exit),
        "{:?}",
        kinds(&requests[before..])
    );
    desk.state_where("the task stopped", |s| {
        chase(s, id)["outcome"] == "canceled"
    })
    .await;
    stop(desk).await;
}

/// The streams misbehave: every fill is pushed twice, a fill arrives before the answer that
/// acknowledges its order, order updates are lost, and the account snapshot keeps showing the
/// position from before the last fill. Each fill counts once (task, session, journal), the stop is
/// sized on the fills, and no order that is gone stays listed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn disordered_streams_count_each_fill_once() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    mock.duplicate_fills(true);
    mock.delay_answers(400);
    let id = start_maker(
        &desk,
        ChaseParams {
            exchange_stop: stop_at(2.0),
            ..maker(PERP_COIN, true, 1.0)
        },
    )
    .await;
    // on the book 400 ms before the desk has its answer: 0.3 of it fills in between
    resting_where(&mock, PERP_COIN, "the order on the book", |o| {
        o.px == d("40.01")
    })
    .await;
    mock.taker(PERP_COIN, false, "40.01", "0.9");
    desk.state_where("the early fill counted once", |s| {
        chase(s, id)["filled_sz"] == "0.3"
    })
    .await;
    until("the stop for 0.3", || {
        mock.orders()
            .iter()
            .any(|o| o.trigger_px.is_some() && o.sz == d("0.3"))
    })
    .await;
    mock.delay_answers(0);
    mock.drop_order_updates(true);
    // alone at the touch, the rest steps back a level (its cancel's final status never comes)
    resting_where(&mock, PERP_COIN, "the rest a level back", |o| {
        o.px == d("40.005") && o.sz == d("0.7")
    })
    .await;
    mock.freeze_account(8_000);
    mock.taker(PERP_COIN, false, "40.005", "2.7");
    let done = desk
        .state_where("the task done", |s| chase(s, id)["outcome"] == "done")
        .await;
    assert_eq!(chase(&done, id)["filled_sz"], "1", "{}", chase(&done, id));
    until("the stop for the whole long", || {
        mock.orders()
            .iter()
            .filter(|o| o.trigger_px.is_some())
            .map(|o| o.sz)
            .collect::<Vec<_>>()
            == [d("1")]
    })
    .await;
    // the account still answers 0.3 for seconds: the stop stays sized on the fills
    for _ in 0..12 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        let stops: Vec<Decimal> = mock
            .orders()
            .iter()
            .filter(|o| o.trigger_px.is_some())
            .map(|o| o.sz)
            .collect();
        assert_eq!(
            stops,
            [d("1")],
            "a stop sized on a snapshot older than the fill"
        );
        assert_eq!(
            shown_position(&desk.state(), PERP_COIN),
            d("0.3"),
            "the account as the lagging snapshot has it"
        );
    }
    mock.drop_order_updates(false);
    let fills = mock.fills();
    assert_eq!((fills.len(), mock.position(PERP_COIN)), (2, d("1")));
    let state = desk
        .state_where("the account caught up", |s| {
            shown_position(s, PERP_COIN) == d("1")
        })
        .await;
    assert_eq!(number(&state["session"]["fills"]), 2.0, "each fill once");
    let journal = crate::journal::read(&desk.journal, crate::journal::JOURNAL_LIMIT);
    assert_eq!(
        journal.fills.iter().map(|e| e.fill.tid).collect::<Vec<_>>(),
        fills.iter().map(|f| f.tid).collect::<Vec<_>>()
    );
    // Orders whose updates were lost stay listed until the next re-sync (every minute while
    // anything works, and at every reconnect - which is how a stream that lost messages comes
    // back). After it the desk lists what the exchange holds: the stop, and no order that is gone.
    desk.handle
        .request(ApiRequest::DrillReconnect { hold_ms: 500 })
        .await
        .unwrap();
    let on_exchange: Vec<u64> = mock.orders().iter().map(|o| o.oid).collect();
    let listed = wait_for("the order list without ghosts", || {
        let listed: Vec<u64> = desk.state()["orders"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|o| o["oid"].as_u64())
            .collect();
        let same = listed == on_exchange;
        async move { same.then_some(listed) }
    })
    .await;
    assert_eq!(listed.len(), 1);
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .await
        .unwrap();
    flat_and_empty(&mock).await;
    stop(desk).await;
}

/// The network drops for two seconds while an order rests: the socket is down and the cancel the
/// stale-data guard sends is not accepted either, so the order stays on the book and 0.4 of it
/// fills in the gap. After the reconnect the fill comes twice - in the user stream's snapshot and
/// in the re-sync - and counts once; the task carries on from the right size, and the orders
/// listed are the ones the exchange holds.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reconnect_applies_gap_fills_once() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    resting_where(&mock, PERP_COIN, "the order at the best bid", |o| {
        o.px == d("40.01")
    })
    .await;
    mock.fail_exchange(503, 100_000, false);
    desk.handle
        .request(ApiRequest::DrillReconnect { hold_ms: 2_000 })
        .await
        .unwrap();
    desk.state_where("the socket down", |s| s["ws"]["connected"] == false)
        .await;
    mock.taker(PERP_COIN, false, "40.01", "1");
    assert_eq!(mock.position(PERP_COIN), d("0.4"));
    tokio::time::sleep(Duration::from_millis(700)).await;
    mock.heal();
    let back = desk
        .state_where("back, the gap's fill applied", |s| {
            s["ws"]["connected"] == true && chase(s, id)["filled_sz"] == "0.4"
        })
        .await;
    assert!(
        back["alerts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["message"].as_str().is_some_and(|m| m
                .contains("while the connection was down")
                || m.contains("missed fill"))),
        "{}",
        back["alerts"]
    );
    let rest = resting_where(&mock, PERP_COIN, "the rest working again", |o| {
        o.sz == d("0.6")
    })
    .await;
    wait_for("the order list as the exchange has it", || {
        let listed: Vec<u64> = desk.state()["orders"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|o| o["oid"].as_u64())
            .collect();
        let same = listed == [rest.oid]
            || resting(&mock, PERP_COIN)
                .first()
                .is_some_and(|o| listed == [o.oid]);
        async move { same.then_some(()) }
    })
    .await;
    mock.taker(PERP_COIN, false, "39.9", "50");
    let done = desk
        .state_where("the task done", |s| chase(s, id)["outcome"] == "done")
        .await;
    assert_eq!(chase(&done, id)["filled_sz"], "1");
    assert_eq!(
        (
            mock.position(PERP_COIN),
            mock.open_orders(),
            mock.fills().len()
        ),
        (d("1"), 0, 2)
    );
    let state = desk
        .state_where("both fills in the session", |s| {
            number(&s["session"]["fills"]) >= 2.0
        })
        .await;
    assert_eq!(
        number(&state["session"]["fills"]),
        2.0,
        "the gap's fill came twice and counts once"
    );
    let journal = crate::journal::read(&desk.journal, crate::journal::JOURNAL_LIMIT);
    assert_eq!(journal.fills.len(), 2);
    stop(desk).await;
}

/// A quiet market is not a dead connection. Nothing happens on the mock for twelve seconds: no
/// book change, no print, no order event - what a calm HIP-3 market or an illiquid coin looks
/// like for minutes. The connection answers the transport's own `ping` with `pong`, and that is
/// what the watchdog listens to: no `STALE_FEED`, no socket dropped, the resting order untouched
/// and a new entry accepted.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn quiet_market_with_live_pong_is_not_a_stale_feed() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    resting_where(&mock, PERP_COIN, "the order at the best bid", |o| {
        o.px == d("40.01")
    })
    .await;
    let calm = desk.state();
    assert_eq!(calm["feed_watchdog"]["trips"], 0);
    let beacon_before = calm["feed_watchdog"]["beacon"]["frames"]
        .as_u64()
        .expect("the beacon is in the state");
    assert_eq!(calm["feed_watchdog"]["beacon"]["stream"], "bbo");
    assert_eq!(calm["feed_watchdog"]["beacon"]["coin"], "BTC");
    let reconnects_before = calm["ws"]["reconnects"].clone();
    let sockets_before = mock.sockets();
    assert_eq!(sockets_before.2, 0, "no socket is silent");
    mock.quiet_market(true);

    let started = std::time::Instant::now();
    let mut longest_silence_ms = 0u64;
    while started.elapsed() < Duration::from_secs(12) {
        tokio::time::sleep(Duration::from_millis(250)).await;
        let now = desk.state();
        assert_eq!(
            now["feed_watchdog"]["state"],
            "ok",
            "{:?} into a quiet market: {}",
            started.elapsed(),
            now["feed_watchdog"]
        );
        assert_eq!(now["ws"]["connected"], true);
        longest_silence_ms = longest_silence_ms.max(now["feed"]["silent_ms"].as_u64().unwrap_or(0));
    }
    let after = desk.state();
    assert_eq!(
        after["feed_watchdog"]["trips"], 0,
        "{}",
        after["feed_watchdog"]
    );
    // the quiet market is an alt (HYPE): BTC's bbo, the beacon, went on speaking all the while,
    // and its liveness is the reason nothing tripped
    assert_eq!(after["feed_watchdog"]["beacon_trips"], 0);
    let beacon_frames =
        after["feed_watchdog"]["beacon"]["frames"].as_u64().unwrap() - beacon_before;
    assert!(
        beacon_frames >= 8,
        "{beacon_frames} beacon frame(s) in twelve quiet seconds: {}",
        after["feed_watchdog"]["beacon"]
    );
    assert_eq!(after["ws"]["reconnects"], reconnects_before, "no reconnect");
    assert_eq!(
        mock.sockets(),
        sockets_before,
        "the same sockets, none dropped, none opened"
    );
    assert!(
        longest_silence_ms < 4_000,
        "the pong keeps the connection known alive: longest silence {longest_silence_ms} ms"
    );
    assert!(
        !critical_alerts(&after)
            .iter()
            .any(|a| a.contains("STALE_FEED")),
        "{:?}",
        critical_alerts(&after)
    );
    mock.quiet_market(false);
    // the order still rests where it was, and the desk takes a new entry
    resting_where(&mock, PERP_COIN, "the order still at the best bid", |o| {
        o.px == d("40.01")
    })
    .await;
    start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
}

/// The market data socket stays open and goes silent (the mock keeps the TCP connection and
/// writes nothing more, not even a pong), and a fill happens that the desk cannot see. Nothing
/// trips for the first seconds; past five seconds of silence the watchdog raises `STALE_FEED`,
/// holds the engines and drops the silent connection itself. The new socket alone releases
/// nothing: while the account cannot be read over REST the hold stays and a new entry is refused.
/// Once open orders and account have both been re-read after the reconnect the hold ends, the
/// fill of the gap is applied once, and the engine works again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn silent_open_socket_trips_stale_feed_and_resyncs_over_rest() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    resting_where(&mock, PERP_COIN, "the order at the best bid", |o| {
        o.px == d("40.01")
    })
    .await;
    let calm = desk.state();
    assert_eq!(calm["feed_watchdog"]["state"], "ok", "{calm}");
    assert_eq!(calm["feed_watchdog"]["trips"], 0);
    let (opened_before, open_before, silent_before) = mock.sockets();
    let before = mock.coverage();
    assert!(open_before >= 1 && silent_before == 0);

    // the account cannot be read for now, so the hold can be looked at before it ends
    mock.fail_info("clearinghouseState", None, 503, 100_000);
    let silenced_at = std::time::Instant::now();
    assert_eq!(mock.silence_sockets(), open_before);
    // a fill the silent socket never tells about
    mock.taker(PERP_COIN, false, "40.01", "1");
    assert_eq!(mock.position(PERP_COIN), d("0.4"));

    // three seconds in: the sockets are open and silent, the watchdog has not acted (the fill may
    // be known by now: the desk's periodic REST check of resting orders does not wait for it)
    tokio::time::sleep(Duration::from_millis(3_000)).await;
    let quiet = desk.state();
    assert_eq!(quiet["ws"]["connected"], true, "the socket never closed");
    assert_eq!(quiet["feed_watchdog"]["state"], "ok");
    assert_eq!(mock.sockets(), (opened_before, open_before, open_before));

    // five seconds of silence: STALE_FEED
    let held = desk
        .state_where("STALE_FEED", |s| {
            s["feed_watchdog"]["state"] == "STALE_FEED"
        })
        .await;
    let tripped_after = silenced_at.elapsed();
    assert!(
        tripped_after >= Duration::from_millis(4_900)
            && tripped_after < Duration::from_millis(8_000),
        "tripped {tripped_after:?} after the silence began"
    );
    assert_eq!(
        held["feed_watchdog"]["trips"], 1,
        "{}",
        held["feed_watchdog"]
    );
    assert!(
        critical_alerts(&held)
            .iter()
            .any(|a| a.starts_with(
                "STALE_FEED: the market data connection is open but has said nothing for"
            ) && a.contains("re-reading orders and account over REST")),
        "{:?}",
        critical_alerts(&held)
    );

    // the forced reconnect: the desk dropped every silent socket (trading, wide book, radar) and
    // opened each again
    wait_for("the silent sockets dropped, new ones open", || {
        let (opened, open, silent) = mock.sockets();
        let all = opened >= opened_before + open_before as u64 && open == open_before;
        async move { (all && silent == 0).then_some(()) }
    })
    .await;
    subscribed(&mock, "orderUpdates", "").await;
    let reconnected_after = silenced_at.elapsed();
    assert!(
        reconnected_after < Duration::from_millis(9_000),
        "reconnected {reconnected_after:?} after the silence began, not at the transport's 45 s"
    );

    // connected again, and still held: the open orders were re-read, the account was not
    let waiting = desk
        .state_where("held for the account alone", |s| {
            s["ws"]["connected"] == true
                && s["feed_watchdog"]["state"] == "STALE_FEED"
                && s["feed_watchdog"]["waiting_for"] == json!(["account"])
        })
        .await;
    assert_eq!(waiting["feed_watchdog"]["trips"], 1);
    let refused = desk
        .handle
        .request(ApiRequest::ChaseStart(maker(PERP_COIN, true, 0.5)))
        .await
        .expect_err("no new entry while the feed is held");
    assert!(refused.contains("STALE_FEED"), "{refused}");
    assert_eq!(
        desk.state()["feed_watchdog"]["state"],
        "STALE_FEED",
        "the hold outlives the reconnect until the account answers"
    );

    // the account answers: the hold ends
    let asked_before = mock.coverage();
    mock.heal_info();
    let released = desk
        .state_where("the hold over", |s| {
            s["feed_watchdog"]["state"] == "ok" && s["feed_watchdog"]["last_recovery_ms"].is_u64()
        })
        .await;
    let watchdog = &released["feed_watchdog"];
    assert_eq!(watchdog["trips"], 1, "{watchdog}");
    assert!(watchdog["waiting_for"].is_null(), "{watchdog}");
    assert!(
        number(&watchdog["last_recovery_ms"]) >= 5_000.0,
        "{watchdog}"
    );
    assert!(
        texts_shown(&released).iter().any(|t| t.contains(
            "STALE_FEED over: open orders and account re-read over REST after the reconnect"
        )),
        "{:?}",
        texts_shown(&released)
    );
    // both REST reads did happen after the silence began
    let after = mock.coverage();
    let asked =
        |c: &crate::mock_exchange::Coverage, kind: &str| c.info.get(kind).copied().unwrap_or(0);
    assert!(
        asked(&asked_before, "frontendOpenOrders") > asked(&before, "frontendOpenOrders"),
        "the open orders were read over REST after the reconnect"
    );
    assert!(
        asked(&after, "clearinghouseState") > asked(&asked_before, "clearinghouseState"),
        "the account was read after it could answer"
    );

    // the fill of the gap, once; the rest of the order works and follows the market again
    let back = desk
        .state_where("the gap's fill applied", |s| {
            chase(s, id)["filled_sz"] == "0.4" && shown_position(s, PERP_COIN) == d("0.4")
        })
        .await;
    assert_eq!(number(&back["session"]["fills"]), 1.0);
    resting_where(&mock, PERP_COIN, "the rest working", |o| o.sz == d("0.6")).await;
    mock.quote(PERP_COIN, true, "40.02", "1");
    resting_where(&mock, PERP_COIN, "the engine re-prices again", |o| {
        o.px == d("40.02") && o.sz == d("0.6")
    })
    .await;
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    until("nothing rests", || mock.open_orders() == 0).await;
    assert_eq!(mock.fills().len(), 1);
    assert_eq!(
        desk.state()["feed_watchdog"]["trips"],
        1,
        "one stall, one trip"
    );
    stop(desk).await;
}

/// A live iceberg on the mock exchange: one slice of the visible size rests at its price, a
/// taker through it fills it and the next slice of the same size takes its place as a new
/// order, and CANCEL ALL leaves nothing of it on the book while what it filled stays counted.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_iceberg_refills_and_stops_with_cancel_all() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let params = IcebergParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        px: 40.01,
        total_sz: 1.5,
        display_sz: 0.5,
        variance_pct: 0.0,
        tif: None,
        reduce_only: false,
    };
    desk.handle
        .request(ApiRequest::IcebergStart(params))
        .await
        .unwrap();
    let first = resting_where(&mock, PERP_COIN, "the first slice", |o| {
        o.px == d("40.01") && o.sz == d("0.5")
    })
    .await;
    mock.taker(PERP_COIN, false, "40.01", "50");
    let second = resting_where(&mock, PERP_COIN, "the next slice", |o| {
        o.px == d("40.01") && o.sz == d("0.5") && o.oid != first.oid
    })
    .await;
    desk.state_where("one slice filled", |s| {
        s["icebergs"][0]["filled_sz"] == "0.5" && s["icebergs"][0]["slices_done"] == 1
    })
    .await;
    assert_eq!(mock.open_orders(), 1, "one slice on the book at a time");
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    let stopped = desk
        .state_where("the iceberg stopped", |s| {
            s["icebergs"][0]["state"] == "canceled"
        })
        .await;
    assert_eq!(stopped["icebergs"][0]["filled_sz"], "0.5");
    assert!(
        !mock.orders().iter().any(|o| o.oid == second.oid),
        "nothing of it rests"
    );
    assert_eq!(mock.perp_positions(), [(PERP_COIN.to_string(), d("0.5"))]);
}

/// A live long of 1 reversed on the mock exchange: a reduce-only IOC sells it, then an IOC of the
/// size the exchange reported sold opens the short, and the account ends short 1.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_reverse_turns_a_long_into_a_short() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    resting_where(&mock, PERP_COIN, "the buy at the best bid", |o| {
        o.px == d("40.01")
    })
    .await;
    mock.taker(PERP_COIN, false, "40.01", "50");
    desk.state_where("the long bought", |s| chase(s, id)["outcome"] == "done")
        .await;
    desk.state_where("the long in the account", |s| {
        s["positions"].as_array().is_some_and(|p| {
            p.iter()
                .any(|p| p["coin"] == PERP_COIN && size(&p["szi"]) == d("1"))
        })
    })
    .await;
    let params = ReverseParams {
        coin: PERP_COIN.into(),
        slippage_bps: Some(100.0),
        keep_stop: false,
    };
    desk.handle
        .request(ApiRequest::Reverse(params))
        .await
        .unwrap();
    let done = desk
        .state_where("the reverse done", |s| s["reverses"][0]["state"] == "done")
        .await;
    assert_eq!(done["reverses"][0]["closed_sz"], "1");
    assert_eq!(done["reverses"][0]["opened_sz"], "1");
    assert_eq!(mock.position(PERP_COIN), d("-1"));
    let orders = mock.requests();
    let iocs = orders
        .iter()
        .filter(|r| r.action.to_string().contains("\"Ioc\""))
        .count();
    assert_eq!(iocs, 2, "one close, one open");
}

/// A synchronized spread on the mock exchange: an IOC on each leg goes out in the same step,
/// nothing rests on the book, and the pair opens holding both legs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_synchronized_pair_sends_both_legs_at_once() {
    let (mock, desk) = desk_on(&[HIP3_STANDARD_COIN, PERP_COIN]).await;
    let params = PairParams {
        leg_a: HIP3_STANDARD_COIN.into(),
        leg_b: PERP_COIN.into(),
        long_spread: true,
        usd_per_leg: 100.0,
        beta: 1.7,
        tp_pct: None,
        sl_pct: None,
        hedge_slippage_bps: 50.0,
        offset_ticks: 0,
        max_chase_bps: 100.0,
        slice_usd: None,
        close_mode: None,
        shield_enabled: Some(false),
        funding_guard: None,
        kind: PairKind::Spread,
        entry: hl_engines::pairs_engine::PairEntry::Synchronized,
        hedge: hl_engines::pair_stats::PairHedge::DollarNeutral,
    };
    let id = desk
        .handle
        .request(ApiRequest::PairStart(params))
        .await
        .unwrap()["id"]
        .as_u64()
        .unwrap();
    let open = desk
        .state_where("the pair open", |s| {
            s["pairs"]
                .as_array()
                .is_some_and(|p| p.iter().any(|p| p["id"] == id && p["state"] == "open"))
        })
        .await;
    let card = open["pairs"]
        .as_array()
        .and_then(|p| p.iter().find(|p| p["id"] == id))
        .cloned()
        .unwrap();
    assert_eq!(card["config"]["entry"], "synchronized");
    assert_eq!(
        card["config"]["beta"], 1.0,
        "dollar-neutral ignores the beta given"
    );
    assert!(card["ratio"].is_number(), "{card}");
    let orders: Vec<String> = mock
        .requests()
        .iter()
        .filter(|r| r.kind() == "order")
        .map(|r| r.action.to_string())
        .collect();
    assert!(
        orders.iter().all(|o| !o.contains("\"Alo\"")),
        "nothing passive: {orders:#?}"
    );
    assert!(orders.iter().filter(|o| o.contains("\"Ioc\"")).count() >= 2);
    assert!(mock.position(HIP3_STANDARD_COIN) > Decimal::ZERO);
    assert!(mock.position(PERP_COIN) < Decimal::ZERO);
}

/// The other traders' ETH book made thin: `near` at the best bid, and the next bid 6.5 % lower.
pub(super) fn thin_eth_book(mock: &MockExchange, near: &str) {
    mock.set_book(
        "ETH",
        &[("1999.9", near), ("1870", "5")],
        &[("2000.1", "5")],
    );
}

pub(super) fn flatten_state(state: &Value) -> &Value {
    &state["flatten"]
}

/// FLATTEN ALL, step 1 alone: a position in a book that takes it. CANCEL ALL (epoch, REST check),
/// one closing round inside the 3 % cap, the account read flat, no residual. The times are
/// printed: when the account first showed no position, and how long the REST check took.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_closes_inside_the_cap_and_ends_verified() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    let policy = desk.state();
    assert_eq!(flatten_state(&policy)["mode"], "capped");
    assert_eq!(flatten_state(&policy)["slippage_cap_pct"], 3.0);
    let pressed = mock.requests().len();
    let answer = desk
        .handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .await
        .unwrap();
    assert_eq!(answer["epoch"], 1);
    flat_and_empty(&mock).await;
    let done = desk
        .state_where("the run ended flat and the REST check clean", |s| {
            flatten_state(s)["last"]["state"] == "flat"
                && flatten_state(s)["running"].is_null()
                && s["panic"]["verify"]["state"] == "clean"
        })
        .await;
    let last = &flatten_state(&done)["last"];
    println!("flatten.last = {last}");
    println!("panic.verify = {}", done["panic"]["verify"]);
    assert_eq!(last["reason"], "FLATTEN ALL");
    assert_eq!(last["rounds_sent"], 1, "one closing round was enough");
    assert_eq!(last["residual"], 0);
    assert!(
        last["flat_ms"].as_u64().is_some_and(|ms| ms < 3_000),
        "{last}"
    );
    assert!(flatten_state(&done)["residual"]
        .as_array()
        .unwrap()
        .is_empty());
    assert!(
        done["panic"]["verify"]["check_ms"]
            .as_u64()
            .is_some_and(|ms| ms < 1_500),
        "the REST check is quick: {}",
        done["panic"]["verify"]
    );
    assert_iocs_capped(&mock.requests()[pressed..], 300);
    assert!(
        !critical_alerts(&done)
            .iter()
            .any(|a| a.contains("RESIDUAL")),
        "{:?}",
        critical_alerts(&done)
    );
    stop(desk).await;
}

/// FLATTEN ALL, step 2: a thin book. The best bid takes 0.02 of a 0.05 long and the next bid is
/// 6.5 % lower, beyond the 3 % cap. The desk sells what the cap allows, sells nothing through the
/// cap in its second round (the cap is measured from the price at the first round, not from a book
/// that fell away), reads the account and raises RESIDUAL POSITION REMAINS with the exact size.
/// FORCE FLATTEN (10% CAP) then closes the rest, and the residual is gone from the state.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_in_a_thin_book_reports_the_residual_and_force_closes_it() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    thin_eth_book(&mock, "0.02");
    desk.state_where("the thin book seen", |s| {
        s["flatten"]["running"].is_null() && !mock.requests().is_empty()
    })
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let pressed = mock.requests().len();
    let fills_before = mock.fills().len();
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .await
        .unwrap();
    let left = desk
        .state_where("the residual raised", |s| {
            flatten_state(s)["residual"]
                .as_array()
                .is_some_and(|rows| !rows.is_empty())
                && flatten_state(s)["running"].is_null()
        })
        .await;
    let residual = &flatten_state(&left)["residual"];
    println!("flatten.residual = {residual}");
    println!("flatten.last = {}", flatten_state(&left)["last"]);
    assert_eq!(residual.as_array().unwrap().len(), 1);
    assert_eq!(residual[0]["coin"], "ETH");
    assert_eq!(
        size(&residual[0]["szi"]),
        d("0.03"),
        "exactly what the book left"
    );
    assert_eq!(
        residual[0]["confirmed"], true,
        "read from the account after the last round"
    );
    assert_eq!(flatten_state(&left)["last"]["state"], "residual");
    assert_eq!(
        flatten_state(&left)["last"]["rounds_sent"],
        2,
        "two rounds at the same cap"
    );
    assert_eq!(flatten_state(&left)["residual_cap_pct"], 3.0);
    let alert = critical_alerts(&left)
        .into_iter()
        .find(|a| a.starts_with("RESIDUAL POSITION REMAINS after FLATTEN ALL"))
        .expect("the residual is a critical alert");
    assert!(
        alert.contains("0.03") && alert.contains("FORCE FLATTEN (10% CAP)"),
        "{alert}"
    );
    // the exchange agrees, and nothing was sold through the cap
    assert_eq!(mock.position("ETH"), d("0.03"));
    let fills = mock.fills();
    let sold: Vec<&MockFill> = fills[fills_before..].iter().filter(|f| !f.is_buy).collect();
    assert!(
        matches!(sold.as_slice(), [fill] if fill.sz == d("0.02") && fill.px == d("1999.9")),
        "{sold:?}"
    );
    for request in mock.requests()[pressed..]
        .iter()
        .filter(|r| r.kind() == "order")
    {
        for order in request.action["orders"].as_array().into_iter().flatten() {
            assert!(
                size(&order["p"]) >= d("1939.9"),
                "an order below 3 % from the price at the press: {order}"
            );
        }
    }

    // the person's click: the rest goes at the widest cap
    let forced = desk.handle.request(ApiRequest::FlattenForce).await.unwrap();
    assert_eq!(forced["cap_pct"], 10.0);
    flat_and_empty(&mock).await;
    let flat = desk
        .state_where("the residual gone", |s| {
            flatten_state(s)["residual"]
                .as_array()
                .is_some_and(Vec::is_empty)
                && flatten_state(s)["running"].is_null()
                && flatten_state(s)["last"]["reason"] == "FORCE FLATTEN"
        })
        .await;
    assert_eq!(flatten_state(&flat)["last"]["state"], "flat");
    assert!(shown_position(&flat, "ETH").is_zero());
    let fills = mock.fills();
    let last = fills.last().unwrap();
    assert!(
        !last.is_buy && last.sz == d("0.03") && last.px == d("1870"),
        "{last:?}"
    );
    // nothing is open: a second click is refused, not sent
    let again = desk.handle.request(ApiRequest::FlattenForce).await;
    assert!(again.unwrap_err().contains("no position is open"));
    stop(desk).await;
}

/// The escalating mode on the same thin book: 2 % sells what the best bid takes, 5 % still does
/// not reach the next bid, 10 % does. Three rounds, each sent only after the account was read
/// again, and no residual.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn escalating_flatten_walks_its_three_caps_and_ends_flat() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    let set = desk
        .handle
        .request(ApiRequest::FlattenConfig(Some(
            crate::core::FlattenConfig {
                mode: Some(crate::core::FlattenMode::Escalating),
                slippage_cap_pct: None,
                unwind_spot: None,
            },
        )))
        .await
        .unwrap();
    assert_eq!(set["mode"], "escalating");
    assert_eq!(set["caps_pct"], json!([2.0, 5.0, 10.0]));
    let refused = desk
        .handle
        .request(ApiRequest::FlattenConfig(Some(
            crate::core::FlattenConfig {
                mode: None,
                slippage_cap_pct: Some(25.0),
                unwind_spot: None,
            },
        )))
        .await;
    assert!(refused.unwrap_err().contains("0.1-10 %"));
    thin_eth_book(&mock, "0.02");
    tokio::time::sleep(Duration::from_millis(400)).await;
    let pressed = mock.requests().len();
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .await
        .unwrap();
    flat_and_empty(&mock).await;
    let done = desk
        .state_where("the run ended", |s| {
            flatten_state(s)["running"].is_null() && flatten_state(s)["last"]["state"] == "flat"
        })
        .await;
    println!("flatten.last = {}", flatten_state(&done)["last"]);
    assert_eq!(flatten_state(&done)["last"]["rounds_sent"], 3);
    assert!(flatten_state(&done)["residual"]
        .as_array()
        .unwrap()
        .is_empty());
    let limits: Vec<Decimal> = mock.requests()[pressed..]
        .iter()
        .filter(|r| r.kind() == "order")
        .flat_map(|r| r.action["orders"].as_array().cloned().unwrap_or_default())
        .filter(|o| o["t"]["limit"]["tif"] == "Ioc")
        .map(|o| size(&o["p"]))
        .collect();
    // 2 %, 5 % and 10 % under the 1999.9 of the first round
    assert_eq!(limits.len(), 3, "{limits:?}");
    assert!(
        limits[0] <= d("1960") && limits[0] >= d("1959"),
        "{limits:?}"
    );
    assert!(
        limits[1] <= d("1900") && limits[1] >= d("1899"),
        "{limits:?}"
    );
    assert!(
        limits[2] <= d("1800") && limits[2] >= d("1799"),
        "{limits:?}"
    );
    let fills = mock.fills();
    let last = fills.last().unwrap();
    assert!(
        !last.is_buy && last.sz == d("0.03") && last.px == d("1870"),
        "{last:?}"
    );
    stop(desk).await;
}

/// The account's position on `coin` as the desk shows it: (size, entry price).
fn shown_entry(state: &Value, coin: &str) -> (Decimal, f64) {
    state["positions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|p| p["coin"] == coin)
        .map(|p| (size(&p["szi"]), number(&p["entry_px"])))
        .unwrap_or_default()
}

fn listed_orders(state: &Value) -> Vec<u64> {
    state["orders"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|o| o["oid"].as_u64())
        .collect()
}

/// Cancel against a fill nobody told the desk about. The resting buy is filled in full while the
/// streams say nothing (a frame lost on the way); the desk, still believing the order rests,
/// cancels the task. The exchange refuses the cancel - "Order was never placed, already canceled,
/// or filled" - and the fill is learned late, over REST. In the end the desk holds what the
/// exchange holds: the position and its entry price, no order that is not there, the fill counted
/// once (and still once seconds later, when the periodic reads have come round again).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_refused_for_an_unseen_full_fill_converges_on_the_exchange() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    let order = resting_where(&mock, PERP_COIN, "the order at the best bid", |o| {
        o.px == d("40.01")
    })
    .await;
    desk.state_where("the order in the desk's list", |s| {
        listed_orders(s) == [order.oid]
    })
    .await;
    mock.quiet_market(true);
    mock.taker(PERP_COIN, false, "40.01", "50");
    assert_eq!((mock.position(PERP_COIN), mock.open_orders()), (d("1"), 0));
    let blind = desk.state();
    assert!(
        shown_position(&blind, PERP_COIN).is_zero(),
        "the desk has not heard of the fill"
    );
    assert_eq!(
        listed_orders(&blind),
        [order.oid],
        "it still lists the order"
    );

    let sent = mock.requests().len();
    desk.handle
        .request(ApiRequest::ChaseCancel { id: id as u32 })
        .await
        .unwrap();
    wait_for("the cancel on the exchange", || {
        let asked = mock.requests()[sent..].iter().any(|r| r.kind() == "cancel");
        async move { asked.then_some(()) }
    })
    .await;
    // the streams stay dark for a moment longer: the answer to the cancel is all the desk has
    tokio::time::sleep(Duration::from_millis(300)).await;
    mock.quiet_market(false);

    let known = desk
        .state_where("the position the exchange holds", |s| {
            shown_position(s, PERP_COIN) == d("1") && listed_orders(s).is_empty()
        })
        .await;
    let (szi, entry) = shown_entry(&known, PERP_COIN);
    assert_eq!(szi, d("1"));
    assert!((entry - 40.01).abs() < 1e-9, "entry {entry}");
    let task = desk
        .state_where("the task ended with its fill", |s| {
            chase(s, id)["filled_sz"] == "1" && !chase(s, id)["outcome"].is_null()
        })
        .await;
    println!(
        "task after the refused cancel: outcome {} filled {}",
        chase(&task, id)["outcome"],
        chase(&task, id)["filled_sz"]
    );
    let cancels: Vec<String> = task["exec_log"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["kind"] == "cancel")
        .map(|row| row["result"].as_str().unwrap_or_default().to_string())
        .collect();
    println!("the cancel's answers: {cancels:?}");
    // seconds later nothing has been added: no second copy of the fill, no ghost order
    tokio::time::sleep(Duration::from_millis(6_500)).await;
    let later = desk.state();
    assert_eq!(shown_entry(&later, PERP_COIN).0, d("1"));
    assert!((shown_entry(&later, PERP_COIN).1 - 40.01).abs() < 1e-9);
    assert!(listed_orders(&later).is_empty(), "{:?}", later["orders"]);
    assert_eq!(
        number(&later["session"]["fills"]),
        1.0,
        "the fill counted once"
    );
    assert_eq!(chase(&later, id)["filled_sz"], "1");
    assert_eq!(
        (
            mock.fills().len(),
            mock.open_orders(),
            mock.position(PERP_COIN)
        ),
        (1, 0, d("1"))
    );
    assert_eq!(
        mock.requests()[sent..]
            .iter()
            .filter(|r| r.kind() == "order")
            .count(),
        0,
        "a canceled task places nothing after its cancel was refused"
    );
    stop(desk).await;
}

/// The same race with a partial fill: 0.4 of the order is taken unseen, the cancel of the task
/// is accepted for the 0.6 that still rests, and the 0.4 is learned over REST. Position 0.4 at
/// the fill's price, nothing resting, one fill.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_accepted_beside_an_unseen_partial_fill_converges_on_the_exchange() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let id = start_maker(&desk, maker(PERP_COIN, true, 1.0)).await;
    resting_where(&mock, PERP_COIN, "the order at the best bid", |o| {
        o.px == d("40.01")
    })
    .await;
    mock.quiet_market(true);
    mock.taker(PERP_COIN, false, "40.01", "1");
    assert_eq!(
        mock.position(PERP_COIN),
        d("0.4"),
        "0.4 of the order was taken"
    );
    assert!(shown_position(&desk.state(), PERP_COIN).is_zero());
    desk.handle
        .request(ApiRequest::ChaseCancel { id: id as u32 })
        .await
        .unwrap();
    until("the rest canceled on the exchange", || {
        mock.open_orders() == 0
    })
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    mock.quiet_market(false);
    let known = desk
        .state_where("the partial fill known", |s| {
            shown_position(s, PERP_COIN) == d("0.4")
                && listed_orders(s).is_empty()
                && chase(s, id)["filled_sz"] == "0.4"
        })
        .await;
    assert!((shown_entry(&known, PERP_COIN).1 - 40.01).abs() < 1e-9);
    tokio::time::sleep(Duration::from_millis(6_500)).await;
    let later = desk.state();
    assert_eq!(shown_entry(&later, PERP_COIN).0, d("0.4"));
    assert!(listed_orders(&later).is_empty());
    assert_eq!(
        number(&later["session"]["fills"]),
        1.0,
        "the fill counted once"
    );
    assert_eq!(chase(&later, id)["filled_sz"], "0.4");
    assert_eq!(
        (
            mock.fills().len(),
            mock.open_orders(),
            mock.position(PERP_COIN)
        ),
        (1, 0, d("0.4"))
    );
    stop(desk).await;
}

/// REVERSE with "keep stop" on a market that is running: the long of 1 is closed in three pieces
/// at three prices and the short of 1 is opened in three more. The new size is exactly the size
/// closed, the entry price is the size-weighted price of the opening pieces alone, and the stop
/// follows the new position: one trigger, a buy, for the short's size, the old distance above the
/// new entry - and the long's sell stop is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reverse_keeping_the_stop_through_fragmented_fills() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    long_position(
        &mock,
        &desk,
        ChaseParams {
            exchange_stop: stop_at(2.0),
            ..maker(PERP_COIN, true, 1.0)
        },
        "40.01",
    )
    .await;
    until("the long's stop resting", || mock.open_triggers() == 1).await;
    let old_stop = mock
        .orders()
        .into_iter()
        .find(|o| o.trigger_px.is_some())
        .unwrap();
    assert!(!old_stop.is_buy && old_stop.sz == d("1"), "{old_stop:?}");
    let old_distance = 1.0 - to_f64(old_stop.trigger_px.unwrap()) / 40.01;

    // bids in pieces: the close takes 0.3 + 0.3 + 0.4, the open 0.1 + 0.4 + 0.5
    mock.set_book(
        PERP_COIN,
        &[
            ("40", "0.3"),
            ("39.95", "0.3"),
            ("39.9", "0.5"),
            ("39.85", "0.4"),
            ("39.8", "3"),
        ],
        &[("40.05", "5")],
    );
    desk.state_where("the pieces in the desk's book", |s| {
        s["flatten"]["running"].is_null()
    })
    .await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    let fills_before = mock.fills().len();
    desk.handle
        .request(ApiRequest::Reverse(ReverseParams {
            coin: PERP_COIN.into(),
            slippage_bps: Some(100.0),
            keep_stop: true,
        }))
        .await
        .unwrap();
    let done = desk
        .state_where("the reverse done", |s| s["reverses"][0]["state"] == "done")
        .await;
    assert_eq!(done["reverses"][0]["closed_sz"], "1");
    assert_eq!(done["reverses"][0]["opened_sz"], "1");
    assert_eq!(mock.position(PERP_COIN), d("-1"));

    // the exchange's fills: the first order closed, the second opened
    let fills = mock.fills();
    let pieces: Vec<&MockFill> = fills[fills_before..].iter().collect();
    assert!(pieces.iter().all(|f| !f.is_buy));
    let close_oid = pieces[0].oid;
    let (closing, opening): (Vec<&MockFill>, Vec<&MockFill>) =
        pieces.iter().partition(|f| f.oid == close_oid);
    assert_eq!(closing.len(), 3, "{closing:?}");
    assert_eq!(opening.len(), 3, "{opening:?}");
    assert_eq!(closing.iter().map(|f| f.sz).sum::<Decimal>(), d("1"));
    assert_eq!(opening.iter().map(|f| f.sz).sum::<Decimal>(), d("1"));
    let entry: Decimal = opening.iter().map(|f| f.px * f.sz).sum::<Decimal>();
    // 39.9 x 0.1 + 39.85 x 0.4 + 39.8 x 0.5
    assert_eq!(entry, d("39.83"));

    let short = desk
        .state_where("the short in the account", |s| {
            shown_position(s, PERP_COIN) == d("-1")
        })
        .await;
    let (szi, shown) = shown_entry(&short, PERP_COIN);
    assert_eq!(szi, d("-1"));
    assert!(
        (shown - 39.83).abs() < 1e-6,
        "entry {shown}: the weighted price of the opening pieces, not of all six"
    );

    until("one stop, the short's", || {
        let stops: Vec<MockOrder> = mock
            .orders()
            .into_iter()
            .filter(|o| o.trigger_px.is_some())
            .collect();
        matches!(stops.as_slice(), [stop] if stop.is_buy)
    })
    .await;
    let new_stop = mock
        .orders()
        .into_iter()
        .find(|o| o.trigger_px.is_some())
        .unwrap();
    println!("old stop {old_stop:?}\nnew stop {new_stop:?}");
    assert!(
        new_stop.is_buy && new_stop.reduce_only,
        "a buy that only closes: {new_stop:?}"
    );
    assert_eq!(new_stop.sz, d("1"), "the short's size");
    assert_ne!(new_stop.oid, old_stop.oid);
    let trigger = to_f64(new_stop.trigger_px.unwrap());
    let distance = trigger / 39.83 - 1.0;
    assert!(trigger > 39.83, "above the short's entry");
    assert!(
        (distance - old_distance).abs() < 0.0015,
        "the old distance ({old_distance:.5}) on the new side: {distance:.5}"
    );
    assert_eq!(mock.open_triggers(), 1, "the long's stop is gone");
    stop(desk).await;
}

/// Funding is charged and then the exchange auto-deleverages part of the position. The funding
/// moves the account value and nothing else: size, entry and the position's P&L are the ones of
/// `clearinghouseState`. The ADL takes 0.02 of a 0.05 long with no order of the account behind
/// it: the desk shows 0.03 at the unchanged entry, and the exchange stop is brought down to the
/// size that is left, so it can never sell more than the position.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn funding_charge_then_adl_resizes_the_position_and_its_stop() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(
        &mock,
        &desk,
        ChaseParams {
            exchange_stop: stop_at(2.0),
            ..maker("ETH", true, 0.05)
        },
        "1999.9",
    )
    .await;
    until("the stop resting", || mock.open_triggers() == 1).await;
    let stop_before = mock
        .orders()
        .into_iter()
        .find(|o| o.trigger_px.is_some())
        .unwrap();
    assert_eq!(stop_before.sz, d("0.05"));
    let before = desk
        .state_where("the account read", |s| {
            s["session"]["account_value"].is_number() && shown_position(s, "ETH") == d("0.05")
        })
        .await;
    let entry_before = shown_entry(&before, "ETH").1;

    // funding: the long pays
    mock.set_funding("ETH", "0.0005");
    let cash = mock.perp_usdc();
    let paid = mock.pay_funding();
    assert!(paid > Decimal::ZERO, "a long pays a positive rate: {paid}");
    assert_eq!(mock.perp_usdc(), cash - paid);
    let charged = desk
        .state_where("the charge in the account value", |s| {
            (number(&s["session"]["account_value"]) - to_f64(mock.account_value())).abs() < 1e-6
        })
        .await;
    let (szi, entry) = shown_entry(&charged, "ETH");
    assert_eq!(szi, d("0.05"), "funding changes no size");
    assert!((entry - entry_before).abs() < 1e-9, "and no entry price");
    let position = charged["positions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["coin"] == "ETH")
        .unwrap();
    let mark = number(&position["mark_px"]);
    assert!(
        (number(&position["upnl"]) - (mark - entry) * 0.05).abs() < 1e-6,
        "unrealized P&L is (mark - entry) x size, funding is not in it: {position}"
    );
    assert_eq!(mock.open_triggers(), 1);

    // ADL: 0.02 of the long is taken at the mark
    let fills_before = mock.fills().len();
    mock.adl("ETH", "0.02");
    assert_eq!(mock.position("ETH"), d("0.03"));
    let cut = desk
        .state_where("the position the exchange left", |s| {
            shown_position(s, "ETH") == d("0.03")
        })
        .await;
    assert!(
        (shown_entry(&cut, "ETH").1 - entry_before).abs() < 1e-9,
        "a reduction keeps the entry price"
    );
    assert_eq!(mock.fills().len(), fills_before + 1);
    until("the stop at the size that is left", || {
        let stops: Vec<MockOrder> = mock
            .orders()
            .into_iter()
            .filter(|o| o.trigger_px.is_some())
            .collect();
        matches!(stops.as_slice(), [stop] if stop.sz == d("0.03") && !stop.is_buy)
    })
    .await;
    let stop_after = mock
        .orders()
        .into_iter()
        .find(|o| o.trigger_px.is_some())
        .unwrap();
    println!("stop before {stop_before:?}\nstop after  {stop_after:?}");
    assert_eq!(
        stop_after.trigger_px, stop_before.trigger_px,
        "the same level"
    );
    assert!(stop_after.reduce_only);
    let settled = desk
        .state_where("the account value after the ADL", |s| {
            (number(&s["session"]["account_value"]) - to_f64(mock.account_value())).abs() < 1e-6
                && shown_position(s, "ETH") == d("0.03")
        })
        .await;
    let position = settled["positions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["coin"] == "ETH")
        .unwrap();
    assert!(
        (number(&position["upnl"]) - (number(&position["mark_px"]) - entry_before) * 0.03).abs()
            < 1e-6,
        "{position}"
    );
    stop(desk).await;
}

/// An order at market the exchange fills in part (a thin book here, too little margin on LIVE, 25.12: 0.0011 of 0.0088):
/// the log has both sizes, and a person is told that the rest was cancelled. One filled whole says nothing of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_entry_filled_in_part_says_how_much_of_how_much() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    mock.set_book(
        "ETH",
        &[("1999.9", "5")],
        &[("2000.1", "0.02"), ("2200", "5")],
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    let buy = |size: f64| {
        let body = json!({ "coin": "ETH", "is_buy": true, "size": size });
        desk.handle.request(ApiRequest::MarketOrder(
            serde_json::from_value(body).unwrap(),
        ))
    };
    let part = |s: &Value| {
        s["alerts"].as_array().map_or(0, |all| {
            all.iter()
                .filter(|a| {
                    a["message"].as_str().is_some_and(|m| {
                        m.starts_with(
                            "ETH: BUY filled in part, 0.02 ETH of 0.05 ETH. The rest was cancelled",
                        )
                    })
                })
                .count()
        })
    };
    buy(0.01).await.unwrap();
    desk.state_where("the whole of the first", |s| {
        s["exec_log"].to_string().contains("filled 0.01 @ 2000.1")
    })
    .await;
    assert_eq!(part(&desk.state()), 0);
    mock.set_book(
        "ETH",
        &[("1999.9", "5")],
        &[("2000.1", "0.02"), ("2200", "5")],
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    buy(0.05).await.unwrap();
    let told = desk.state_where("the words", |s| part(s) == 1).await;
    assert!(told["exec_log"]
        .to_string()
        .contains("filled 0.02 of 0.05 @ 2000.1"));
    stop(desk).await;
}

/// Every fill of a ladder is pushed twice: it counts once, and the take-profit is the size that
/// filled, not twice of it (the ladder itself does not tell fills apart: the desk does, by their
/// trade ids).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_ladder_counts_a_fill_pushed_twice_once() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    mock.duplicate_fills(true);
    let params = LadderParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        total_usd: 200.0,
        orders: 2,
        start_bps: 10.0,
        end_bps: 40.0,
        start_px: None,
        end_px: None,
        profile: Profile::Flat,
        skew: 3.0,
        tp_bps: Some(100.0),
        exchange_stop: None,
        max_total_usd: None,
        risk_usd: None,
        limit: false,
    };
    desk.handle
        .request(ApiRequest::LadderStart(params))
        .await
        .expect("the ladder starts");
    until("both levels resting", || {
        resting(&mock, PERP_COIN).len() == 2
    })
    .await;
    let top = resting(&mock, PERP_COIN)
        .into_iter()
        .max_by_key(|o| o.px)
        .unwrap();
    // sells through the book down to the top level and all of it
    mock.taker(PERP_COIN, false, &top.px.to_string(), "1000");
    let filled = top.sz.normalize().to_string();
    let take_profits = || -> Vec<Decimal> {
        resting(&mock, PERP_COIN)
            .into_iter()
            .filter(|o| !o.is_buy)
            .map(|o| o.sz)
            .collect()
    };
    until("its take-profit", || !take_profits().is_empty()).await;
    // the second copy has had its time
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(take_profits(), [top.sz]);
    let state = desk.state();
    assert_eq!(
        state["ladders"][0]["filled_sz"], filled,
        "{}",
        state["ladders"]
    );
    assert_eq!(number(&state["session"]["fills"]), 1.0);
    stop(desk).await;
}
