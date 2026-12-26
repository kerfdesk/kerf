// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.2.0 tests: the desk in LIVE mode against the mock exchange.
//!
//! * FLATTEN ALL and spot. Spot held outside a pair is never sold, also beside a perp short it
//!   happens to hedge. The spot leg of a Cash & Carry pair is sold whole, in one order, once the
//!   cancel of the resting sells that held its tokens is confirmed (by the order stream, or by
//!   the exchange's own answer to the cancel), and an `Insufficient spot balance` answer is a
//!   short wait, not a failed attempt.
//! * The exchange's price corridor. An IOC priced outside it is refused whole; the desk prices
//!   every IOC inside it, so a close in a flash crash fills at the first attempt, and a refusal
//!   for the corridor (narrower than the desk knew) is answered with the same order, narrower.
//! * An exit caught by a stall. A Chase + IOC whose market data stalls with the position open is
//!   said at once (`state.stuck_exits`, a critical alert) and finished when the feed is back.
//! * The weight of the address. What the meter reads is what Hyperliquid's table charges for the
//!   requests the exchange received, a press of the kill switch after the first costs little, and
//!   a request is gone from the meter sixty seconds after it left.

use super::mock_chaos_tests::{
    critical_alerts, d, desk_on, flatten_state, long_position, maker, open_carry, ready,
    resting_where, shown_position, start_maker, stop, until,
};
use super::mock_exchange_tests::{pair, LiveDesk};
use super::*;
use crate::mock_exchange::{MockExchange, MockRequest, BASE_TOKEN, PERP_COIN, SPOT_COIN};
use std::collections::BTreeMap;

/// The orders on a spot market among `requests` (a spot asset is 10000 + the pair's index), each
/// with the place of its request among them.
fn spot_orders(requests: &[MockRequest]) -> Vec<(usize, Value)> {
    requests
        .iter()
        .enumerate()
        .filter(|(_, r)| r.kind() == "order")
        .flat_map(|(at, r)| {
            r.action["orders"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(move |o| (at, o))
        })
        .filter(|(_, o)| {
            o["a"]
                .as_u64()
                .is_some_and(|a| (10_000..100_000).contains(&a))
        })
        .collect()
}

/// How many answers of the exchange said the balance was short.
fn balance_refusals(requests: &[MockRequest]) -> usize {
    requests
        .iter()
        .filter(|r| r.answer.to_string().contains("Insufficient spot balance"))
        .count()
}

fn run_over(state: &Value) -> bool {
    flatten_state(state)["running"].is_null() && !flatten_state(state)["last"].is_null()
}

/// Spot and a perp short with NO pair behind them: a carry from before a restart (pairs are not
/// resumed) - which no desk can tell from an investment held beside a scalped short. FLATTEN ALL
/// with the saved default (`Unwind spot carry legs` on) buys the short back and sends not one
/// order to the spot market; the plan said so before the press, the answer counts the spot as
/// unhedged and the alert names it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_leaves_spot_held_outside_a_pair_on_the_exchange() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    // the same agent key for the desk after the restart
    let again = Wallet::from_hex(&agent.expose_private_key_hex()).unwrap();
    let first = LiveDesk::start(&mock, user, agent);
    ready(&mock, &first, &[SPOT_COIN, PERP_COIN]).await;
    open_carry(&mock, &first).await;
    stop(first).await;
    let held = mock.spot_total(BASE_TOKEN);
    assert!(held > d("2.4"), "{held}");
    assert_eq!(mock.position(PERP_COIN), d("-2.5"));

    // the desk restarted: the same account, no pair
    let desk = LiveDesk::start(&mock, user, again);
    ready(&mock, &desk, &[SPOT_COIN, PERP_COIN]).await;
    let up = desk
        .state_where("the short, the spot and the plan read", |s| {
            shown_position(s, PERP_COIN) == d("-2.5")
                && flatten_state(s)["spot_plan"]["unhedged"]
                    .as_array()
                    .is_some_and(|u| u.len() == 1)
        })
        .await;
    assert!(
        up["pairs"].as_array().is_none_or(|p| p.is_empty()),
        "no pair after the restart: {}",
        up["pairs"]
    );
    let plan = &flatten_state(&up)["spot_plan"];
    assert_eq!(plan["carry_legs"], json!([]), "{plan}");
    assert_eq!(plan["unhedged"][0]["coin"], "HYPE/USDC", "{plan}");
    assert_eq!(plan["unhedged"][0]["sz"], "2.49", "{plan}");
    assert_eq!(plan["unhedged"][0]["perp"], PERP_COIN, "{plan}");
    assert_eq!(plan["unhedged"][0]["pair_id"], Value::Null, "{plan}");
    assert_eq!(flatten_state(&up)["unwind_spot"], true, "on by default");

    let pressed = mock.requests().len();
    let answer = desk
        .handle
        .request(ApiRequest::FlattenAll { sell_spot: None })
        .await
        .unwrap();
    assert_eq!(answer["pairs_closing"], 0, "{answer}");
    assert_eq!(answer["spot_unwinding"], 0, "{answer}");
    assert_eq!(answer["spot_unhedged"], 1, "{answer}");
    until("the short bought back", || {
        mock.position(PERP_COIN).is_zero()
    })
    .await;
    let done = desk.state_where("the run over", run_over).await;
    let last = &flatten_state(&done)["last"];
    assert_eq!(last["state"], "flat", "{last}");
    let said = critical_alerts(&done);
    assert!(
        said.iter().any(|a| a
            .contains("Spot not in a KERF pair is never sold: HYPE/USDC 2.49 stays; closing its perp short leaves it unhedged")),
        "{said:?}"
    );
    assert!(
        !said.iter().any(|a| a.contains("RESIDUAL")),
        "tokens are no position: {said:?}"
    );
    // ...and seconds later, when every sweep and re-check has come round: still not one order on
    // the spot market, and every token where it was
    tokio::time::sleep(Duration::from_millis(3_000)).await;
    let requests = mock.requests();
    let sold = spot_orders(&requests[pressed..]);
    assert!(sold.is_empty(), "spot outside a pair was sold: {sold:?}");
    assert_eq!(mock.spot_total(BASE_TOKEN), held, "not one token is gone");
    // nothing is hedged any more
    let later = desk.state();
    assert_eq!(
        flatten_state(&later)["spot_plan"],
        json!({ "carry_legs": [], "unhedged": [] })
    );
    // FORCE FLATTEN has nothing of it to sell either
    assert!(desk.handle.request(ApiRequest::FlattenForce).await.is_err());
    assert_eq!(mock.spot_total(BASE_TOKEN), held);
    stop(desk).await;
}

/// A Cash & Carry pair whose spot is partly held by a resting sell of the same account (sent from
/// another client). FLATTEN ALL cancels that order and unwinds the pair: the spot leg is sold
/// WHOLE in one IOC, sent only once the cancel is confirmed, and the exchange never has to refuse
/// a sell for the balance. `stream_silent`: the order stream says nothing and every answer comes
/// late, so the only confirmation is the exchange's own answer to the cancel - the sell does not
/// go before it. (Before v1.2.0 the part the desk counted free went at once and the rest later.)
async fn carry_leg_behind_a_resting_sell(stream_silent: bool) {
    const ANSWER_MS: u64 = 700;
    let (mock, desk) = desk_on(&[SPOT_COIN, PERP_COIN]).await;
    let id = open_carry(&mock, &desk).await;
    let held = mock.spot_total(BASE_TOKEN);
    assert!(held > d("2.4") && held < d("2.5"), "{held}");
    // 1 HYPE of the leg offered far above the market: the exchange holds that token for it
    mock.resting_from_elsewhere(SPOT_COIN, false, "44", "1");
    desk.state_where("the resting sell listed", |s| {
        s["orders"].as_array().is_some_and(|orders| {
            orders
                .iter()
                .any(|o| o["coin"] == SPOT_COIN && o["is_buy"] == false)
        })
    })
    .await;
    if stream_silent {
        mock.drop_order_updates(true);
        mock.delay_answers(ANSWER_MS);
    }
    let plan = flatten_state(&desk.state())["spot_plan"].clone();
    assert_eq!(plan["carry_legs"].as_array().unwrap().len(), 1, "{plan}");
    assert_eq!(plan["carry_legs"][0]["pair_id"], id, "{plan}");
    assert_eq!(plan["unhedged"], json!([]), "{plan}");

    let pressed = mock.requests().len();
    let answer = desk
        .handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .await
        .unwrap();
    assert_eq!(answer["pairs_closing"], 1, "{answer}");
    assert_eq!(answer["spot_unwinding"], 1, "{answer}");
    assert_eq!(answer["spot_unhedged"], 0, "{answer}");
    until("neither leg left on the exchange", || {
        mock.position(PERP_COIN).is_zero() && mock.spot_total(BASE_TOKEN) < d("0.05")
    })
    .await;
    let done = desk
        .state_where("the pair closed and the run over", |s| {
            pair(s, id)["state"] == "closed" && run_over(s)
        })
        .await;
    mock.delay_answers(0);
    let requests = mock.requests();
    let after = &requests[pressed..];
    let cancel = after
        .iter()
        .position(|r| r.kind() == "cancel" || r.kind() == "cancelByCloid")
        .expect("the resting sell is canceled");
    let sold = spot_orders(after);
    assert_eq!(sold.len(), 1, "the whole leg in ONE sell: {sold:?}");
    let (at, order) = &sold[0];
    assert!(
        *at > cancel,
        "the cancel reached the exchange before the sell ({cancel} then {at})"
    );
    assert_eq!(order["b"], false);
    assert_eq!(order["r"], false, "spot has no reduce-only");
    assert_eq!(order["t"]["limit"]["tif"], "Ioc");
    let size = d(order["s"].as_str().unwrap());
    assert!(
        size <= held && held - size < d("0.01"),
        "the whole leg down to the lot: sold {size} of {held}"
    );
    if stream_silent {
        // nothing but the cancel's own answer could confirm it, ANSWER_MS after it arrived
        let waited = after[*at].time.saturating_sub(after[cancel].time);
        assert!(
            waited >= ANSWER_MS,
            "the sell went {waited} ms after the cancel arrived, before its answer"
        );
    }
    assert_eq!(
        balance_refusals(after),
        0,
        "the exchange refused a sell for the balance"
    );
    assert_eq!(mock.open_orders(), 0, "nothing rests");
    let said = critical_alerts(&done);
    assert!(
        !said
            .iter()
            .any(|a| a.contains("could not close") || a.contains("RESIDUAL")),
        "{said:?}"
    );
    assert_eq!(flatten_state(&done)["last"]["state"], "flat");
    stop(desk).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_carry_leg_behind_a_resting_spot_sell_is_sold_whole_after_the_cancel() {
    carry_leg_behind_a_resting_sell(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_carry_leg_waits_for_the_answer_of_the_cancel_when_the_stream_is_silent() {
    carry_leg_behind_a_resting_sell(true).await;
}

/// The exchange refuses the sell of a carry's spot leg for the balance although the desk counted
/// the tokens free (a cancel it had not applied yet, a balance a moment behind). That is a short
/// wait, not a failed attempt: the same sell goes again - the same size at the same price, no
/// attempt used up - the balance is read meanwhile, and the pair closes clean.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_insufficient_spot_balance_answer_is_a_short_wait_not_a_failed_close() {
    let (mock, desk) = desk_on(&[SPOT_COIN, PERP_COIN]).await;
    let id = open_carry(&mock, &desk).await;
    let reads = |mock: &MockExchange| {
        mock.coverage()
            .info
            .get("spotClearinghouseState")
            .copied()
            .unwrap_or(0)
    };
    let read_before = reads(&mock);
    mock.refuse(
        SPOT_COIN,
        Some("Ioc"),
        "Insufficient spot balance asset=11035",
        2,
    );
    let pressed = mock.requests().len();
    desk.handle
        .request(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .await
        .unwrap();
    until("neither leg left on the exchange", || {
        mock.position(PERP_COIN).is_zero() && mock.spot_total(BASE_TOKEN) < d("0.05")
    })
    .await;
    let done = desk
        .state_where("the pair closed and the run over", |s| {
            pair(s, id)["state"] == "closed" && run_over(s)
        })
        .await;
    let requests = mock.requests();
    let after = &requests[pressed..];
    assert_eq!(balance_refusals(after), 2, "the two refusals asked for");
    let sold = spot_orders(after);
    assert_eq!(sold.len(), 3, "refused twice, then taken: {sold:?}");
    for (_, order) in &sold {
        assert_eq!(order["s"], sold[0].1["s"], "the same size: {sold:?}");
        assert_eq!(
            order["p"], sold[0].1["p"],
            "no attempt was used up, so the price is not widened: {sold:?}"
        );
    }
    let log: Vec<String> = pair(&done, id)["events"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|e| e["text"].as_str().map(String::from))
        .collect();
    assert_eq!(
        log.iter()
            .filter(|t| t.contains("had not freed the tokens"))
            .count(),
        2,
        "{log:?}"
    );
    assert!(
        !log.iter().any(|t| t.contains("not filled")),
        "a refusal for the balance is no failed attempt: {log:?}"
    );
    assert!(
        reads(&mock) > read_before,
        "the balance was read again after the refusal"
    );
    let said = critical_alerts(&done);
    assert!(
        !said
            .iter()
            .any(|a| a.contains("could not close") || a.contains("RESIDUAL")),
        "{said:?}"
    );
    stop(desk).await;
}

// ---- 1.3: the exchange's price corridor ----

/// The orders of one market among `requests`, as they arrived: (the order on the wire, the
/// answer of its request, whether the request carried a builder code).
fn orders_of(requests: &[MockRequest], asset: u64) -> Vec<(Value, Value, bool)> {
    requests
        .iter()
        .filter(|r| r.kind() == "order")
        .flat_map(|r| {
            let builder = r.action.get("builder").is_some_and(|b| !b.is_null());
            r.action["orders"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(move |o| (o, r.answer.clone(), builder))
        })
        .filter(|(o, _, _)| o["a"].as_u64() == Some(asset))
        .collect()
}

fn corridor_refusals(requests: &[MockRequest]) -> usize {
    requests
        .iter()
        .filter(|r| {
            let answer = r.answer.to_string();
            answer.contains("away from the reference price")
                || answer.contains("too far from oracle")
        })
        .count()
}

/// A long of 0.05 ETH on a LIVE desk; then the book is torn off the oracle (which stays at 2000):
/// `bid` / `ask` are the only quotes left. Answers once the desk has read the new book.
async fn long_in_a_torn_book(
    band: &str,
    numbered: bool,
    bid: &str,
    ask: &str,
) -> (MockExchange, LiveDesk) {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    mock.price_band(Some(band), numbered);
    assert_eq!(mock.oracle("ETH"), d("2000"));
    mock.set_book("ETH", &[(bid, "1")], &[(ask, "1")]);
    let near = (d(bid) + d(ask)) / Decimal::TWO;
    desk.state_where("the torn book read", |s| {
        s["positions"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|p| p["coin"] == "ETH")
            .and_then(|p| p["mark_px"].as_f64())
            .is_some_and(|mark| (mark - to_f64(near)).abs() < 1.0)
    })
    .await;
    assert_eq!(mock.oracle("ETH"), d("2000"), "the oracle did not follow");
    (mock, desk)
}

async fn flattened(mock: &MockExchange, desk: &LiveDesk) -> Value {
    desk.handle
        .request(ApiRequest::FlattenAll { sell_spot: None })
        .await
        .unwrap();
    until("the long closed on the exchange", || {
        mock.position("ETH").is_zero()
    })
    .await;
    desk.state_where("the run over", run_over).await
}

/// A flash crash tears the book off the oracle: the only bid is 79.5 % under it. FLATTEN ALL's
/// IOC, priced 3 % under that bid, would be 80.1 % from the oracle - outside Hyperliquid's 80 %
/// corridor, refused whole. The desk prices it at the edge it keeps inside the corridor instead
/// (the oracle taken 1 % against the order: 404), the bid is still inside, and the position is
/// closed by the FIRST order: reduce-only, no builder code, not one refusal.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_close_priced_outside_the_corridor_is_clamped_and_fills_at_the_first_attempt() {
    let (mock, desk) = long_in_a_torn_book("80", true, "410", "415").await;
    let pressed = mock.requests().len();
    let done = flattened(&mock, &desk).await;
    let requests = mock.requests();
    let after = &requests[pressed..];
    let sent = orders_of(after, mock.asset("ETH"));
    assert_eq!(sent.len(), 1, "closed by the first order: {sent:?}");
    let (order, answer, builder) = &sent[0];
    assert_eq!(d(order["p"].as_str().unwrap()), d("404"), "{order}");
    assert_eq!(order["b"], false);
    assert_eq!(order["r"], true, "reduce-only as it was");
    assert_eq!(order["t"]["limit"]["tif"], "Ioc");
    assert!(!builder, "an emergency close carries no builder code");
    assert!(answer.to_string().contains("filled"), "{answer}");
    assert_eq!(corridor_refusals(after), 0, "nothing was refused");
    let fill = mock.fills().into_iter().next_back().unwrap();
    assert_eq!((fill.px, fill.sz), (d("410"), d("0.05")), "at the bid");
    let last = &flatten_state(&done)["last"];
    assert_eq!(last["state"], "flat", "{last}");
    assert_eq!(last["rounds_sent"], 1, "{last}");
    let corridor = &done["price_corridor"];
    assert_eq!(corridor["band_pct"], 80.0, "{corridor}");
    assert!(corridor["clamped"].as_u64().unwrap() >= 1, "{corridor}");
    assert_eq!(corridor["resent"], 0, "{corridor}");
    assert_eq!(corridor["narrowed"], json!([]), "{corridor}");
    let said: Vec<String> = done["alerts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| a["message"].as_str().map(String::from))
        .collect();
    assert!(
        said.iter().any(
            |a| a.contains("397.7 is outside Hyperliquid's price corridor")
                && a.contains("sent at 404")
        ),
        "{said:?}"
    );
    let log: Vec<String> = done["exec_log"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|e| e["detail"].as_str().map(String::from))
        .collect();
    assert!(
        log.iter().any(|d| d.contains("@ 404")
            && d.contains("(asked 397.7: outside the exchange's price corridor)")),
        "{log:?}"
    );
    stop(desk).await;
}

/// The same on the way up: a short in a book torn 76 % ABOVE the oracle. The buy-back, 3 % over
/// the only ask, would be 81.5 % from the oracle; it goes out at 3564 (the oracle taken 1 % against
/// the order) and takes the ask.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_buy_back_priced_outside_the_corridor_is_clamped_too() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    // sold through to a short of 0.05 by an order from another client
    mock.order_from_elsewhere("ETH", false, "1900", "0.1");
    desk.state_where("the short", |s| shown_position(s, "ETH") == d("-0.05"))
        .await;
    mock.price_band(Some("80"), true);
    mock.set_book("ETH", &[("3510", "1")], &[("3525", "1")]);
    desk.state_where("the torn book read", |s| {
        s["positions"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|p| p["coin"] == "ETH")
            .and_then(|p| p["mark_px"].as_f64())
            .is_some_and(|mark| (mark - 3517.5).abs() < 1.0)
    })
    .await;
    let pressed = mock.requests().len();
    let done = flattened(&mock, &desk).await;
    let requests = mock.requests();
    let sent = orders_of(&requests[pressed..], mock.asset("ETH"));
    assert_eq!(sent.len(), 1, "closed by the first order: {sent:?}");
    let (order, _, builder) = &sent[0];
    // 3 % over the ask would be 3630.8, outside the corridor's 3600
    assert_eq!(d(order["p"].as_str().unwrap()), d("3564"), "{order}");
    assert_eq!(
        (order["b"].clone(), order["r"].clone()),
        (json!(true), json!(true))
    );
    assert!(!builder);
    assert_eq!(corridor_refusals(&requests[pressed..]), 0);
    assert_eq!(flatten_state(&done)["last"]["state"], "flat");
    stop(desk).await;
}

/// The corridor is narrower than the desk knows (here the exchange says 50 %). The first close,
/// 3 % under a bid 49 % under the oracle, is refused with the exchange's numbered sentence. The
/// desk does not stop on the refusal: it takes the number, prices the SAME order inside it (1010:
/// the oracle taken 1 % against the order) and sends it again at once - one round of FLATTEN ALL,
/// no failure for the owner of the order, the position closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_corridor_refusal_narrows_the_price_and_the_same_close_goes_again() {
    let (mock, desk) = long_in_a_torn_book("50", true, "1020", "1030").await;
    let pressed = mock.requests().len();
    let done = flattened(&mock, &desk).await;
    let requests = mock.requests();
    let after = &requests[pressed..];
    let sent = orders_of(after, mock.asset("ETH"));
    assert_eq!(sent.len(), 2, "refused once, then taken: {sent:?}");
    assert_eq!(
        d(sent[0].0["p"].as_str().unwrap()),
        d("989.4"),
        "3 % under the bid"
    );
    assert!(
        sent[0]
            .1
            .to_string()
            .contains("Order price cannot be more than 50% away from the reference price"),
        "{}",
        sent[0].1
    );
    assert_eq!(
        d(sent[1].0["p"].as_str().unwrap()),
        d("1010"),
        "{:?}",
        sent[1]
    );
    assert!(sent[1].1.to_string().contains("filled"), "{}", sent[1].1);
    for (order, _, builder) in &sent {
        assert_eq!(order["s"], sent[0].0["s"], "the same size");
        assert_eq!(order["c"], sent[0].0["c"], "the same order");
        assert_eq!(order["r"], true, "reduce-only");
        assert!(!builder, "no builder code");
    }
    assert_eq!(corridor_refusals(after), 1);
    let last = &flatten_state(&done)["last"];
    assert_eq!(last["state"], "flat", "{last}");
    assert_eq!(last["rounds_sent"], 1, "the resend is no new round: {last}");
    let corridor = &done["price_corridor"];
    assert_eq!(corridor["resent"], 1, "{corridor}");
    assert_eq!(
        corridor["narrowed"],
        json!([{ "coin": "ETH", "band_pct": 50.0, "at_oracle": false }]),
        "{corridor}"
    );
    let said = critical_alerts(&done);
    assert!(
        !said.iter().any(|a| a.contains("still refuses")
            || a.contains("RESIDUAL")
            || a.contains("not accepted")),
        "{said:?}"
    );
    // the exchange's number is kept: the next close is priced inside it at once
    long_again(&mock, &desk).await;
    mock.set_book("ETH", &[("1020", "1")], &[("1030", "1")]);
    tokio::time::sleep(Duration::from_millis(400)).await;
    let pressed = mock.requests().len();
    flattened(&mock, &desk).await;
    let requests = mock.requests();
    let again = orders_of(&requests[pressed..], mock.asset("ETH"));
    assert_eq!(again.len(), 1, "{again:?}");
    assert_eq!(d(again[0].0["p"].as_str().unwrap()), d("1010"));
    assert_eq!(corridor_refusals(&requests[pressed..]), 0);
    stop(desk).await;
}

/// A long of 0.05 ETH again, bought by an order from another client at the ask.
async fn long_again(mock: &MockExchange, desk: &LiveDesk) {
    mock.set_book("ETH", &[("1999.9", "1")], &[("2000.1", "1")]);
    mock.price_band(None, true);
    mock.order_from_elsewhere("ETH", true, "2001", "0.05");
    desk.state_where("the long again", |s| shown_position(s, "ETH") == d("0.05"))
        .await;
    mock.price_band(Some("50"), true);
}

/// A refusal that names no limit ("Order price too far from oracle"; the exchange's rule here is
/// 24 %). The desk knows only the price that was refused, so it steps a little inside that
/// distance - and when such a step would price the sell above the only bid, where nothing can
/// fill, it tries the bid itself. Refused at 1484.1 and at 1514.6, taken at the bid 1530.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refusal_without_a_number_is_narrowed_toward_the_touch() {
    let (mock, desk) = long_in_a_torn_book("24", false, "1530", "1540").await;
    let pressed = mock.requests().len();
    let done = flattened(&mock, &desk).await;
    let requests = mock.requests();
    let after = &requests[pressed..];
    let sent = orders_of(after, mock.asset("ETH"));
    let prices: Vec<Decimal> = sent
        .iter()
        .map(|(o, _, _)| d(o["p"].as_str().unwrap()))
        .collect();
    assert_eq!(
        prices,
        vec![d("1484.1"), d("1514.6"), d("1530")],
        "{sent:?}"
    );
    assert_eq!(corridor_refusals(after), 2);
    assert!(sent[2].1.to_string().contains("filled"), "{}", sent[2].1);
    assert!(sent
        .iter()
        .all(|(o, _, builder)| o["r"] == true && !builder));
    let last = &flatten_state(&done)["last"];
    assert_eq!(last["state"], "flat", "{last}");
    assert_eq!(last["rounds_sent"], 1, "{last}");
    assert_eq!(done["price_corridor"]["resent"], 2);
    stop(desk).await;
}

// ---- 1.4: the weight of the address ----

/// What Hyperliquid's documentation charges for the requests the exchange received, written out
/// here on its own from the requests as they arrived and the length of their answers: (the sum,
/// and per kind of request how many there were and what they weighed).
fn documented_weight(mock: &MockExchange) -> (u32, BTreeMap<String, (u32, u32)>) {
    let mut by_kind: BTreeMap<String, (u32, u32)> = BTreeMap::new();
    for read in mock.info_requests() {
        let base = match read.kind() {
            "l2Book"
            | "allMids"
            | "clearinghouseState"
            | "orderStatus"
            | "spotClearinghouseState"
            | "exchangeStatus" => 2,
            "userRole" => 60,
            _ => 20,
        };
        let per = match read.kind() {
            "recentTrades" | "historicalOrders" | "userFills" | "userFillsByTime"
            | "fundingHistory" | "userFunding" => 20,
            "candleSnapshot" => 60,
            _ => usize::MAX,
        };
        let extra = read.rows.map_or(0, |rows| rows / per) as u32;
        let entry = by_kind.entry(read.kind().to_string()).or_default();
        entry.0 += 1;
        entry.1 += base + extra;
    }
    for action in mock.requests() {
        let batch = ["orders", "cancels", "modifies"]
            .iter()
            .filter_map(|key| action.action[*key].as_array().map(Vec::len))
            .max()
            .unwrap_or(0);
        let entry = by_kind
            .entry(format!("exchange: {}", action.kind()))
            .or_default();
        entry.0 += 1;
        entry.1 += 1 + (batch / 40) as u32;
    }
    (by_kind.values().map(|(_, weight)| weight).sum(), by_kind)
}

/// The dexes the reads of `kind` asked for, from the `from`-th read on.
fn dexes_asked(mock: &MockExchange, kind: &str, from: usize) -> Vec<String> {
    mock.info_requests()[from..]
        .iter()
        .filter(|read| read.kind() == kind)
        .map(|read| read.request["dex"].as_str().unwrap_or_default().to_string())
        .collect()
}

/// The verdict of the kill switch's REST check for the press made after `since`.
async fn sweep_verdict(desk: &LiveDesk, since: u64) -> Value {
    desk.state_where("the REST check of the press", |s| {
        s["panic"]["verify"]["started_ms"]
            .as_u64()
            .is_some_and(|at| at >= since)
            && s["panic"]["verify"]["state"] == "clean"
    })
    .await["panic"]["verify"]
        .clone()
}

/// The live session's series on one account: a position and a resting order, CANCEL ALL; the
/// position closed with FLATTEN ALL; opened and flattened twice more. The meter of the address
/// reads exactly what Hyperliquid's table charges for the requests the exchange received -
/// nothing counted twice, nothing missed - the three later presses cost a fraction of the first
/// (their REST check asks only the dex the account is on), and sixty seconds after a request
/// left, it is gone from the meter: to the millisecond, request by request.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_weight_of_a_cancel_all_and_flatten_all_series_is_what_was_sent() {
    use hl_core::client::ip_weight;
    let began = hl_core::now_ms();
    let (mock, desk) = desk_on(&["ETH"]).await;
    let host = mock.api_url.clone();
    let (at_start, _) = documented_weight(&mock);

    // press 1: CANCEL ALL over a long and a resting buy
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    let resting = start_maker(&desk, maker("ETH", true, 0.05)).await;
    resting_where(&mock, "ETH", "the second buy resting", |o| {
        o.sz == d("0.05")
    })
    .await;
    let (before_1, reads_1) = (documented_weight(&mock).0, mock.info_requests().len());
    let pressed = hl_core::now_ms();
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    let first = sweep_verdict(&desk, pressed).await;
    until("the resting buy canceled", || mock.open_orders() == 0).await;
    let after_1 = documented_weight(&mock).0;
    let looked_1 = dexes_asked(&mock, "frontendOpenOrders", reads_1);
    println!(
        "press 1 (CANCEL ALL): weight {} -> {}, looked at {looked_1:?}, verdict {first}",
        before_1, after_1
    );
    let _ = resting;

    // presses 2..4: FLATTEN ALL, the position opened again in between
    let mut later = Vec::new();
    for press in 2..=4 {
        if press > 2 {
            mock.order_from_elsewhere("ETH", true, "2001", "0.05");
            desk.state_where("the long again", |s| shown_position(s, "ETH") == d("0.05"))
                .await;
        }
        let (before, reads) = (documented_weight(&mock).0, mock.info_requests().len());
        let pressed = hl_core::now_ms();
        let done = flattened(&mock, &desk).await;
        assert_eq!(
            flatten_state(&done)["last"]["state"],
            "flat",
            "press {press}"
        );
        let verdict = sweep_verdict(&desk, pressed).await;
        let after = documented_weight(&mock).0;
        let looked = dexes_asked(&mock, "frontendOpenOrders", reads);
        println!("press {press} (FLATTEN ALL): weight {before} -> {after}, looked at {looked:?}, verdict {verdict}");
        later.push((after - before, looked, verdict));
    }
    let state = desk.state();
    println!("rest_polls = {}", state["rest_polls"]);
    println!("ip_429 = {}", state["rate_guard"]["ip_429"]);
    stop(desk).await;
    // what was on its way when the desk stopped has landed
    tokio::time::sleep(Duration::from_millis(400)).await;
    let ended = hl_core::now_ms();
    assert!(
        ended - began < 55_000,
        "the series fits one minute: {} ms",
        ended - began
    );

    // 1. the meter is the documented weight of what the exchange received
    let (expected, by_kind) = documented_weight(&mock);
    let samples = ip_weight::samples(&host);
    let metered: u32 = samples.iter().map(|(_, weight)| weight).sum();
    println!("weight of the series: {expected} (the start alone {at_start})");
    for (kind, (count, weight)) in &by_kind {
        println!("  {kind}: {count} x = {weight}");
    }
    assert_eq!(metered, expected, "{by_kind:#?}");
    assert_eq!(ip_weight::used(&host, ended), expected);
    assert!(expected < ip_weight::CAP_PER_MIN, "{expected}");

    // 2. the first press looked at every dex; the later ones only where the account is
    assert!(
        looked_1.contains(&String::new()),
        "the validator dex, always: {looked_1:?}"
    );
    for (cost, looked, verdict) in &later {
        assert!(
            !looked.is_empty() && looked.iter().all(String::is_empty),
            "a later press looks where the account has something: {looked:?}"
        );
        assert_eq!(verdict["state"], "clean");
        assert!(*cost < 120, "a later press costs little: {cost}");
    }
    // the address budget is asked for once a minute, the role and approvals once at the start
    let asked = |kind: &str| by_kind.get(kind).map_or(0, |(count, _)| *count);
    assert!(asked("userRateLimit") <= 2, "{}", asked("userRateLimit"));
    assert!(asked("userRole") <= 4, "{}", asked("userRole"));

    // 3. sixty seconds after a request left it is gone: request by request, to the millisecond
    let mut left = expected;
    let mut k = 0;
    while k < samples.len() {
        let at = samples[k].0;
        // every request that left in this millisecond
        let mut gone = 0;
        while k < samples.len() && samples[k].0 == at {
            gone += samples[k].1;
            k += 1;
        }
        assert_eq!(
            ip_weight::used(&host, at + 59_999),
            left,
            "a millisecond before"
        );
        left -= gone;
        assert_eq!(
            ip_weight::used(&host, at + 60_000),
            left,
            "the minute is over"
        );
    }
    assert_eq!(left, 0);
    assert_eq!(ip_weight::used(&host, ended + 60_000), 0);
}

// ---- 1.5: an exit a stall of the network cut short ----

/// A Chase + IOC caught by a stall of the market data (the live session's STALE_FEED): every
/// socket goes silent with the position open and the closing order resting. The desk says so
/// at once - `state.stuck_exits` and a critical alert that names the way out - and when the
/// stream is back it judges the distance on the book as it stands: the market ran 1 % against
/// the long in the dark, far past the 20 bps of the escalation, so what is left is closed by
/// the reduce-only IOC. Nothing is left hanging: the position is flat, no order rests, the
/// entry is off the page, and exactly the position was sold.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chase_and_ioc_caught_by_a_stall_is_said_at_once_and_finished_when_the_feed_is_back() {
    let (mock, desk) = desk_on(&["ETH"]).await;
    long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    mock.set_book("ETH", &[("1999.9", "1")], &[("2000.1", "1")]);
    desk.state_where("the book of the close", |s| {
        s["book"]["coin"] != "ETH" || s["book"]["asks"][0]["px"] == "2000.1"
    })
    .await;
    let started = desk
        .handle
        .request(ApiRequest::ChaseClose(ChaseCloseParams {
            coin: "ETH".into(),
            fraction: 1.0,
            escalate_bps: Some(20.0),
        }))
        .await
        .unwrap();
    assert_eq!(started["size"], "0.05");
    let closing = resting_where(&mock, "ETH", "the closing sell", |o| {
        !o.is_buy && o.reduce_only && o.sz == d("0.05")
    })
    .await;
    assert!(desk.state()["stuck_exits"].as_array().unwrap().is_empty());
    // the beacon of the trading socket has to be known alive before its silence means anything
    tokio::time::sleep(Duration::from_millis(3_500)).await;

    // the stall: the exchange's streams stop while its sockets stay up and answer pings - what
    // the live session met eight times in 45 minutes. The desk's watchdog names it STALE_FEED.
    let stalled = std::time::Instant::now();
    // ... and what the desk asks over REST to recover fails too: a hole in the network, not a
    // hiccup of one stream
    mock.fail_info("frontendOpenOrders", None, 502, 10_000);
    mock.stall_streams(true);
    let stuck = desk
        .state_where("the exit said to be stuck", |s| {
            s["stuck_exits"]
                .as_array()
                .is_some_and(|rows| !rows.is_empty())
        })
        .await;
    let said_after = stalled.elapsed();
    let row = stuck["stuck_exits"][0].clone();
    println!("stuck after {said_after:?}: {row}");
    println!("feed_watchdog = {}", stuck["feed_watchdog"]);
    assert_eq!(row["coin"], "ETH");
    assert_eq!(row["what"], "Chase + IOC");
    assert_eq!(row["why"], "STALE_FEED");
    assert_eq!(row["auto"], true, "the desk finishes a Chase + IOC itself");
    assert_eq!(row["szi"], "0.05");
    assert!(
        row["text"]
            .as_str()
            .is_some_and(|t| t.contains("Chase + IOC was cut short (STALE_FEED)")
                && t.contains("0.05 still open")
                && t.contains("close it at market or FLATTEN ALL")),
        "{row}"
    );
    assert!(
        critical_alerts(&stuck)
            .iter()
            .any(|a| a.contains("Chase + IOC was cut short")),
        "{:?}",
        critical_alerts(&stuck)
    );
    // said within two seconds of the stall being known, not when it is over
    let known = stuck["feed_watchdog"]["hold"]["since_ms"]
        .as_u64()
        .or_else(|| stuck["feed_watchdog"]["last_trip_ms"].as_u64());
    if let (Some(known), Some(since)) = (known, row["since_ms"].as_u64()) {
        assert!(since.saturating_sub(known) < 2_000, "{known} -> {since}");
    }
    assert_eq!(mock.position("ETH"), d("0.05"), "still open in the dark");
    // the market runs 1 % against the long while the desk cannot see it
    mock.shock("ETH", "-1");
    let back = std::time::Instant::now();
    mock.heal_info();
    mock.stall_streams(false);

    // the feed is back: the distance is judged on the book as it stands now
    until("flat after the reduce-only IOC", || {
        mock.position("ETH").is_zero()
    })
    .await;
    let over = desk
        .state_where("nothing stuck, nothing shown open", |s| {
            s["stuck_exits"]
                .as_array()
                .is_some_and(|rows| rows.is_empty())
                && shown_position(s, "ETH").is_zero()
        })
        .await;
    println!(
        "closed {:?} after the feed came back ({:?} after the stall began)",
        back.elapsed(),
        stalled.elapsed()
    );
    until("nothing left resting", || mock.open_orders() == 0).await;
    let sells: Vec<_> = mock
        .fills()
        .into_iter()
        .filter(|f| f.coin == "ETH" && !f.is_buy)
        .collect();
    let sold: Decimal = sells.iter().map(|f| f.sz).sum();
    assert_eq!(
        sold,
        d("0.05"),
        "exactly the position, never a short: {sells:?}"
    );
    assert!(
        sells.iter().all(|f| f.px < closing.px),
        "sold where the market went, not at the price that was left behind: {sells:?}"
    );
    assert!(
        !critical_alerts(&over)
            .iter()
            .any(|a| a.contains("STILL OPEN") || a.contains("RESIDUAL")),
        "{:?}",
        critical_alerts(&over)
    );
    stop(desk).await;
}

// ---- the weight of a start (found by the first live run of v1.2.0) ----

/// What the requests the exchange received from the `from`-th read on weigh, per kind:
/// (requests, weight).
fn weight_since(
    mock: &MockExchange,
    before: &BTreeMap<String, (u32, u32)>,
) -> BTreeMap<String, (u32, u32)> {
    let mut since = BTreeMap::new();
    for (kind, (requests, weight)) in documented_weight(mock).1 {
        let (had_requests, had_weight) = before.get(&kind).copied().unwrap_or((0, 0));
        if requests > had_requests {
            since.insert(kind, (requests - had_requests, weight - had_weight));
        }
    }
    since
}

/// A LIVE start on its own on eleven dexes, that also follows a market: the open orders of every dex are read within its
/// minute, and until then the page says on which dexes they are not known yet.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_start_on_its_own_reads_the_open_orders_of_every_dex_within_its_minute() {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    mock.list_more_dexes(9);
    let began = std::time::Instant::now();
    let mut desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, &["ETH"]).await;
    let read = || {
        let dexes = dexes_asked(&mock, "frontendOpenOrders", 0);
        dexes.into_iter().collect::<HashSet<_>>().len()
    };
    let mut steps = Vec::new();
    let mut told: Option<(String, HashSet<String>)> = None;
    while read() < 11 && began.elapsed().as_secs() < 100 {
        if steps.last().is_none_or(|(n, _)| *n != read()) {
            steps.push((read(), began.elapsed().as_secs_f32()));
        }
        if told.is_none() {
            let had = dexes_asked(&mock, "frontendOpenOrders", 0);
            let alerts = desk.state()["alerts"].as_array().cloned();
            let texts = alerts.unwrap_or_default().into_iter();
            let mut texts = texts.filter_map(|a| a["message"].as_str().map(String::from));
            told = texts
                .find(|text| text.contains("still reading your open orders on"))
                .map(|text| (text, had.into_iter().collect()));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let took = began.elapsed().as_secs_f32();
    println!(
        "MEASURE alone: {} of 11 after {took:.1} s; steps {steps:?}; start-up {}",
        read(),
        desk.state()["startup"]
    );
    desk.handle.shutdown().await;
    assert!(took < 65.0, "{took:.1} s");
    let late = |had: &HashSet<String>| {
        let all = dexes_asked(&mock, "frontendOpenOrders", 0).into_iter();
        all.filter(|dex| !had.contains(dex)).collect::<Vec<_>>()
    };
    match told {
        Some((text, had)) => assert!(late(&had).iter().all(|dex| text.contains(dex)), "{text}"),
        None => assert!(took < 5.0, "{took:.1} s and not a word of it"),
    }
}

/// The first live run of v1.2.0: the desk came up in PAPER, the LIVE lock was opened 23 seconds
/// later, and the meter stood at 1928 of 1200 for most of a minute. Opening the lock stops the
/// core and starts another, and each of the two read all of the exchange: every market of
/// mainnet's eleven dexes, the role and the approvals, the fee tier's numbers, the funding history
/// of the linked perps in one burst.
///
/// Here on seven dexes, as many as one start reads at once (on eleven it leaves the open orders of some for the end of
/// its minute: the test after this one): a LIVE core comes up, is stopped, and a second one comes up on the same
/// exchange for the same account. The second asks for no market, no role, no approval and no fee
/// tier again - it has them from the first - and still reads what a LIVE start must: the open
/// orders and the account of every dex. It trades at once. The two starts together stay far
/// under the IP address's 1200 a minute, and the funding history is no part of either (only the
/// perp of the carry this test's helper previews is read, once a core).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_second_core_of_a_process_does_not_read_the_exchange_again() {
    use hl_core::client::ip_weight;
    let began = hl_core::now_ms();
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let agent_key = agent.expose_private_key_hex();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    mock.list_more_dexes(5);
    let host = mock.api_url.clone();
    let asked = |kind: &str, from: usize| dexes_asked(&mock, kind, from);
    let every_dex = |dexes: Vec<String>| dexes.into_iter().collect::<HashSet<_>>().len() == 7;

    let mut first = LiveDesk::start(&mock, user, agent);
    ready(&mock, &first, &["ETH"]).await;
    until("the first core's open orders of seven dexes", || {
        every_dex(asked("frontendOpenOrders", 0))
    })
    .await;
    let dir = first.dir.clone();
    until("the fee tier's numbers kept", || {
        dir.join(super::fee_desk::FILE).exists()
    })
    .await;
    first
        .state_where("the address budget read", |s| {
            !s["session"]["rate_cap"].is_null()
        })
        .await;
    let (first_weight, first_kinds) = documented_weight(&mock);
    let first_reads = mock.info_requests().len();
    println!("first start: {first_weight} {first_kinds:?}");
    first.handle.shutdown().await;

    let agent = Wallet::from_hex(&agent_key).unwrap();
    let again = LiveDesk::start_in(&mock, user, agent, dir);
    ready(&mock, &again, &["ETH"]).await;
    until("the second core's account on seven dexes", || {
        every_dex(asked("clearinghouseState", first_reads))
    })
    .await;
    // two LIVE starts in one minute are a heavy minute: the open orders of the dex the desk
    // works on now, those of every dex once the meter has room (the test after this one)
    until(
        "the second core's open orders of the dex it works on",
        || asked("frontendOpenOrders", first_reads).contains(&String::new()),
    )
    .await;
    let looked = asked("frontendOpenOrders", first_reads);
    assert!(!every_dex(looked.clone()), "{looked:?}");
    // the markets, the role and the agent's approval are on hand: an order goes out
    start_maker(&again, maker("ETH", true, 0.05)).await;
    resting_where(&mock, "ETH", "the second core's buy resting", |o| {
        o.sz == d("0.05")
    })
    .await;
    let second_kinds = weight_since(&mock, &first_kinds);
    let second_weight: u32 = second_kinds.values().map(|(_, weight)| weight).sum();
    let (total, _) = documented_weight(&mock);
    println!("second start: {second_weight} {second_kinds:?}");
    let ended = hl_core::now_ms();
    assert!(
        ended - began < 55_000,
        "both starts fit one minute: {} ms",
        ended - began
    );

    // 1. nothing the first core read at its start is asked for again
    for kind in [
        "perpDexs",
        "metaAndAssetCtxs",
        "meta",
        "spotMeta",
        "spotMetaAndAssetCtxs",
        "userRole",
        "maxBuilderFee",
        "userAbstraction",
        "referral",
        "userFees",
    ] {
        assert_eq!(
            second_kinds.get(kind),
            None,
            "{kind} again: {second_kinds:?}"
        );
    }
    // (the first core did ask: seven dexes, both roles)
    assert_eq!(first_kinds["metaAndAssetCtxs"], (7, 140));
    assert_eq!(first_kinds["userRole"], (2, 120));
    // 2. the funding history is no part of a start: one perp, for the carry that was previewed
    assert_eq!(first_kinds.get("fundingHistory").map(|k| k.0), Some(1));
    assert_eq!(second_kinds.get("fundingHistory").map(|k| k.0), Some(1));
    // 3. the address budget is asked for once a start, not with every snapshot of it
    assert_eq!(first_kinds["userRateLimit"].0, 1, "{first_kinds:?}");
    assert_eq!(second_kinds["userRateLimit"].0, 1, "{second_kinds:?}");
    // 4. what each start costs, and both together in one minute: the meter agrees with the table
    assert!(
        first_weight < 740,
        "a LIVE start on seven dexes: {first_weight}"
    );
    assert!(
        second_weight * 3 < first_weight,
        "the second start is less than a third of the first: {second_weight} against {first_weight}"
    );
    assert_eq!(ip_weight::used(&host, ended), total);
    assert!(total < ip_weight::CAP_PER_MIN, "{total}");
    let shown = again.state()["rate_guard"]["ip_429"].clone();
    assert_eq!(shown["weight_cap"], 1200);
    let kinds: Vec<&str> = shown["by_kind"]
        .as_array()
        .unwrap()
        .iter()
        .map(|k| k["kind"].as_str().unwrap())
        .collect();
    assert!(
        kinds.contains(&"frontendOpenOrders") && kinds.contains(&"metaAndAssetCtxs"),
        "the state says what the weight went to: {shown}"
    );
    stop(again).await;
}

/// A start in a minute that is already heavy (here: 650 of weight sent 45 s before, by whatever
/// else ran in this process): what must be read is read - the markets, the role, the account of
/// every dex - and the open orders of the dexes the desk works on; the open orders of every dex
/// follow as soon as the meter has room, without anyone asking. The fee tier's numbers wait too.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_start_in_a_heavy_minute_reads_every_dex_once_the_meter_has_room() {
    use hl_core::client::ip_weight;
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    mock.list_more_dexes(9);
    let host = mock.api_url.clone();
    let heavy_at = hl_core::now_ms() - 45_000;
    ip_weight::note(&host, 650, heavy_at);
    let dexes = |kind: &str| {
        dexes_asked(&mock, kind, 0)
            .into_iter()
            .collect::<HashSet<_>>()
    };

    let desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, &["ETH"]).await;
    until("the account of every dex", || {
        dexes("clearinghouseState").len() == 11
    })
    .await;
    until("the open orders of the dex the desk works on", || {
        dexes("frontendOpenOrders").contains("")
    })
    .await;
    let early = dexes("frontendOpenOrders");
    assert!(
        early.len() < 11,
        "the other dexes wait for room on the meter: {early:?}"
    );
    assert!(
        hl_core::now_ms() < heavy_at + 60_000,
        "still in the heavy minute"
    );
    assert_eq!(
        mock.coverage().info.get("referral"),
        None,
        "the fee tier waits too"
    );
    // the desk trades meanwhile
    start_maker(&desk, maker("ETH", true, 0.05)).await;
    resting_where(&mock, "ETH", "a buy resting", |o| o.sz == d("0.05")).await;

    // the 650 leave the minute: the dexes are read as far as the desk's own reads leave room, the last of them once
    // the start has left it too
    let limit = heavy_at + 45_000 + 65_000;
    while dexes("frontendOpenOrders").len() < 11 {
        assert!(hl_core::now_ms() < limit, "the open orders of every dex");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    println!(
        "MEASURE every dex {} ms after the start",
        hl_core::now_ms() - heavy_at - 45_000
    );
    assert!(
        hl_core::now_ms() >= heavy_at + 60_000,
        "not before the meter had room"
    );
    let used = ip_weight::used(&host, hl_core::now_ms());
    assert!(used <= 1_000, "{used}");
    stop(desk).await;
}
