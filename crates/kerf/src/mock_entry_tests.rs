// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Conditional entries in LIVE mode against the mock exchange over real sockets
//! ([`crate::mock_exchange`]): the mark walks through the level and one capped IOC goes out with
//! the builder fee, its fills arm the exchange stop and take-profit for what filled; a gap far
//! through the level takes nothing beyond the cap; HTTP 429 and a lost answer at the cross never
//! put a second order on the wire.

use super::*;
use crate::core::mock_exchange_tests::{number, wait_for, LiveDesk};
use crate::mock_exchange::{MockExchange, MockOrder, MockRequest, PERP_COIN};

fn d(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

/// The mock and a LIVE desk on it, up: markets discovered, the account read, the HYPE perp
/// followed with a fresh book.
async fn desk_on_hype() -> (MockExchange, LiveDesk) {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let desk = LiveDesk::start(&mock, user, agent);
    let (handle, exchange) = (&desk.handle, &mock);
    wait_for("the account, the markets and a fresh book", || async move {
        handle
            .request(ApiRequest::Warm {
                coins: vec![PERP_COIN.to_string()],
            })
            .await
            .ok()?;
        handle
            .request(ApiRequest::Impact {
                coin: PERP_COIN.into(),
                is_buy: true,
                usd: 20.0,
            })
            .await
            .ok()?;
        exchange
            .coverage()
            .info
            .contains_key("userRole")
            .then_some(())
    })
    .await;
    (mock, desk)
}

/// A buy of $200 of HYPE when the mark crosses `level` upward, an IOC capped 20 bps above it.
fn breakout(level: f64, stop: Option<BracketConfig>) -> EntryParams {
    EntryParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        level,
        cross: None,
        usd: Some(200.0),
        size: None,
        risk_usd: None,
        style: EntryStyle::Ioc,
        trigger: hl_engines::breakout::TriggerMode::Local,
        cap_bps: None,
        rest_s: None,
        expires_in_s: None,
        exchange_stop: stop,
        protect: None,
    }
}

/// Arms the entry as soon as the desk has a live mark for the market.
async fn arm(desk: &LiveDesk, params: EntryParams) -> u64 {
    let handle = &desk.handle;
    wait_for("the entry armed", || {
        let params = params.clone();
        async move {
            handle
                .request(ApiRequest::EntryStart(params))
                .await
                .ok()
                .and_then(|answer| answer["id"].as_u64())
        }
    })
    .await
}

fn entry(state: &Value, id: u64) -> Value {
    state["entries"]
        .as_array()
        .and_then(|entries| entries.iter().find(|e| e["id"] == id))
        .cloned()
        .unwrap_or(Value::Null)
}

/// The orders of the entry with this id that reached the exchange, with their HTTP status.
fn entry_orders(requests: &[MockRequest], id: u64) -> Vec<(Value, u16)> {
    requests
        .iter()
        .filter(|r| r.kind() == "order")
        .flat_map(|r| {
            r.action["orders"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(move |order| (order, r.status))
        })
        .filter(|(order, _)| {
            order["c"]
                .as_str()
                .and_then(Cloid::from_hex)
                .and_then(|cloid| parse_cloid(&cloid))
                .is_some_and(|(engine, leg, _)| {
                    u64::from(engine) == id && leg == hl_engines::breakout::LEG_ORDER
                })
        })
        .collect()
}

/// The other traders quote around the mark: bids under `bid`, asks from `ask` up, a cent apart.
fn quote(mock: &MockExchange, bid: f64, ask: f64) {
    let level = |px: f64, step: f64| format!("{:.3}", px + step);
    let bids: Vec<(String, &str)> = (0..4)
        .map(|k| (level(bid, -0.01 * k as f64), "3"))
        .collect();
    let asks: Vec<(String, &str)> = (0..4).map(|k| (level(ask, 0.01 * k as f64), "2")).collect();
    let bids: Vec<(&str, &str)> = bids.iter().map(|(px, sz)| (px.as_str(), *sz)).collect();
    let asks: Vec<(&str, &str)> = asks.iter().map(|(px, sz)| (px.as_str(), *sz)).collect();
    mock.set_book(PERP_COIN, &bids, &asks);
}

/// Waits until exactly `count` trigger orders of the account rest, each for `sz`.
async fn triggers_of(mock: &MockExchange, count: usize, sz: Decimal) -> Vec<MockOrder> {
    wait_for("the exchange stop resting for what filled", || {
        let triggers: Vec<MockOrder> = mock
            .orders()
            .into_iter()
            .filter(|o| o.trigger_px.is_some())
            .collect();
        let found =
            (triggers.len() == count && triggers.iter().all(|t| t.sz == sz)).then_some(triggers);
        async move { found }
    })
    .await
}

async fn stop(desk: LiveDesk) {
    let mut desk = desk;
    desk.handle.shutdown().await;
    let _ = std::fs::remove_dir_all(&desk.dir);
}

/// The mark (the mock's mid, about once a second) walks up through 40.06 a step at a time: one
/// IOC capped at 40.14 with the builder fee, filled within the cap, and a stop-loss and a
/// take-profit resting on the exchange for exactly what filled. Nothing more is sent afterwards.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_entry_walks_through_the_level() {
    let (mock, desk) = desk_on_hype().await;
    let stop_tp = Some(BracketConfig {
        stop_pct: Some(2.0),
        tp_pct: Some(4.0),
        ..BracketConfig::default()
    });
    let id = arm(&desk, breakout(40.06, stop_tp)).await;
    let armed = desk
        .state_where("the entry waiting", |s| entry(s, id)["state"] == "waiting")
        .await;
    assert_eq!(entry(&armed, id)["limit_px"], json!("40.140"));
    assert!(entry_orders(&mock.requests(), id).is_empty());
    assert_eq!(mock.orders().len(), 0, "nothing rests before the cross");

    for (bid, ask) in [(40.03, 40.04), (40.05, 40.06)] {
        quote(&mock, bid, ask);
        tokio::time::sleep(Duration::from_millis(1_200)).await;
        assert!(
            entry_orders(&mock.requests(), id).is_empty(),
            "below the level"
        );
    }
    quote(&mock, 40.065, 40.07);
    let done = desk
        .state_where("the entry filled", |s| entry(s, id)["state"] == "filled")
        .await;
    assert_eq!(
        entry(&done, id)["filled_sz"],
        json!("4.99"),
        "{}",
        entry(&done, id)
    );

    let orders = entry_orders(&mock.requests(), id);
    assert_eq!(orders.len(), 1, "{orders:#?}");
    let (order, status) = &orders[0];
    assert_eq!(
        (
            order["p"].as_str(),
            order["s"].as_str(),
            order["b"].as_bool(),
            order["t"]["limit"]["tif"].as_str(),
            *status
        ),
        (Some("40.14"), Some("4.99"), Some(true), Some("Ioc"), 200)
    );
    let placed = mock
        .requests()
        .into_iter()
        .find(|r| !entry_orders(std::slice::from_ref(r), id).is_empty())
        .unwrap();
    // the entry takes (an IOC): an order that takes carries KERF's code at a fee of 0
    assert_eq!(placed.action["builder"]["f"], 0, "{}", placed.action);
    let fills = mock.fills();
    assert!(!fills.is_empty());
    for fill in &fills {
        assert!(fill.is_buy && fill.px <= d("40.14"), "{fill:?}");
        assert_eq!(fill.builder_fee, None, "{fill:?}");
    }
    assert_eq!(mock.position(PERP_COIN), d("4.99"));
    let avg = to_f64(fills.iter().map(|f| f.px * f.sz).sum::<Decimal>() / d("4.99"));

    // the stop and the take-profit rest on the exchange for exactly what filled (armed on the
    // first fill, resized by the others)
    let triggers = triggers_of(&mock, 2, d("4.99")).await;
    for trigger in &triggers {
        // a trigger order carries no builder code (1.3): the stop-loss and the take-profit alike
        assert_eq!(
            (trigger.is_buy, trigger.reduce_only, trigger.builder_tenths),
            (false, true, 0),
            "{trigger:?}"
        );
    }
    let mut levels: Vec<f64> = triggers
        .iter()
        .map(|t| to_f64(t.trigger_px.unwrap()))
        .collect();
    levels.sort_by(f64::total_cmp);
    assert!(
        (levels[0] - avg * 0.98).abs() < 0.01 && (levels[1] - avg * 1.04).abs() < 0.01,
        "{levels:?} around {avg}"
    );

    // the market falls back below the level and crosses it again: the entry is done
    quote(&mock, 40.0, 40.01);
    // the desk has to see the fall (its book, then the beat the entry judges the level on)
    // before the market crosses again: a cross is a change from below to above
    super::mock_exchange_tests::book_ask_is(&desk, PERP_COIN, 40.01).await;
    tokio::time::sleep(Duration::from_millis(1_200)).await;
    quote(&mock, 40.1, 40.11);
    // done is done: wait for the fill itself, not for a stretch of time
    wait_for("the entry filled", || {
        let held = mock.position(PERP_COIN);
        async move { (held == d("4.99")).then_some(()) }
    })
    .await;
    assert_eq!(entry_orders(&mock.requests(), id).len(), 1);
    assert_eq!(mock.position(PERP_COIN), d("4.99"));
    let state = desk
        .state_where("the fills in the session", |s| {
            number(&s["session"]["fees_usd"]) > 0.0
        })
        .await;
    // the entry took: the exchange's fee, and none of KERF's
    assert!(
        number(&state["session"]["fees_usd"]) > 0.0
            && number(&state["session"]["builder_fees_usd"]) == 0.0,
        "{}",
        state["session"]
    );
    stop(desk).await;
}

/// The market gaps 3 % through the level between two marks: the IOC still goes out at the
/// capped price from the level, takes nothing, and the entry ends without chasing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_gap_takes_nothing_beyond_the_cap() {
    let (mock, desk) = desk_on_hype().await;
    let id = arm(
        &desk,
        breakout(
            40.06,
            Some(BracketConfig {
                stop_pct: Some(2.0),
                ..BracketConfig::default()
            }),
        ),
    )
    .await;
    mock.shock(PERP_COIN, "3");
    let done = desk
        .state_where("the entry ended", |s| entry(s, id)["state"] == "unfilled")
        .await;
    assert_eq!(
        entry(&done, id)["reason"],
        json!("nothing to take within the cap (40.140): not chased")
    );
    let orders = entry_orders(&mock.requests(), id);
    assert_eq!(orders.len(), 1, "{orders:#?}");
    assert_eq!(
        (
            orders[0].0["p"].as_str(),
            orders[0].0["t"]["limit"]["tif"].as_str()
        ),
        (Some("40.14"), Some("Ioc"))
    );
    assert!(mock.fills().is_empty(), "{:#?}", mock.fills());
    assert_eq!(mock.position(PERP_COIN), Decimal::ZERO);
    tokio::time::sleep(Duration::from_millis(2_500)).await;
    assert_eq!(entry_orders(&mock.requests(), id).len(), 1);
    assert_eq!(
        mock.orders().len(),
        0,
        "no stop for a position that never opened"
    );
    stop(desk).await;
}

/// The exchange answers the order sent at the cross with HTTP 429: the entry ends with that
/// reason and is not sent again, however long the price stays through the level.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_rate_limit_at_the_cross_ends_the_entry() {
    let (mock, desk) = desk_on_hype().await;
    let id = arm(&desk, breakout(40.06, None)).await;
    mock.fail_exchange(429, 1, false);
    quote(&mock, 40.065, 40.07);
    let done = desk
        .state_where("the entry failed", |s| entry(s, id)["state"] == "failed")
        .await;
    let reason = entry(&done, id)["reason"].as_str().unwrap().to_string();
    assert!(
        reason.contains("HTTP 429") && reason.ends_with("not sent again"),
        "{reason}"
    );
    tokio::time::sleep(Duration::from_millis(3_000)).await;
    let orders = entry_orders(&mock.requests(), id);
    assert_eq!(orders.len(), 1, "{orders:#?}");
    assert_eq!(orders[0].1, 429);
    assert!(mock.fills().is_empty());
    assert_eq!(
        (mock.position(PERP_COIN), mock.orders().len()),
        (Decimal::ZERO, 0)
    );
    stop(desk).await;
}

/// Exchange trigger mode: the stop-entry rests on the exchange as a market trigger that is not
/// reduce-only, the exchange fires it on its own mark, and the desk arms the stop for what filled.
/// Only one order of the entry ever goes on the wire.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_exchange_trigger_fires_on_the_exchange() {
    let (mock, desk) = desk_on_hype().await;
    let mut params = breakout(
        40.06,
        Some(BracketConfig {
            stop_pct: Some(2.0),
            ..BracketConfig::default()
        }),
    );
    params.trigger = hl_engines::breakout::TriggerMode::Exchange;
    let id = arm(&desk, params).await;
    let armed = desk
        .state_where("the trigger resting on the exchange", |s| {
            entry(s, id)["on_exchange"] == true
        })
        .await;
    assert_eq!(entry(&armed, id)["state"], json!("armed"));
    let orders = entry_orders(&mock.requests(), id);
    assert_eq!(orders.len(), 1, "{orders:#?}");
    let (order, status) = &orders[0];
    assert_eq!(
        (
            order["p"].as_str(),
            order["s"].as_str(),
            order["b"].as_bool(),
            order["r"].as_bool(),
            order["t"]["trigger"]["triggerPx"].as_str(),
            order["t"]["trigger"]["tpsl"].as_str(),
            order["t"]["trigger"]["isMarket"].as_bool(),
            *status
        ),
        (
            Some("40.14"),
            Some("4.99"),
            Some(true),
            Some(false),
            Some("40.06"),
            Some("sl"),
            Some(true),
            200
        )
    );
    let resting = mock.orders();
    assert_eq!(resting.len(), 1, "{resting:?}");
    assert_eq!(
        (
            resting[0].is_buy,
            resting[0].reduce_only,
            resting[0].trigger_px
        ),
        (true, false, Some(d("40.06")))
    );
    // below the level nothing fires
    quote(&mock, 40.03, 40.04);
    tokio::time::sleep(Duration::from_millis(1_200)).await;
    assert_eq!(mock.position(PERP_COIN), Decimal::ZERO);

    // the mark goes through: the exchange fires it, within the cap
    quote(&mock, 40.065, 40.07);
    let done = desk
        .state_where("the entry filled", |s| entry(s, id)["state"] == "filled")
        .await;
    assert_eq!(
        entry(&done, id)["filled_sz"],
        json!("4.99"),
        "{}",
        entry(&done, id)
    );
    assert_eq!(mock.position(PERP_COIN), d("4.99"));
    for fill in &mock.fills() {
        assert!(fill.is_buy && fill.px <= d("40.14"), "{fill:?}");
    }
    let protection = triggers_of(&mock, 1, d("4.99")).await;
    assert!(
        !protection[0].is_buy && protection[0].reduce_only,
        "{protection:?}"
    );
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert_eq!(entry_orders(&mock.requests(), id).len(), 1);
    stop(desk).await;
}

/// HTTP 503 at the cross on an order the exchange did execute (the answer is lost): the entry
/// sends nothing more, its fills arrive on the stream, and the stop is armed for what filled.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_lost_answer_at_the_cross_sends_one_order() {
    let (mock, desk) = desk_on_hype().await;
    let id = arm(
        &desk,
        breakout(
            40.06,
            Some(BracketConfig {
                stop_pct: Some(2.0),
                ..BracketConfig::default()
            }),
        ),
    )
    .await;
    mock.fail_exchange(503, 1, true);
    quote(&mock, 40.065, 40.07);
    let done = desk
        .state_where("the entry filled", |s| entry(s, id)["state"] == "filled")
        .await;
    assert_eq!(entry(&done, id)["filled_sz"], json!("4.99"));
    let orders = entry_orders(&mock.requests(), id);
    assert_eq!(orders.len(), 1, "{orders:#?}");
    assert_eq!(orders[0].1, 503);
    assert_eq!(mock.position(PERP_COIN), d("4.99"));
    let trigger = triggers_of(&mock, 1, d("4.99")).await;
    assert!(!trigger[0].is_buy && trigger[0].reduce_only, "{trigger:?}");
    tokio::time::sleep(Duration::from_millis(2_000)).await;
    assert_eq!(entry_orders(&mock.requests(), id).len(), 1);
    stop(desk).await;
}

/// The exchange fires a stop entry's trigger while KERF is closed. The next start hears of its fills and places the stop,
/// also when `more` trades followed than the stream lists on connecting. `first`: the journal holds no fill to read from.
/// `slow`: Hyperliquid does not answer the read of that time for 35 s.
async fn fired_while_closed(more: u64, first: bool, slow: bool) {
    use crate::core::mock_chaos_tests::{long_position, maker, ready};
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let key = agent.expose_private_key_hex();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let mut desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, &["ETH", PERP_COIN]).await;
    if !first {
        long_position(&mock, &desk, maker("ETH", true, 0.05), "1999.9").await;
    }
    let rests =
        json!({ "coin": "ETH", "is_buy": true, "px": 1990.0, "size": 0.05, "post_only": true });
    desk.handle
        .request(ApiRequest::LimitOrder(
            serde_json::from_value(rests).unwrap(),
        ))
        .await
        .unwrap();
    let mut params = breakout(
        40.06,
        Some(BracketConfig {
            stop_pct: Some(2.0),
            ..BracketConfig::default()
        }),
    );
    params.trigger = hl_engines::breakout::TriggerMode::Exchange;
    let id = arm(&desk, params).await;
    desk.state_where("the trigger resting on the exchange", |s| {
        entry(s, id)["on_exchange"] == true
    })
    .await;
    let dir = desk.dir.clone();
    desk.handle.shutdown().await;
    quote(&mock, 40.065, 40.07);
    wait_for("the exchange fired it", || async {
        (mock.position(PERP_COIN) == d("4.99")).then_some(())
    })
    .await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    mock.taker("ETH", false, "1990", "1000");
    mock.traded_after(more);
    tokio::time::sleep(Duration::from_millis(300)).await;
    if slow {
        mock.fail_info("userFillsByTime", None, 503, 1_000);
    }
    let began = std::time::Instant::now();
    // every start has a tag of its own in its orders' ids
    let desk = LiveDesk::start_tweaked(&mock, user, Wallet::from_hex(&key).unwrap(), dir, |core| {
        core.cloid_tag = 7
    });
    if slow {
        tokio::time::sleep(Duration::from_secs(35)).await;
        mock.heal_info();
    }
    let protection = loop {
        let mut stops = mock.orders();
        stops.retain(|o| o.trigger_px.is_some() && o.sz == d("4.99"));
        if stops.len() == 1 {
            break stops;
        }
        assert!(
            began.elapsed() < Duration::from_secs(80),
            "no stop: {:?}, {}",
            mock.orders(),
            desk.state()["alerts"]
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    println!("MEASURE the stop after {:?}", began.elapsed());
    assert!(
        !protection[0].is_buy && protection[0].reduce_only,
        "{protection:?}"
    );
    stop(desk).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_entry_that_fired_while_kerf_was_closed_gets_its_stop() {
    fired_while_closed(0, false, false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_entry_that_fired_in_a_long_absence_gets_its_stop() {
    fired_while_closed(75, false, false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_entry_that_fired_in_a_long_absence_as_the_first_trade_gets_its_stop() {
    fired_while_closed(75, true, false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_entry_that_fired_in_a_long_absence_waits_for_a_slow_answer() {
    fired_while_closed(75, false, true).await;
}
