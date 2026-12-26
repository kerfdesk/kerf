// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Audit of 1.3.0, part 2 (ff6826d), section A.1: the desk's own engines when an answer of the exchange is lost
//! (HTTP 502 / a timeout) and the order did rest or fill. One scenario an engine on the mock exchange, LIVE desk,
//! real HTTP and WebSocket. A child module of `core`.
//!
//! `ca1_*` are controls: one fault (the answer is lost, everything else works). They say what holds.
//! `fNN_*` are the proofs of finding NN: they FAILED on ff6826d, before it was fixed.

use super::mock_chaos_tests::{
    chase, critical_alerts, d, desk_on, maker, resting_where, start_maker, stop,
};
use super::mock_exchange_tests::{pair, size, wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::{MockExchange, MockOrder, PERP_COIN};

const ETH: &str = "ETH";

fn stop_loss() -> Option<BracketConfig> {
    Some(BracketConfig {
        stop_pct: Some(2.0),
        stop_px: None,
        tp_pct: None,
        tp_px: None,
        tp_ladder: Vec::new(),
    })
}

/// The account's resting limit orders on `coin`, as the exchange holds them.
fn resting(mock: &MockExchange, coin: &str) -> Vec<MockOrder> {
    mock.orders()
        .into_iter()
        .filter(|o| o.coin == coin && o.trigger_px.is_none())
        .collect()
}

/// The account's trigger orders on `coin`, as the exchange holds them.
fn triggers(mock: &MockExchange, coin: &str) -> Vec<MockOrder> {
    mock.orders()
        .into_iter()
        .filter(|o| o.coin == coin && o.trigger_px.is_some())
        .collect()
}

async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

fn kinds(mock: &MockExchange) -> Vec<String> {
    mock.requests()
        .iter()
        .map(|r| format!("{}:{}", r.kind(), r.status))
        .collect()
}

/// What the exchange holds for the account on `coin`, for a message.
fn holds(mock: &MockExchange, coin: &str) -> String {
    let orders = |list: Vec<MockOrder>| {
        list.iter()
            .map(|o| {
                format!(
                    "{} {} @ {}{}",
                    if o.is_buy { "buy" } else { "sell" },
                    o.sz,
                    o.px,
                    if o.reduce_only { " reduce-only" } else { "" }
                )
            })
            .collect::<Vec<_>>()
            .join(", ")
    };
    format!(
        "position {}, resting [{}], triggers [{}]",
        mock.position(coin),
        orders(resting(mock, coin)),
        orders(triggers(mock, coin))
    )
}

fn events(task: &Value) -> String {
    task["events"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|e| e["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n  ")
}

/// The user's streams and the REST read of the fills are late together: nothing of the account is pushed (the
/// socket stays open and answers pings) and `userFillsByTime` answers 502.
fn fills_go_dark(mock: &MockExchange) {
    mock.stall_streams(true);
    mock.fail_info("userFillsByTime", None, 502, 100_000);
}

fn fills_come_back(mock: &MockExchange) {
    mock.stall_streams(false);
    mock.heal_info();
}

// ---------------------------------------------------------------------------------------------------------------
// Smart Maker
// ---------------------------------------------------------------------------------------------------------------

/// Control. A Smart Maker buy of 1 HYPE with an exchange stop. Its placement is answered 502 while the order rests,
/// and another trader fills it whole before the desk has heard anything. One fault: the fill stream works. The desk
/// clears the doubt by client id, counts the fill once and arms the stop for it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ca1_smart_maker_filled_while_its_answer_is_lost_buys_once_and_arms_its_stop() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let mut params = maker(PERP_COIN, true, 1.0);
    params.exchange_stop = stop_loss();
    mock.fail_exchange(502, 1, true);
    mock.delay_answers(400);
    let id = start_maker(&desk, params).await;
    resting_where(&mock, PERP_COIN, "the buy at the best bid", |o| {
        o.px == d("40.01")
    })
    .await;
    mock.taker(PERP_COIN, false, "40.01", "50");
    mock.delay_answers(0);
    let done = desk
        .state_where("the maker done", |s| chase(s, id)["outcome"] == "done")
        .await;
    pause(3_000).await;
    let stops = triggers(&mock, PERP_COIN);
    assert!(
        mock.position(PERP_COIN) == d("1")
            && resting(&mock, PERP_COIN).is_empty()
            && stops.len() == 1
            && stops[0].sz == d("1")
            && !stops[0].is_buy
            && stops[0].reduce_only,
        "asked for 1 with a stop; the exchange holds: {}\nrequests: {:?}\n  {}",
        holds(&mock, PERP_COIN),
        kinds(&mock),
        events(&chase(&done, id))
    );
    stop(desk).await;
}

/// Control. The same order with Strict Zero-Overfill on, and the account's fills are late as well: the user's
/// streams bring nothing for 4.5 s (the socket is open and answers pings) and the REST read of the fills answers 502.
/// The order was filled whole on the exchange. The desk cancels it by client id, is told it is not on the book, and
/// keeps its size counted as filled until the order reports: nothing is posted again, the account ends long 1.
///
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ca1_strict_smart_maker_whose_answer_and_fills_are_late_buys_no_more_than_its_size() {
    a_maker_whose_answer_and_fills_are_late_buys_once(true).await;
}

/// The same without the switch (the default). It used to end with 2 bought for 1 asked: after two seconds without a
/// word of the order the Smart Maker went on with the fills seen and posted the whole size again. An order whose
/// answer was lost is asked about by its client id now, and nothing takes its place before the exchange's word.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn smart_maker_whose_answer_and_fills_are_late_buys_no_more_than_its_size() {
    a_maker_whose_answer_and_fills_are_late_buys_once(false).await;
}

async fn a_maker_whose_answer_and_fills_are_late_buys_once(strict: bool) {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    mock.fail_exchange(502, 1, true);
    mock.delay_answers(400);
    let mut params = maker(PERP_COIN, true, 1.0);
    params.zero_overfill = strict;
    let id = start_maker(&desk, params).await;
    resting_where(&mock, PERP_COIN, "the buy at the best bid", |o| {
        o.px == d("40.01")
    })
    .await;
    fills_go_dark(&mock);
    mock.taker(PERP_COIN, false, "40.01", "50");
    mock.delay_answers(0);
    assert_eq!(
        mock.position(PERP_COIN),
        d("1"),
        "the order was filled whole"
    );
    pause(4_500).await;
    let again: Decimal = resting(&mock, PERP_COIN)
        .iter()
        .filter(|o| o.is_buy)
        .map(|o| o.sz)
        .sum();
    let before = holds(&mock, PERP_COIN);
    // whatever rests now is hit as well: what the task can end with
    mock.taker(PERP_COIN, false, "39.9", "50");
    fills_come_back(&mock);
    pause(4_000).await;
    let state = desk.state();
    assert!(
        again.is_zero() && mock.position(PERP_COIN) <= d("1"),
        "a Smart Maker of 1 HYPE; 4.5 s after its answer was lost the exchange held: {before}; in the end: {}\nrequests: {:?}\nalerts: {:?}\n  {}",
        holds(&mock, PERP_COIN),
        kinds(&mock),
        critical_alerts(&state),
        events(&chase(&state, id))
    );
    stop(desk).await;
}

// ---------------------------------------------------------------------------------------------------------------
// Pairs
// ---------------------------------------------------------------------------------------------------------------

/// A passive spread: long HYPE (leg A, post-only at the best bid), short ETH (leg B, hedged by IOC on each fill).
fn spread() -> PairParams {
    PairParams {
        leg_a: PERP_COIN.into(),
        leg_b: ETH.into(),
        long_spread: true,
        usd_per_leg: 100.0,
        beta: 1.0,
        tp_pct: None,
        sl_pct: None,
        hedge_slippage_bps: 50.0,
        offset_ticks: 0,
        max_chase_bps: 300.0,
        slice_usd: None,
        close_mode: None,
        shield_enabled: Some(false),
        funding_guard: None,
        kind: Default::default(),
        entry: Default::default(),
        hedge: Default::default(),
    }
}

async fn start_spread(mock: &MockExchange, desk: &LiveDesk) -> u64 {
    let id = desk
        .handle
        .request(ApiRequest::PairStart(spread()))
        .await
        .expect("the pair starts")["id"]
        .as_u64()
        .unwrap();
    resting_where(mock, PERP_COIN, "leg A at the best bid", |o| {
        o.is_buy && o.px == d("40.01")
    })
    .await;
    // the desk has the answer of leg A's order before anything is done to it
    desk.state_where("leg A resting", |s| {
        pair(s, id)["state"] == "entering"
            || pair(s, id)["state"] == "working"
            || !pair(s, id)["state"].is_null()
    })
    .await;
    pause(300).await;
    id
}

/// Control. The hedge IOC of the pair is answered 502 and was filled. One fault: the fill stream works. The pair
/// settles the hedge from the fill stream and does not hedge again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ca1_pair_hedge_filled_while_its_answer_is_lost_is_hedged_once() {
    let (mock, desk) = desk_on(&[ETH, PERP_COIN]).await;
    let id = start_spread(&mock, &desk).await;
    mock.fail_exchange(502, 1, true);
    mock.taker(PERP_COIN, false, "40.01", "50");
    wait_for("the hedge on the exchange", || async {
        (!mock.position(ETH).is_zero()).then_some(())
    })
    .await;
    pause(5_000).await;
    let state = desk.state();
    let card = pair(&state, id);
    let (a, b) = (mock.position(PERP_COIN), mock.position(ETH));
    let hedges = mock
        .requests()
        .iter()
        .filter(|r| r.kind() == "order" && r.action["orders"][0]["a"] == mock.asset(ETH))
        .count();
    assert!(
        hedges == 1 && b < Decimal::ZERO && (b.abs() * d("2000") - a * d("40.01")).abs() < d("8") && size(&card["leg_b"]["position"]) == b,
        "leg A {a} HYPE (${}), leg B {b} ETH (${}) in {hedges} orders; the pair shows leg B {}\nrequests: {:?}\n  {}",
        a * d("40.01"),
        b.abs() * d("2000"),
        card["leg_b"]["position"],
        kinds(&mock),
        events(&card)
    );
    stop(desk).await;
}

/// F-14. The hedge IOC of a pair is answered 502 and was filled; the account's fills are late (the user's streams
/// bring nothing for 4.5 s while the socket answers pings, the REST read of the fills answers 502). The pair settles
/// an IOC whose answer was lost "from the fill stream once it is complete past the send time" (docs/api-spec.md 3.9);
/// the stream is taken for complete as soon as any frame - a pong - is newer than the send time. After a second the
/// pair settles the hedge as "0 filled" and sends it again: leg B is twice leg A. The late fill only adds a fee to
/// the pair's books, so the pair goes on showing one hedge.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn f14_pair_whose_hedge_answer_and_fills_are_late_hedges_twice() {
    let (mock, desk) = desk_on(&[ETH, PERP_COIN]).await;
    let id = start_spread(&mock, &desk).await;
    mock.fail_exchange(502, 1, true);
    // leg A's fill is on its way to the desk when the streams stop: only what comes after it is late
    mock.taker(PERP_COIN, false, "40.01", "50");
    fills_go_dark(&mock);
    pause(4_500).await;
    let at_once = (mock.position(PERP_COIN), mock.position(ETH));
    fills_come_back(&mock);
    pause(6_000).await;
    let state = desk.state();
    let card = pair(&state, id);
    let (a, b) = (mock.position(PERP_COIN), mock.position(ETH));
    let hedges = mock
        .requests()
        .iter()
        .filter(|r| r.kind() == "order" && r.action["orders"][0]["a"] == mock.asset(ETH))
        .count();
    assert!(
        hedges <= 1 && (b.abs() * d("2000") - a * d("40.01")).abs() < d("8"),
        "leg A {a} HYPE (${}), leg B {b} ETH (${}) in {hedges} hedge orders (4.5 s after the lost answer: {at_once:?}); the pair shows leg B {} and state {}\nrequests: {:?}\nalerts: {:?}\n  {}",
        a * d("40.01"),
        b.abs() * d("2000"),
        card["leg_b"]["position"],
        card["state"],
        kinds(&mock),
        critical_alerts(&state),
        events(&card)
    );
    stop(desk).await;
}

// ---------------------------------------------------------------------------------------------------------------
// Ladder
// ---------------------------------------------------------------------------------------------------------------

/// Control. A ladder of two post-only buys (40.01 and 39.90) with an exchange stop and a take-profit. The answer to
/// the grid is lost (502) while the grid rests, and the top level is filled before the desk has heard anything. The
/// desk clears the grid by client id. What must hold: what filled has a stop of its size on the exchange, and no buy
/// of the grid is left resting behind a ladder that says it is over.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ca1_ladder_level_filled_while_the_grids_answer_is_lost_keeps_its_stop() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let params = LadderParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        total_usd: 100.0,
        orders: 2,
        start_bps: 0.0,
        end_bps: 0.0,
        start_px: Some(40.01),
        end_px: Some(39.9),
        profile: Profile::Flat,
        skew: 3.0,
        tp_bps: Some(100.0),
        exchange_stop: stop_loss(),
        max_total_usd: None,
        risk_usd: None,
        limit: false,
    };
    mock.fail_exchange(502, 1, true);
    mock.delay_answers(400);
    let started = desk.handle.request(ApiRequest::LadderStart(params)).await;
    let id = match started {
        Ok(answer) => answer["id"].as_u64().unwrap(),
        Err(why) => panic!("the ladder did not start: {why}"),
    };
    let top = wait_for("the grid resting", || {
        let grid = resting(&mock, PERP_COIN);
        let top = grid
            .iter()
            .filter(|o| o.is_buy)
            .max_by_key(|o| o.px)
            .cloned();
        async move { top.filter(|_| grid.len() == 2) }
    })
    .await;
    mock.taker(PERP_COIN, false, &top.px.to_string(), "50");
    mock.delay_answers(0);
    pause(7_000).await;
    let state = desk.state();
    let card = state["ladders"]
        .as_array()
        .and_then(|l| l.iter().find(|l| l["id"] == id))
        .cloned()
        .unwrap_or(Value::Null);
    let long = mock.position(PERP_COIN);
    let stops: Decimal = triggers(&mock, PERP_COIN)
        .iter()
        .filter(|o| !o.is_buy && o.reduce_only)
        .map(|o| o.sz)
        .sum();
    let buys: Decimal = resting(&mock, PERP_COIN)
        .iter()
        .filter(|o| o.is_buy)
        .map(|o| o.sz)
        .sum();
    let over = ["done", "failed", "canceled", "cancelled"]
        .iter()
        .any(|p| card["phase"] == *p);
    assert!(
        long == top.sz && stops == long && (buys.is_zero() || !over),
        "the top level was {} and filled; the exchange holds: {}; the ladder says phase {} reason {}\nrequests: {:?}\nalerts: {:?}\n  {}",
        top.sz,
        holds(&mock, PERP_COIN),
        card["phase"],
        card["reason"],
        kinds(&mock),
        critical_alerts(&state),
        events(&card)
    );
    stop(desk).await;
}

// ---------------------------------------------------------------------------------------------------------------
// Iceberg
// ---------------------------------------------------------------------------------------------------------------

/// Control. An iceberg of 1 HYPE in slices of 0.5. The first slice is answered 502 while it rests, and it is filled
/// before the desk has heard anything. One fault. The iceberg ends with 1 bought, not 1.5.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ca1_iceberg_slice_filled_while_its_answer_is_lost_is_counted_once() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let params = IcebergParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        px: 40.01,
        total_sz: 1.0,
        display_sz: 0.5,
        variance_pct: 0.0,
        tif: None,
        reduce_only: false,
    };
    mock.fail_exchange(502, 1, true);
    mock.delay_answers(400);
    desk.handle
        .request(ApiRequest::IcebergStart(params))
        .await
        .expect("the iceberg starts");
    let first = resting_where(&mock, PERP_COIN, "the first slice", |o| {
        o.px == d("40.01") && o.sz == d("0.5")
    })
    .await;
    mock.taker(PERP_COIN, false, "40.01", "50");
    mock.delay_answers(0);
    let second = resting_where(&mock, PERP_COIN, "the second slice", |o| {
        o.px == d("40.01") && o.sz == d("0.5") && o.oid != first.oid
    })
    .await;
    pause(500).await;
    mock.taker(PERP_COIN, false, "40.01", "50");
    pause(6_000).await;
    let done = desk.state();
    assert!(
        mock.position(PERP_COIN) == d("1") && resting(&mock, PERP_COIN).is_empty() && done["icebergs"][0]["filled_sz"] == "1",
        "an iceberg of 1; the exchange holds: {} (second slice {}); the iceberg says {} filled, state {}\nrequests: {:?}\n  {}",
        holds(&mock, PERP_COIN),
        second.oid,
        done["icebergs"][0]["filled_sz"],
        done["icebergs"][0]["state"],
        kinds(&mock),
        events(&done["icebergs"][0])
    );
    stop(desk).await;
}

/// The other traders' orders around 40.01 / 40.03 again (a sweep takes them with ours).
fn refill(mock: &MockExchange) {
    mock.set_book(
        PERP_COIN,
        &[
            ("40.01", "0.6"),
            ("40.005", "2"),
            ("40", "3"),
            ("39.995", "4"),
        ],
        &[
            ("40.03", "0.6"),
            ("40.035", "2"),
            ("40.04", "3"),
            ("40.045", "4"),
        ],
    );
}

/// Control. The same two faults as F-14 on an iceberg of 1 HYPE in slices of 0.5: the first slice filled, its answer
/// lost, the account's fills late. Every slice that rests afterwards is filled too. The iceberg takes the late fill
/// into its total when it arrives: the account ends with no more than 1.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ca1_iceberg_whose_slice_answer_and_fills_are_late_still_ends_with_its_total() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let params = IcebergParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        px: 40.01,
        total_sz: 1.0,
        display_sz: 0.5,
        variance_pct: 0.0,
        tif: None,
        reduce_only: false,
    };
    mock.fail_exchange(502, 1, true);
    mock.delay_answers(400);
    desk.handle
        .request(ApiRequest::IcebergStart(params))
        .await
        .expect("the iceberg starts");
    resting_where(&mock, PERP_COIN, "the first slice", |o| {
        o.px == d("40.01") && o.sz == d("0.5")
    })
    .await;
    fills_go_dark(&mock);
    mock.taker(PERP_COIN, false, "40.01", "50");
    mock.delay_answers(0);
    pause(4_500).await;
    let dark = holds(&mock, PERP_COIN);
    for round in 0..12 {
        if round == 1 {
            fills_come_back(&mock);
        }
        refill(&mock);
        mock.taker(PERP_COIN, false, "40.01", "50");
        pause(700).await;
    }
    pause(4_000).await;
    let state = desk.state();
    assert!(
        mock.position(PERP_COIN) <= d("1"),
        "an iceberg of 1 HYPE; 4.5 s after the lost answer the exchange held: {dark}; in the end: {}; the iceberg says {} filled, state {}\nrequests: {:?}\nalerts: {:?}\n  {}",
        holds(&mock, PERP_COIN),
        state["icebergs"][0]["filled_sz"],
        state["icebergs"][0]["state"],
        kinds(&mock),
        critical_alerts(&state),
        events(&state["icebergs"][0])
    );
    stop(desk).await;
}

// ---------------------------------------------------------------------------------------------------------------
// Breakout (conditional entry)
// ---------------------------------------------------------------------------------------------------------------

/// Control. A breakout entry whose trigger rests on Hyperliquid (`trigger: exchange`), with an exchange stop. The
/// answer to the trigger's placement is lost (502) and the trigger does rest. What must hold: either the entry
/// follows that trigger, or it is taken off: never a trigger on the exchange that the desk shows as gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ca1_breakout_trigger_whose_answer_is_lost_is_not_left_on_the_exchange() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let params = EntryParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        level: 40.2,
        cross: None,
        usd: Some(200.0),
        size: None,
        risk_usd: None,
        style: hl_engines::breakout::EntryStyle::Ioc,
        trigger: hl_engines::breakout::TriggerMode::Exchange,
        cap_bps: None,
        rest_s: None,
        expires_in_s: None,
        exchange_stop: stop_loss(),
        protect: None,
    };
    mock.fail_exchange(502, 1, true);
    let handle = &desk.handle;
    let id = wait_for("the entry armed", || {
        let params = params.clone();
        async move {
            handle
                .request(ApiRequest::EntryStart(params))
                .await
                .ok()
                .and_then(|answer| answer["id"].as_u64())
        }
    })
    .await;
    wait_for("the trigger's request on the exchange", || async {
        (!mock.requests().is_empty()).then_some(())
    })
    .await;
    pause(5_000).await;
    let state = desk.state();
    let card = state["entries"]
        .as_array()
        .and_then(|e| e.iter().find(|e| e["id"] == id))
        .cloned()
        .unwrap_or(Value::Null);
    let live = card["state"] == "armed" || card["state"] == "waiting";
    let on_exchange = triggers(&mock, PERP_COIN)
        .iter()
        .filter(|o| o.is_buy && !o.reduce_only)
        .count();
    assert!(
        (live && on_exchange == 1) || (!live && on_exchange == 0),
        "the entry says {} ({}); the exchange holds {on_exchange} entry trigger(s): {}\nrequests: {:?}\n  {}",
        card["state"],
        card["reason"],
        holds(&mock, PERP_COIN),
        kinds(&mock),
        events(&card)
    );
    stop(desk).await;
}

// ---------------------------------------------------------------------------------------------------------------
// Passive TWAP and the Smart Router it works through
// ---------------------------------------------------------------------------------------------------------------

fn twap(mode: hl_engines::passive_twap::SliceMode) -> TwapParams {
    TwapParams {
        coin: PERP_COIN.into(),
        is_buy: true,
        usd: None,
        size: Some(1.5),
        duration_min: 1.0,
        slice_interval_s: Some(10.0),
        randomize: false,
        price_guard: None,
        mode,
        max_spread_bps: None,
        split: false,
        offset_ticks: 0,
        max_chase_bps: 2_000.0,
        shield_enabled: Some(false),
        exchange_stop: stop_loss(),
        adaptive: None,
        far_px: None,
        leave_rest: false,
    }
}

fn twap_card(state: &Value, id: u64) -> Value {
    state["twaps"]
        .as_array()
        .and_then(|t| t.iter().find(|t| t["id"] == id))
        .cloned()
        .unwrap_or(Value::Null)
}

/// Control (Passive TWAP: a slice). The first slice of a TWAP is answered 502 while it rests and is filled before the
/// desk has heard anything. One fault. The TWAP counts the slice once: after it the account holds exactly what the
/// TWAP says it filled, with the stop for it, and at the end no more than the 1.5 asked for.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ca1_twap_slice_filled_while_its_answer_is_lost_is_counted_once() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    mock.fail_exchange(502, 1, true);
    mock.delay_answers(400);
    let id = desk
        .handle
        .request(ApiRequest::TwapStart(twap(
            hl_engines::passive_twap::SliceMode::StrictPassive,
        )))
        .await
        .expect("the TWAP starts")["id"]
        .as_u64()
        .unwrap();
    let first = resting_where(&mock, PERP_COIN, "the first slice", |o| {
        o.is_buy && o.px == d("40.01")
    })
    .await;
    mock.taker(PERP_COIN, false, "40.01", "50");
    mock.delay_answers(0);
    pause(5_000).await;
    let state = desk.state();
    let card = twap_card(&state, id);
    let long = mock.position(PERP_COIN);
    let stops: Decimal = triggers(&mock, PERP_COIN)
        .iter()
        .filter(|o| !o.is_buy && o.reduce_only)
        .map(|o| o.sz)
        .sum();
    let waiting: Decimal = resting(&mock, PERP_COIN)
        .iter()
        .filter(|o| o.is_buy)
        .map(|o| o.sz)
        .sum();
    assert!(
        long == first.sz && size(&card["filled_sz"]) == long && stops == long && long + waiting <= size(&card["released_sz"]),
        "the first slice was {}; the exchange holds: {}; the TWAP says filled {} released {}\nrequests: {:?}\n  {}",
        first.sz,
        holds(&mock, PERP_COIN),
        card["filled_sz"],
        card["released_sz"],
        kinds(&mock),
        events(&card)
    );
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    stop(desk).await;
}

/// Control (Smart Router: its own taker order). A TWAP in the catch-up mode: at 80 % of a window the router pulls the
/// passive order and takes what the schedule is behind by with an IOC. That IOC is answered 502 and was filled. One
/// fault. The router counts it once: the account holds what the TWAP says it filled, no more than was released.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ca1_router_catch_up_ioc_filled_while_its_answer_is_lost_is_counted_once() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let id = desk
        .handle
        .request(ApiRequest::TwapStart(twap(
            hl_engines::passive_twap::SliceMode::CatchUp,
        )))
        .await
        .expect("the TWAP starts")["id"]
        .as_u64()
        .unwrap();
    resting_where(&mock, PERP_COIN, "the first slice", |o| {
        o.is_buy && o.px == d("40.01")
    })
    .await;
    // the cancel of the passive order comes before the IOC: its answer is held, the fault goes in behind it
    mock.delay_answers(300);
    wait_for("the passive order pulled for the catch-up", || async {
        mock.requests()
            .iter()
            .any(|r| r.kind().starts_with("cancel"))
            .then_some(())
    })
    .await;
    mock.fail_exchange(502, 1, true);
    mock.delay_answers(0);
    wait_for("the catch-up IOC on the exchange", || async {
        mock.requests()
            .iter()
            .any(|r| r.status == 502)
            .then_some(())
    })
    .await;
    pause(4_000).await;
    let state = desk.state();
    let card = twap_card(&state, id);
    let long = mock.position(PERP_COIN);
    let lost = mock
        .requests()
        .into_iter()
        .find(|r| r.status == 502)
        .map(|r| r.action.to_string())
        .unwrap_or_default();
    let stops: Decimal = triggers(&mock, PERP_COIN)
        .iter()
        .filter(|o| !o.is_buy && o.reduce_only)
        .map(|o| o.sz)
        .sum();
    let waiting: Decimal = resting(&mock, PERP_COIN)
        .iter()
        .filter(|o| o.is_buy)
        .map(|o| o.sz)
        .sum();
    assert!(
        lost.contains("\"Ioc\"") && long > Decimal::ZERO && size(&card["filled_sz"]) == long && stops == long && long + waiting <= size(&card["released_sz"]),
        "the request that was answered 502: {lost}; the exchange holds: {}; the TWAP says filled {} released {}\nrequests: {:?}\n  {}",
        holds(&mock, PERP_COIN),
        card["filled_sz"],
        card["released_sz"],
        kinds(&mock),
        events(&card)
    );
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    stop(desk).await;
}

/// Control. The same two faults as F-14 on the first slice of a Passive TWAP of 1.5 HYPE over a minute: the slice
/// filled, its answer lost, the account's fills late. Every order of the TWAP that rests afterwards is filled, to the
/// end of its schedule. The late fill is taken off what is left to do: the account ends with no more than 1.5.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ca1_twap_whose_slice_answer_and_fills_are_late_still_ends_with_its_total() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    mock.fail_exchange(502, 1, true);
    mock.delay_answers(400);
    let mut params = twap(hl_engines::passive_twap::SliceMode::StrictPassive);
    params.exchange_stop = None;
    let id = desk
        .handle
        .request(ApiRequest::TwapStart(params))
        .await
        .expect("the TWAP starts")["id"]
        .as_u64()
        .unwrap();
    let first = resting_where(&mock, PERP_COIN, "the first slice", |o| {
        o.is_buy && o.px == d("40.01")
    })
    .await;
    fills_go_dark(&mock);
    mock.taker(PERP_COIN, false, "40.01", "50");
    mock.delay_answers(0);
    pause(4_500).await;
    let dark = holds(&mock, PERP_COIN);
    for round in 0..100 {
        if round == 1 {
            fills_come_back(&mock);
        }
        refill(&mock);
        mock.taker(PERP_COIN, false, "40.01", "50");
        pause(700).await;
        let card = twap_card(&desk.state(), id);
        if round > 5 && !card["outcome"].is_null() {
            break;
        }
    }
    pause(4_000).await;
    let state = desk.state();
    let card = twap_card(&state, id);
    assert!(
        mock.position(PERP_COIN) <= d("1.5"),
        "a TWAP of 1.5 HYPE (first slice {}); 4.5 s after the lost answer the exchange held: {dark}; in the end: {}; the TWAP says filled {} of {}\nalerts: {:?}\n  {}",
        first.sz,
        holds(&mock, PERP_COIN),
        card["filled_sz"],
        card["total_sz"],
        critical_alerts(&state),
        events(&card)
    );
    desk.handle.request(ApiRequest::CancelAll).await.unwrap();
    stop(desk).await;
}
