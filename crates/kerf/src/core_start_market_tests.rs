// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The start market and what a dead one is traded for (`core_start_market.rs`): the rules on the
//! core alone with explicit clocks, and the whole path on the mock exchange.

use super::mock_exchange_tests::{texts_shown, LiveDesk};
use super::start_market::{StartWatch, START_BOOK_GRACE_MS, WATCH_MS};
use super::*;
use crate::mock_exchange::{MockExchange, HIP3_STANDARD_COIN};

const DEAD: &str = "xyz:DEAD";

/// A core whose universe holds BTC, ETH and a HIP-3 market `DEAD` that is listed first. The
/// preferred list is set to put `DEAD` first (the shipped default is BTC itself, tested at the end
/// of this file): this is the trade-away path, which a pick that is not BTC still takes. The
/// default start market is `DEAD`, and the watch over it is armed at `t0`.
fn armed(with_btc: bool) -> (Core, u64) {
    let (mut core, _rx, _ui) = offline_core(4);
    let mut markets = synthetic_markets(4);
    let rename = |market: &mut hip3::Market, coin: &str| {
        market.coin = coin.into();
        market.name = coin.into();
    };
    rename(&mut markets[0], if with_btc { "BTC" } else { "SOL" });
    rename(&mut markets[1], DEAD);
    rename(&mut markets[2], "ETH");
    core.universe = Universe::from_markets(markets);
    core.selected = String::new();
    core.start_preferred = [DEAD, "BTC", "ETH"].map(String::from).to_vec();
    core.selected = core.default_start_market();
    assert_eq!(core.selected, DEAD);
    let t0 = now_ms();
    core.arm_start_market(t0);
    (core, t0)
}

/// A book of `bids` and `asks` as (price, size).
fn book(coin: &str, bids: &[(&str, &str)], asks: &[(&str, &str)]) -> L2Book {
    let side = |levels: &[(&str, &str)]| -> Vec<Value> {
        levels
            .iter()
            .map(|(px, sz)| json!({ "px": px, "sz": sz, "n": 1 }))
            .collect()
    };
    L2Book::from_wire(json!({ "coin": coin, "time": 1, "levels": [side(bids), side(asks)] }))
        .unwrap()
}

/// When the first book frame of the watched market came in.
fn book_at(core: &Core) -> u64 {
    match &core.start_watch {
        StartWatch::Watching {
            book_ms: Some(at), ..
        } => *at,
        other => panic!("no book frame seen yet: {other:?}"),
    }
}

fn start_lines(core: &Core) -> Vec<String> {
    core.exec_log
        .iter()
        .filter(|row| row.detail.starts_with("start market "))
        .map(|row| row.detail.clone())
        .collect()
}

#[test]
fn the_default_is_the_first_listed_market_that_is_not_delisted() {
    let (mut core, _) = armed(true);
    assert_eq!(core.default_start_market(), DEAD);
    core.universe.get_mut(DEAD).unwrap().is_delisted = true;
    assert_eq!(core.default_start_market(), "BTC");
    core.start_preferred = vec!["not-listed".into()];
    assert_eq!(
        core.default_start_market(),
        core.universe.markets[0].coin,
        "nothing preferred is listed: the first market there is"
    );
}

/// The rule of T-012: no bid or no ask a few seconds after the book answered - BTC instead, and
/// one line that says why. Before the grace is over nothing moves.
#[test]
fn a_one_sided_book_opens_btc_once_the_grace_is_over() {
    let (mut core, t0) = armed(true);
    core.on_ws(WsEvent::Book(book(DEAD, &[("247.12", "0.195")], &[])));
    let seen = book_at(&core);
    core.start_market_tick(seen + START_BOOK_GRACE_MS - 1);
    assert_eq!(core.selected, DEAD, "the book was judged too early");
    assert!(start_lines(&core).is_empty());
    core.start_market_tick(seen + START_BOOK_GRACE_MS);
    assert_eq!(core.selected, "BTC");
    assert_eq!(
        start_lines(&core),
        ["start market xyz:DEAD has no two-sided book on mainnet: opened BTC"]
    );
    assert_eq!(core.start_watch, StartWatch::Off);
    // once: a later tick, a later empty candle history, another arming - nothing happens again
    core.start_market_tick(seen + 10 * START_BOOK_GRACE_MS);
    core.start_watch_candles(DEAD, true, seen + 10 * START_BOOK_GRACE_MS);
    core.arm_start_market(t0 + 1);
    assert_eq!(core.start_watch, StartWatch::Off);
    assert_eq!(start_lines(&core).len(), 1);
    assert_eq!(core.selected, "BTC");
}

/// The dead market of testnet: a bid at 247 and an ask at 500 (6,769 bps), nothing behind them.
#[test]
fn a_spread_nobody_can_trade_across_opens_btc() {
    let (mut core, _) = armed(true);
    core.on_ws(WsEvent::Book(book(
        DEAD,
        &[("247.12", "0.195"), ("244.67", "0.3"), ("120.0", "1.0")],
        &[("500.0", "0.1")],
    )));
    core.start_market_tick(book_at(&core) + START_BOOK_GRACE_MS);
    assert_eq!(core.selected, "BTC");
    let lines = start_lines(&core);
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(
        lines[0].starts_with("start market xyz:DEAD has a spread of 6769 bps")
            && lines[0].ends_with("on mainnet: opened BTC"),
        "{}",
        lines[0]
    );
}

#[test]
fn a_healthy_book_is_left_alone_and_judged_once() {
    let (mut core, _) = armed(true);
    core.on_ws(WsEvent::Book(book(
        DEAD,
        &[("99.95", "5")],
        &[("100.05", "5")],
    )));
    let seen = book_at(&core);
    core.start_market_tick(seen + START_BOOK_GRACE_MS);
    assert_eq!(core.selected, DEAD);
    assert!(start_lines(&core).is_empty());
    // judged once: a moment later the same book is one-sided, as a live market's can be
    core.on_ws(WsEvent::Book(book(DEAD, &[("99.95", "5")], &[])));
    core.start_market_tick(seen + 2 * START_BOOK_GRACE_MS);
    assert_eq!(
        core.selected, DEAD,
        "a live market is not moved over a quiet moment"
    );
    // a book that never came is no verdict either
    let (mut core, _) = armed(true);
    core.start_market_tick(now_ms() + START_BOOK_GRACE_MS * 3);
    assert_eq!(core.selected, DEAD);
}

#[test]
fn an_empty_candle_history_opens_btc_and_a_full_one_does_not() {
    let (mut core, _) = armed(true);
    core.start_watch_candles(DEAD, false, now_ms());
    core.start_watch_candles("ETH", true, now_ms());
    assert_eq!(
        core.selected, DEAD,
        "candles of another market, or some candles: nothing"
    );
    core.start_watch_candles(DEAD, true, now_ms());
    assert_eq!(core.selected, "BTC");
    assert_eq!(
        start_lines(&core),
        ["start market xyz:DEAD has no candles on mainnet: opened BTC"]
    );
}

/// A market the person picks is theirs, dead or not, whenever they pick it.
#[test]
fn a_market_picked_by_hand_is_never_overridden() {
    let (mut core, _) = armed(true);
    core.on_ws(WsEvent::Book(book(DEAD, &[("247.12", "0.195")], &[])));
    let seen = book_at(&core);
    core.on_api(ApiRequest::Select { coin: DEAD.into() })
        .unwrap();
    assert_eq!(core.start_watch, StartWatch::Off, "any pick ends the watch");
    core.start_market_tick(seen + START_BOOK_GRACE_MS);
    core.start_watch_candles(DEAD, true, seen + START_BOOK_GRACE_MS);
    assert_eq!(core.selected, DEAD);
    assert!(start_lines(&core).is_empty());
}

#[test]
fn nothing_moves_when_btc_is_missing_or_is_the_pick_or_the_watch_ran_out() {
    // BTC is not listed: the dead market stays
    let (mut core, _) = armed(false);
    assert_eq!(core.start_watch, StartWatch::Off);
    core.on_ws(WsEvent::Book(book(DEAD, &[("247.12", "0.195")], &[])));
    core.start_watch_candles(DEAD, true, now_ms());
    assert_eq!(core.selected, DEAD);
    // BTC is delisted
    let (mut core, _) = armed(true);
    core.universe.get_mut("BTC").unwrap().is_delisted = true;
    core.start_watch = StartWatch::Off;
    core.start_watch_done = false;
    core.arm_start_market(now_ms());
    assert_eq!(core.start_watch, StartWatch::Off);
    // BTC is the pick (nothing listed before it): nowhere to go
    let (mut core, _) = armed(true);
    core.start_watch = StartWatch::Off;
    core.start_watch_done = false;
    core.selected = "BTC".into();
    core.arm_start_market(now_ms());
    assert_eq!(core.start_watch, StartWatch::Off);
    // the watch runs out: a dead book seen later is the person's to deal with
    let (mut core, t0) = armed(true);
    core.start_market_tick(t0 + WATCH_MS + 1);
    assert_eq!(core.start_watch, StartWatch::Off);
    core.start_watch_candles(DEAD, true, t0 + WATCH_MS + 2);
    assert_eq!(core.selected, DEAD);
    assert!(start_lines(&core).is_empty());
}

// --- the whole path on the mock exchange ---

/// A desk whose start market is `xyz:STD` (then BTC), on a mock that `prepare` set up first.
async fn desk_starting_on_std(
    prepare: impl FnOnce(&MockExchange),
    grace_ms: u64,
) -> (MockExchange, LiveDesk) {
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    prepare(&mock);
    let dir = std::env::temp_dir().join(format!(
        "kerf-start-market-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let desk = LiveDesk::start_tweaked(&mock, user, agent, dir, |core| {
        core.start_preferred = [HIP3_STANDARD_COIN, "BTC", "ETH"]
            .map(String::from)
            .to_vec();
        core.start_grace_ms = grace_ms;
    });
    (mock, desk)
}

fn selected_coin(state: &Value) -> Option<&str> {
    state["selected"]["coin"].as_str()
}

fn start_texts(state: &Value) -> Vec<String> {
    texts_shown(state)
        .into_iter()
        .filter(|text| text.starts_with("start market "))
        .collect()
}

/// A start market whose book has no ask - on the mock, like testnet's `xyz:NVDA` - is traded for
/// BTC a moment after its book answered, with one line saying why.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_start_market_without_an_ask_opens_btc_on_the_mock() {
    let (_mock, desk) = desk_starting_on_std(
        |mock| mock.set_book(HIP3_STANDARD_COIN, &[("99.9", "5")], &[]),
        400,
    )
    .await;
    let state = desk
        .state_where("BTC opened in place of the dead start market", |s| {
            selected_coin(s) == Some("BTC") && !start_texts(s).is_empty()
        })
        .await;
    assert_eq!(
        start_texts(&state),
        ["start market xyz:STD has no two-sided book on testnet: opened BTC"],
        "one line, once"
    );
}

/// A healthy start market stays. The desk is given far more than the grace to move it: the book
/// is judged, and a quiet desk has no event to wait for, so the test watches for a bounded time.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_healthy_start_market_stays_on_the_mock() {
    let (mock, desk) = desk_starting_on_std(
        |mock| {
            mock.set_candles(
                HIP3_STANDARD_COIN,
                &[(1_700_000_000_000, 100.0, 101.0, 99.0, 100.5, 10.0)],
            );
        },
        400,
    )
    .await;
    desk.state_where("the start market selected", |s| {
        selected_coin(s) == Some(HIP3_STANDARD_COIN)
    })
    .await;
    // a chart asks for the candles of the market, as the page does within seconds of opening
    desk.handle
        .request(ApiRequest::Candles {
            coin: HIP3_STANDARD_COIN.into(),
            interval: hl_core::candles::Interval::M1,
            limit: 10,
        })
        .await
        .expect("candles");
    let judged_by = Instant::now() + Duration::from_millis(400 + 2_500);
    while Instant::now() < judged_by {
        let state = desk.state();
        assert_eq!(selected_coin(&state), Some(HIP3_STANDARD_COIN), "{state}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let state = desk.state();
    assert!(start_texts(&state).is_empty(), "{:?}", start_texts(&state));
    assert!(mock.bbo(HIP3_STANDARD_COIN).0.is_some());
}

/// A dead market the person picks themselves is theirs: the desk came up on it by default, the
/// person clicks it before its book is judged, and it stays - the grace and then some.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dead_market_picked_by_hand_stays_on_the_mock() {
    let (_mock, desk) = desk_starting_on_std(
        |mock| mock.set_book(HIP3_STANDARD_COIN, &[("99.9", "5")], &[]),
        2_500,
    )
    .await;
    super::mock_exchange_tests::wait_for(
        "the markets are known, so a market can be picked",
        || async {
            desk.handle
                .request(ApiRequest::Select {
                    coin: HIP3_STANDARD_COIN.into(),
                })
                .await
                .ok()
        },
    )
    .await;
    let judged_by = Instant::now() + Duration::from_millis(2_500 + 3_000);
    while Instant::now() < judged_by {
        let state = desk.state();
        assert!(
            selected_coin(&state) != Some("BTC"),
            "the pick of the person was overridden: {state}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let state = desk
        .state_where("the hand-picked market shown", |s| {
            selected_coin(s) == Some(HIP3_STANDARD_COIN)
        })
        .await;
    assert!(start_texts(&state).is_empty(), "{:?}", start_texts(&state));
}

// ---- BTC is the market a fresh desk opens on (v1.2.3)

/// A core whose universe lists the markets of the real default list, BTC last of the listed order.
fn core_listing(coins: &[&str]) -> Core {
    let (mut core, _rx, _ui) = offline_core(4);
    let mut markets = synthetic_markets(coins.len().max(4));
    for (market, coin) in markets.iter_mut().zip(coins) {
        market.coin = (*coin).into();
        market.name = (*coin).into();
    }
    core.universe = Universe::from_markets(markets);
    core.selected = String::new();
    core
}

/// The owner's decision: a fresh desk opens on BTC, not on a HIP-3 stock perp. The list is the one
/// the desk is built with (nothing set by a test).
#[test]
fn a_fresh_desk_opens_on_btc_even_when_the_hip3_markets_are_listed_first() {
    assert_eq!(START_MARKETS[0], "BTC");
    let mut core = core_listing(&["xyz:NVDA", "xyz:XYZ100", "ETH", "BTC"]);
    assert_eq!(
        core.start_preferred,
        START_MARKETS.map(String::from).to_vec(),
        "the core is built with the shipped list"
    );
    core.selected = core.default_start_market();
    assert_eq!(core.selected, "BTC");
    // BTC is alive: nothing is watched, nothing is traded away
    core.arm_start_market(now_ms());
    assert_eq!(core.start_watch, StartWatch::Off);
    assert!(start_lines(&core).is_empty());
}

/// Without BTC (a venue that does not list it, or a delisted one) the next of the list is taken:
/// ETH, then the two HIP-3 markets that used to lead.
#[test]
fn without_btc_the_next_market_of_the_list_is_the_default() {
    let mut core = core_listing(&["xyz:XYZ100", "xyz:NVDA", "ETH", "BTC"]);
    core.universe.get_mut("BTC").unwrap().is_delisted = true;
    assert_eq!(core.default_start_market(), "ETH");
    core.universe.get_mut("ETH").unwrap().is_delisted = true;
    assert_eq!(core.default_start_market(), "xyz:NVDA");
    core.universe.get_mut("xyz:NVDA").unwrap().is_delisted = true;
    assert_eq!(core.default_start_market(), "xyz:XYZ100");
}
