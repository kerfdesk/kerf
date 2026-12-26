// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The fills of a market over the last days (`GET /api/fills/history`): the merge of the exchange's
//! list with this session's fills as a pure function, the page-by-page read, what the core answers
//! from what it knows, and, against the mock exchange over real sockets, the whole route.

use super::fill_history_desk::{merge, parse_row, Pager, Row, LOADING, TTL_MS};
use super::mock_chaos_tests::{desk_on, stop};
use super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::{MockExchange, PERP_COIN};

const T0: u64 = 1_795_000_000_000;

fn row(tid: u64, t_ms: u64, coin: &str) -> Row {
    Row {
        tid,
        t_ms,
        coin: coin.into(),
        px: 100.0,
        sz: 1.0,
        buy: true,
        dir: "Open Long".into(),
        fee_usd: 0.05,
        closed_pnl: 0.0,
        oid: 0,
        maker: true,
        session: false,
    }
}

fn ids(merged: &[Row]) -> Vec<u64> {
    merged.iter().map(|r| r.tid).collect()
}

/// A fill as `userFillsByTime` lists it on the wire.
fn wire(tid: u64, time: u64, coin: &str, side: &str, px: &str, sz: &str) -> Value {
    json!({
        "coin": coin, "px": px, "sz": sz, "side": side, "time": time, "startPosition": "0.0",
        "dir": if side == "B" { "Open Long" } else { "Close Long" }, "closedPnl": "1.5", "hash": "0x0",
        "oid": 1_000 + tid, "crossed": false, "fee": "0.02", "tid": tid, "feeToken": "USDC",
    })
}

#[test]
fn a_fill_both_lists_have_appears_once_and_is_marked_as_the_sessions() {
    let exchange = vec![
        row(1, T0, "BTC"),
        row(2, T0 + 10, "BTC"),
        row(3, T0 + 20, "BTC"),
    ];
    let mut mine = row(2, T0 + 10, "BTC");
    mine.dir = "Buy".into();
    let merged = merge("BTC", &exchange, &[mine], 100);
    assert_eq!(ids(&merged.rows), vec![1, 2, 3]);
    assert!(!merged.truncated);
    let flags: Vec<bool> = merged.rows.iter().map(|r| r.session).collect();
    assert_eq!(flags, vec![false, true, false]);
    assert_eq!(
        merged.rows[1].dir, "Open Long",
        "the exchange's row is the one kept: its direction is only there"
    );
}

#[test]
fn the_same_order_time_price_and_size_is_the_same_fill_whatever_its_trade_id() {
    let mut listed = row(500, T0, "ETH");
    listed.oid = 77;
    let mut mine = row(9, T0, "ETH");
    mine.oid = 77;
    let merged = merge("ETH", &[listed.clone()], &[mine.clone()], 100);
    assert_eq!(merged.rows.len(), 1);
    assert!(merged.rows[0].session);
    assert_eq!(merged.rows[0].tid, 500);
    // another size, another time or another order is another fill
    for change in [
        |r: &mut Row| r.sz = 2.0,
        |r: &mut Row| r.t_ms += 1,
        |r: &mut Row| r.oid = 78,
        |r: &mut Row| r.px = 100.5,
    ] {
        let mut other = mine.clone();
        change(&mut other);
        assert_eq!(merge("ETH", &[listed.clone()], &[other], 100).rows.len(), 2);
    }
    // an order that is not known (0) never makes two fills one
    listed.oid = 0;
    mine.oid = 0;
    mine.tid = 9;
    assert_eq!(merge("ETH", &[listed], &[mine], 100).rows.len(), 2);
}

#[test]
fn a_session_fill_the_exchange_does_not_list_yet_is_added_in_its_place_in_time() {
    let exchange = vec![row(1, T0, "BTC"), row(3, T0 + 300, "BTC")];
    let merged = merge("BTC", &exchange, &[row(2, T0 + 100, "BTC")], 100);
    assert_eq!(ids(&merged.rows), vec![1, 2, 3]);
    assert_eq!(merged.rows.iter().filter(|r| r.session).count(), 1);
    assert!(merged.rows[1].session);
}

#[test]
fn the_result_is_in_time_order_with_ties_by_trade_id_whatever_the_input_order() {
    let exchange = vec![
        row(7, T0 + 5, "BTC"),
        row(4, T0 + 5, "BTC"),
        row(9, T0, "BTC"),
        row(2, T0 + 90, "BTC"),
    ];
    let merged = merge("BTC", &exchange, &[], 100);
    assert_eq!(ids(&merged.rows), vec![9, 4, 7, 2]);
}

#[test]
fn only_the_market_asked_for_is_kept_and_a_spot_name_works_the_same() {
    let exchange = vec![
        row(1, T0, "BTC"),
        row(2, T0 + 1, "@107"),
        row(3, T0 + 2, "xyz:NVDA"),
        row(4, T0 + 3, "@107"),
    ];
    assert_eq!(ids(&merge("@107", &exchange, &[], 100).rows), vec![2, 4]);
    assert_eq!(ids(&merge("xyz:NVDA", &exchange, &[], 100).rows), vec![3]);
    let mine = vec![row(8, T0 + 9, "@107"), row(9, T0 + 9, "BTC")];
    assert_eq!(
        ids(&merge("@107", &exchange, &mine, 100).rows),
        vec![2, 4, 8]
    );
    assert!(merge("@999", &exchange, &mine, 100).rows.is_empty());
}

#[test]
fn nothing_listed_is_an_empty_answer_not_a_failure() {
    let merged = merge("BTC", &[], &[], 100);
    assert!(merged.rows.is_empty());
    assert!(!merged.truncated);
}

#[test]
fn more_fills_than_the_limit_keep_the_newest_and_say_so() {
    let exchange: Vec<Row> = (1..=5).map(|i| row(i, T0 + i * 10, "BTC")).collect();
    let merged = merge("BTC", &exchange, &[], 3);
    assert_eq!(ids(&merged.rows), vec![3, 4, 5]);
    assert!(merged.truncated);
    let exact = merge("BTC", &exchange, &[], 5);
    assert_eq!(exact.rows.len(), 5);
    assert!(!exact.truncated, "as many as the limit is not more");
}

#[test]
fn the_fills_of_one_millisecond_that_two_pages_both_list_are_one() {
    let exchange = vec![
        row(1, T0, "BTC"),
        row(2, T0 + 1, "BTC"),
        row(2, T0 + 1, "BTC"),
        row(3, T0 + 1, "BTC"),
    ];
    assert_eq!(ids(&merge("BTC", &exchange, &[], 100).rows), vec![1, 2, 3]);
}

#[test]
fn a_row_of_the_wire_is_read_with_its_direction_fees_and_closed_pnl() {
    let perp = parse_row(&wire(42, T0, "BTC", "A", "65000.5", "0.01")).expect("a fill");
    assert_eq!(
        (perp.tid, perp.t_ms, perp.px, perp.sz),
        (42, T0, 65_000.5, 0.01)
    );
    assert_eq!(
        (perp.buy, perp.dir.as_str(), perp.maker, perp.oid),
        (false, "Close Long", true, 1_042)
    );
    assert_eq!((perp.fee_usd, perp.closed_pnl), (0.02, 1.5));
    // a spot buy pays its fee in the token it bought: valued at the fill's price
    let mut spot = wire(43, T0, "@107", "B", "20.0", "5.0");
    spot["fee"] = json!("0.002");
    spot["feeToken"] = json!("HYPE");
    spot["crossed"] = json!(true);
    spot.as_object_mut().unwrap().remove("dir");
    let spot = parse_row(&spot).expect("a spot fill");
    assert!((spot.fee_usd - 0.04).abs() < 1e-12, "{}", spot.fee_usd);
    assert_eq!((spot.dir.as_str(), spot.maker), ("Buy", false));
    // what is not a fill is skipped
    for broken in [
        json!({}),
        json!({ "coin": "BTC" }),
        wire(1, T0, "BTC", "X", "1", "1"),
        wire(1, T0, "BTC", "B", "0", "1"),
        wire(1, T0, "", "B", "1", "1"),
    ] {
        assert!(parse_row(&broken).is_none(), "{broken}");
    }
}

fn page_of(first_tid: u64, from: u64, count: usize, step: u64) -> Value {
    Value::Array(
        (0..count as u64)
            .map(|i| wire(first_tid + i, from + i * step, "BTC", "B", "100", "1"))
            .collect(),
    )
}

#[test]
fn a_short_page_ends_the_read_complete() {
    let mut pager = Pager::new(T0);
    assert_eq!(pager.next_start(), Some(T0));
    pager.take(&page_of(1, T0, 40, 10));
    assert_eq!(pager.next_start(), None);
    let read = pager.finish(None, false);
    assert_eq!(read.rows.len(), 40);
    assert!(read.complete);
}

#[test]
fn a_full_page_is_followed_by_the_next_from_its_newest_fill_and_the_overlap_is_dropped() {
    let mut pager = Pager::new(T0);
    pager.take(&page_of(1, T0, 2_000, 10));
    let newest = T0 + 1_999 * 10;
    assert_eq!(
        pager.next_start(),
        Some(newest),
        "the next page starts where this one ended"
    );
    // the exchange lists the newest fill again, then 100 more
    let mut next = vec![wire(2_000, newest, "BTC", "B", "100", "1")];
    next.extend((1..=100).map(|i| wire(2_000 + i, newest + i * 10, "BTC", "B", "100", "1")));
    pager.take(&Value::Array(next));
    assert_eq!(pager.next_start(), None);
    let read = pager.finish(None, false);
    assert!(read.complete);
    assert_eq!(
        read.rows.len(),
        2_100,
        "2,000 + 100, the repeated fill once"
    );
    assert!(read.rows.windows(2).all(|w| w[0].t_ms <= w[1].t_ms));
}

#[test]
fn a_full_page_that_cannot_move_on_and_too_many_pages_leave_the_read_incomplete() {
    // 2,000 fills in one millisecond: the next page would be the same page
    let mut stuck = Pager::new(T0);
    stuck.take(&page_of(1, T0, 2_000, 0));
    assert_eq!(stuck.next_start(), None);
    assert!(!stuck.finish(None, false).complete);
    // endless full pages stop at the cap
    let mut endless = Pager::new(T0);
    let mut start = T0;
    let mut pages = 0;
    while let Some(from) = endless.next_start() {
        pages += 1;
        endless.take(&page_of(pages * 10_000, from + 1, 2_000, 1));
        start = from;
    }
    assert!(start >= T0);
    assert_eq!(pages, 5, "five pages of 2,000 are all a read takes");
    assert!(!endless.finish(None, false).complete);
}

#[test]
fn a_failed_page_ends_the_read_with_what_came_before_it() {
    let mut pager = Pager::new(T0);
    pager.take(&page_of(1, T0, 2_000, 10));
    pager.fail();
    assert_eq!(pager.next_start(), None);
    let read = pager.finish(Some("no answer within 10 s".into()), false);
    assert!(!read.complete);
    assert_eq!(read.rows.len(), 2_000);
    assert_eq!(read.error.as_deref(), Some("no answer within 10 s"));
}

// ---- what the core answers from what it knows ----

fn account() -> hl_core::signing::Address {
    hl_core::signing::Address::from_hex("0x00000000000000000000000000000000000000a1")
        .expect("an address")
}

/// A session fill of the core's market, through the same path every fill takes.
#[allow(clippy::too_many_arguments)]
fn session_fill(
    core: &mut Core,
    coin: &str,
    tid: u64,
    oid: u64,
    is_buy: bool,
    px: &str,
    sz: &str,
    time_ms: u64,
) {
    core.record_fill(&Fill {
        coin: coin.into(),
        oid,
        cloid: None,
        tid,
        px: Decimal::from_str(px).unwrap(),
        sz: Decimal::from_str(sz).unwrap(),
        is_buy,
        fee: Some(0.03),
        builder_fee: Some(0.005),
        fee_base: None,
        crossed: false,
        time_ms,
    });
}

/// What a finished read of the account holds, as the task that reads it would hand over.
fn read_of(rows: Vec<Row>, complete: bool) -> super::fill_history_desk::HistoryRead {
    let mut pager = Pager::new(0);
    pager.take(&Value::Array(Vec::new()));
    let mut read = pager.finish(None, false);
    read.rows = rows;
    read.complete = complete;
    read
}

#[test]
fn without_an_account_the_answer_is_the_sessions_fills_and_says_why() {
    let (mut core, _rx, _ui) = offline_core(8);
    let coin = core.universe.markets[0].coin.clone();
    let t = now_ms();
    session_fill(&mut core, &coin, 11, 5, true, "10.5", "2", t - 2_000);
    session_fill(&mut core, &coin, 12, 6, false, "10.7", "1", t - 1_000);
    let answer = core.fill_history(&coin).unwrap();
    assert_eq!(answer["source"], "session");
    assert_eq!(answer["account"], Value::Null);
    assert_eq!(answer["truncated"], false);
    assert_eq!(answer["pending"], false);
    assert_eq!(
        answer["note"],
        "no account is bound to this desk: only this session's fills are shown"
    );
    let fills = answer["fills"].as_array().unwrap();
    assert_eq!(fills.len(), 2);
    let first = &fills[0];
    assert_eq!(
        (
            first["id"].as_str(),
            first["side"].as_str(),
            first["session"].as_bool()
        ),
        (Some("11"), Some("buy"), Some(true))
    );
    assert_eq!(
        (
            first["px"].as_f64(),
            first["sz"].as_f64(),
            first["fee_usd"].as_f64()
        ),
        (Some(10.5), Some(2.0), Some(0.03))
    );
    assert_eq!(
        (
            first["oid"].as_u64(),
            first["maker"].as_bool(),
            first["closed_pnl"].as_f64()
        ),
        (Some(5), Some(true), Some(0.0))
    );
    assert_eq!(fills[1]["side"], "sell");
    assert!(first["t_ms"].as_u64().unwrap() < fills[1]["t_ms"].as_u64().unwrap());
    // another market's fills never show here, and the market has to be one the desk knows
    let other = core.universe.markets[1].coin.clone();
    assert!(core.fill_history(&other).unwrap()["fills"]
        .as_array()
        .unwrap()
        .is_empty());
    assert_eq!(
        core.fill_history("NOPE").unwrap_err(),
        "unknown market NOPE"
    );
}

#[test]
fn an_account_but_no_connection_still_answers_with_the_session() {
    let (mut core, _rx, _ui) = offline_core(8);
    core.user = Some(account());
    let coin = core.universe.markets[0].coin.clone();
    let answer = core.fill_history(&coin).unwrap();
    assert_eq!(answer["source"], "session");
    assert_eq!(answer["account"], account().to_hex());
    assert_eq!(
        answer["note"],
        "the desk has no connection to Hyperliquid: only this session's fills are shown"
    );
}

#[test]
fn a_read_of_the_account_is_merged_with_the_session_and_kept_for_a_minute() {
    let (mut core, _rx, _ui) = offline_core(8);
    core.user = Some(account());
    core.offline = false;
    let coin = core.universe.markets[0].coin.clone();
    let t = now_ms();
    let mut listed = vec![
        row(101, t - 90_000, &coin),
        row(102, t - 80_000, &coin),
        row(103, t - 5_000, "OTHER"),
    ];
    listed[1].dir = "Close Long".into();
    listed[1].closed_pnl = 2.5;
    core.on_fill_history(account(), read_of(listed.clone(), true));
    // this session made fill 102 (the exchange lists it) and 104 (it does not yet)
    session_fill(&mut core, &coin, 102, 9, true, "100", "1", t - 80_000);
    session_fill(&mut core, &coin, 104, 10, false, "101", "1", t - 1_000);
    let answer = core.fill_history_at(&coin, t).unwrap();
    assert_eq!(answer["source"], "exchange");
    assert_eq!(answer["account"], account().to_hex());
    assert_eq!(answer["pending"], false);
    // (this desk is PAPER: its own fills are simulated, and the answer says that)
    assert_eq!(
        answer["note"],
        "PAPER: this session's simulated fills are listed with the account's real ones"
    );
    assert_eq!(answer["truncated"], false);
    let fills = answer["fills"].as_array().unwrap();
    let seen: Vec<(&str, bool)> = fills
        .iter()
        .map(|f| (f["id"].as_str().unwrap(), f["session"].as_bool().unwrap()))
        .collect();
    assert_eq!(seen, vec![("101", false), ("102", true), ("104", true)]);
    assert_eq!(fills[1]["dir"], "Close Long");
    assert_eq!(fills[1]["closed_pnl"], 2.5);
    // the window the read covers starts 30 days back, a day count the page can print
    assert_eq!(answer["from_ms"].as_u64(), Some(0), "the read's own start");
    // inside the minute nothing is asked again: no read is under way
    assert!(
        !core.fills_desk.in_flight(account()),
        "a fresh read is not read again"
    );
}

#[test]
fn a_read_that_is_still_under_way_is_pending_and_the_answer_says_it_is_loading() {
    let (mut core, _rx, _ui) = offline_core(8);
    core.user = Some(account());
    core.offline = false;
    let coin = core.universe.markets[0].coin.clone();
    let t = now_ms();
    session_fill(&mut core, &coin, 21, 3, true, "10.0", "1", t - 500);
    core.fills_desk.mark_in_flight(account(), t);
    let answer = core.fill_history_at(&coin, t + 100).unwrap();
    assert_eq!(answer["pending"], true);
    assert_eq!(answer["note"], LOADING);
    assert_eq!(answer["source"], "session", "what is known meanwhile");
    assert_eq!(answer["fills"].as_array().unwrap().len(), 1);
}

#[test]
fn a_failed_read_answers_with_the_session_and_the_reason_and_is_not_asked_again_at_once() {
    let (mut core, _rx, _ui) = offline_core(8);
    core.user = Some(account());
    core.offline = false;
    let coin = core.universe.markets[0].coin.clone();
    let t = now_ms();
    session_fill(&mut core, &coin, 31, 4, true, "10.0", "1", t - 500);
    let mut failed = read_of(Vec::new(), false);
    failed.error = Some("Hyperliquid answered 429 (too many requests)".into());
    failed.limited = true;
    core.fills_desk.mark_in_flight(account(), t);
    core.on_fill_history(account(), failed);
    let answer = core.fill_history_at(&coin, now_ms()).unwrap();
    assert_eq!(answer["source"], "session");
    assert_eq!(answer["pending"], false);
    assert_eq!(
        answer["note"],
        "the account's fills could not be read from Hyperliquid (Hyperliquid answered 429 (too many requests)): only this session's fills are shown"
    );
    assert_eq!(answer["fills"].as_array().unwrap().len(), 1);
    assert!(
        !core.fills_desk.in_flight(account()),
        "no new read inside the wait after a refusal"
    );
}

#[test]
fn a_read_that_hit_the_cap_or_the_limit_is_told_as_truncated() {
    let (mut core, _rx, _ui) = offline_core(8);
    core.user = Some(account());
    core.offline = false;
    let coin = core.universe.markets[0].coin.clone();
    let t = now_ms();
    // the exchange keeps 10,000 fills: a read that did not reach the end of the window
    core.on_fill_history(
        account(),
        read_of(
            vec![row(1, t - 9_000, &coin), row(2, t - 8_000, &coin)],
            false,
        ),
    );
    let cut = core.fill_history_at(&coin, t).unwrap();
    assert_eq!(cut["truncated"], true);
    assert_eq!(
        cut["from_ms"].as_u64(),
        Some(t - 9_000),
        "the answer starts where its first fill is"
    );
    assert!(cut["note"]
        .as_str()
        .unwrap()
        .starts_with("Hyperliquid keeps at most 10,000 fills per account"));
    // a complete read with more of this market than one answer holds
    let many: Vec<Row> = (0..2_100)
        .map(|i| row(10_000 + i, t - 3_000_000 + i * 10, &coin))
        .collect();
    core.on_fill_history(account(), read_of(many, true));
    let capped = core.fill_history_at(&coin, t).unwrap();
    assert_eq!(capped["truncated"], true);
    assert_eq!(capped["fills"].as_array().unwrap().len(), 2_000);
    assert_eq!(capped["fills"][1999]["id"], "12099", "the newest are kept");
    assert_eq!(
        capped["note"],
        "the newest 2000 fills of this market are shown"
    );
}

#[test]
fn paper_fills_listed_with_the_accounts_real_ones_are_told() {
    let (mut core, _rx, _ui) = offline_core(8);
    core.user = Some(account());
    core.offline = false;
    let coin = core.universe.markets[0].coin.clone();
    let t = now_ms();
    core.on_fill_history(account(), read_of(vec![row(1, t - 9_000, &coin)], true));
    session_fill(&mut core, &coin, 5, 5, true, "10.0", "1", t - 100);
    let answer = core.fill_history_at(&coin, t).unwrap();
    assert_eq!(answer["fills"].as_array().unwrap().len(), 2);
    assert_eq!(
        answer["note"],
        "PAPER: this session's simulated fills are listed with the account's real ones"
    );
}

// ---- the route's ground: the mock exchange over real sockets ----

async fn history(desk: &LiveDesk, coin: &str) -> Value {
    // the route's own loop in miniature: ask until the core stops saying it is reading
    wait_for("the account's fills", || async {
        let answer = desk
            .handle
            .request(ApiRequest::FillsHistory { coin: coin.into() })
            .await
            .ok()?;
        (answer["pending"] == false).then_some(answer)
    })
    .await
}

async fn fills_asked(mock: &MockExchange) -> u64 {
    mock.coverage()
        .info
        .get("userFillsByTime")
        .copied()
        .unwrap_or(0)
}

/// A taker order of $20 through the copier path; waits until the desk has the fill.
async fn trade(desk: &LiveDesk, mock: &MockExchange, is_buy: bool) {
    let before = mock.fills().len();
    desk.handle
        .request(ApiRequest::CopyOrder(CopyOrderParams {
            coin: PERP_COIN.into(),
            is_buy,
            reduce_sz: 0.0,
            open_sz: 0.5,
            slippage_bps: 100.0,
            max_order_usd: None,
            max_position_usd: None,
            source: "fill history test".into(),
        }))
        .await
        .unwrap();
    wait_for("the fill at the exchange", || async {
        (mock.fills().len() > before).then_some(())
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_route_returns_the_exchanges_fills_merged_with_the_sessions_once_each() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    // a fill from before this session: the exchange lists it, the desk never saw it
    let old_time = now_ms() - 3 * 24 * 3_600_000;
    mock.add_history_fill(PERP_COIN, true, "31.5", "2.0", old_time);
    trade(&desk, &mock, true).await;
    trade(&desk, &mock, false).await;
    let answer = history(&desk, PERP_COIN).await;
    assert_eq!(answer["source"], "exchange", "{answer}");
    assert_eq!(answer["coin"], PERP_COIN);
    assert!(
        answer["account"]
            .as_str()
            .is_some_and(|a| a.starts_with("0x") && a.len() == 42),
        "{answer}"
    );
    assert_eq!(answer["truncated"], false);
    let fills = answer["fills"].as_array().unwrap();
    assert_eq!(
        fills.len(),
        3,
        "the old fill and this session's two, each once: {answer}"
    );
    assert_eq!(fills[0]["t_ms"].as_u64(), Some(old_time));
    assert_eq!(fills[0]["session"], false);
    assert_eq!(
        (fills[0]["px"].as_f64(), fills[0]["sz"].as_f64()),
        (Some(31.5), Some(2.0))
    );
    assert!(
        fills[1]["session"] == true && fills[2]["session"] == true,
        "{answer}"
    );
    assert_eq!(fills[1]["side"], "buy");
    assert_eq!(fills[2]["side"], "sell");
    let times: Vec<u64> = fills.iter().map(|f| f["t_ms"].as_u64().unwrap()).collect();
    assert!(
        times.windows(2).all(|w| w[0] <= w[1]),
        "oldest first: {times:?}"
    );
    // the exchange's direction and closed P&L are on the fills it lists
    assert!(
        fills[2]["dir"]
            .as_str()
            .is_some_and(|d| d.contains("Close") || d.contains("Short") || d.contains("Sell")),
        "{}",
        fills[2]
    );
    // asked again at once: the read is kept, the exchange is not asked a second time
    let asked = fills_asked(&mock).await;
    assert!(asked >= 1);
    let again = history(&desk, PERP_COIN).await;
    assert_eq!(again["fills"], answer["fills"]);
    assert_eq!(fills_asked(&mock).await, asked, "kept for {TTL_MS} ms");
    stop(desk).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exchange_that_does_not_answer_leaves_the_sessions_fills_and_the_reason() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    trade(&desk, &mock, true).await;
    mock.fail_info("userFillsByTime", None, 500, 20);
    let answer = history(&desk, PERP_COIN).await;
    assert_eq!(answer["source"], "session", "{answer}");
    assert_eq!(answer["fills"].as_array().unwrap().len(), 1);
    assert!(
        answer["note"].as_str().is_some_and(
            |n| n.starts_with("the account's fills could not be read from Hyperliquid (")
        ),
        "{answer}"
    );
    // asked again straight away: not hammered, the same answer
    let asked = fills_asked(&mock).await;
    let again = history(&desk, PERP_COIN).await;
    assert_eq!(again["source"], "session");
    assert_eq!(
        fills_asked(&mock).await,
        asked,
        "the wait after a failure holds"
    );
    mock.heal_info();
    stop(desk).await;
}
