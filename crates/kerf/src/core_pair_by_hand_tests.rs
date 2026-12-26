// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A pair whose legs somebody closed outside of it (Close in Positions, another client): what the person buys on that
//! market afterwards is theirs, and neither the pair's close nor its stop takes it. The other half guards the cure: a
//! position that only looks gone (an account read empty, a fill that does not say where it started, the person's own
//! part sold) leaves the pair its legs and its stop.

use super::regression_tests::{ioc_filled, iocs_out};
use super::*;
use hl_core::ws::{Trade, UserFill};

fn dec(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

/// A pair open on paper: 20 of A long, 8.13 of B short, with a stop of `sl` % when asked.
fn open_pair(sl: Option<f64>) -> (Core, mpsc::UnboundedReceiver<CoreMsg>, u32, String, String) {
    let (mut core, mut rx, _ui) = offline_core(8);
    let (a, b) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&a, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&b, 24.6, 3)));
    let params = PairParams {
        entry: hl_engines::pairs_engine::PairEntry::Passive,
        hedge: hl_engines::pair_stats::PairHedge::Beta,
        leg_a: a.clone(),
        leg_b: b.clone(),
        long_spread: true,
        usd_per_leg: 200.0,
        beta: 1.0,
        tp_pct: None,
        sl_pct: sl,
        hedge_slippage_bps: 10.0,
        offset_ticks: 0,
        max_chase_bps: 500.0,
        slice_usd: None,
        close_mode: None,
        shield_enabled: Some(false),
        funding_guard: None,
        kind: PairKind::Spread,
    };
    let id = core.on_api(ApiRequest::PairStart(params)).unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    pump(&mut core, &mut rx);
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: a.clone(),
        side: "A".into(),
        px: dec("9.9"),
        sz: Decimal::from(1_000),
        time: now_ms(),
        tid: 1,
        users: None,
    }]));
    pump(&mut core, &mut rx);
    assert_eq!(core.pairs[&id].state(), PairState::Open);
    assert_eq!(
        (core.paper.position(&a), core.paper.position(&b)),
        (dec("20"), dec("-8.13"))
    );
    (core, rx, id, a, b)
}

/// Close in Positions, the whole of it.
fn close_by_hand(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, coin: &str) {
    core.on_api(ApiRequest::ClosePosition {
        coin: coin.to_string(),
        fraction: 1.0,
        maker: false,
    })
    .unwrap();
    pump(core, rx);
    assert_eq!(core.paper.position(coin), Decimal::ZERO, "closed by hand");
}

/// A trade of the account that no order of the desk made, as Hyperliquid tells it.
fn foreign_fill(tid: u64, coin: &str, is_buy: bool, sz: &str, start: Option<&str>) -> WsEvent {
    WsEvent::UserFills {
        is_snapshot: false,
        fills: vec![UserFill {
            coin: coin.to_string(),
            px: dec("10"),
            sz: dec(sz),
            side: if is_buy { "B" } else { "A" }.into(),
            time: now_ms(),
            oid: 900_000 + tid,
            tid: 900_000 + tid,
            crossed: true,
            fee: Decimal::ZERO,
            fee_token: None,
            builder_fee: None,
            cloid: None,
            closed_pnl: None,
            start_position: start.map(dec),
            dir: None,
            hash: None,
        }],
    }
}

fn ask_close(core: &mut Core, id: u32) {
    // a pair that ended by itself has nothing to close: refusing that is as good as doing nothing
    let _ = core.on_api(ApiRequest::PairClose {
        id,
        mode: Some(CloseMode::Taker),
    });
}

/// The price of a market moves and stays there: a pair's stop waits 750 ms before it believes a price.
fn price_holds(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    coin: &str,
    px: f64,
) -> Vec<ExecDone> {
    core.on_ws(WsEvent::Book(synthetic_book(coin, px, 3)));
    let mut sent = iocs_out(core, rx);
    std::thread::sleep(Duration::from_millis(1_000));
    core.on_ws(WsEvent::Book(synthetic_book(coin, px, 4)));
    core.on_tick();
    sent.extend(iocs_out(core, rx));
    sent
}

/// What the pair sent: (market, the words of the order).
fn sent(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) -> Vec<(String, String)> {
    iocs_out(core, rx)
        .into_iter()
        .map(|d| (d.coin.clone(), d.detail.clone()))
        .collect()
}

#[test]
fn a_pair_closed_by_hand_leaves_what_the_person_buys_next() {
    let (mut core, mut rx, id, a, b) = open_pair(None);
    close_by_hand(&mut core, &mut rx, &a);
    close_by_hand(&mut core, &mut rx, &b);
    core.send_ioc(Owner::Manual, &a, true, Decimal::from(5), false)
        .unwrap();
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.position(&a), dec("5"));
    ask_close(&mut core, id);
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.position(&a), dec("5"), "the person's own");
    assert_eq!(
        core.pairs[&id].state(),
        PairState::Closed,
        "{}",
        core.pairs[&id].snapshot().reason
    );
}

#[test]
fn the_stop_of_a_pair_closed_by_hand_leaves_what_the_person_buys_next() {
    let (mut core, mut rx, _id, a, b) = open_pair(Some(1.0));
    close_by_hand(&mut core, &mut rx, &a);
    close_by_hand(&mut core, &mut rx, &b);
    core.send_ioc(Owner::Manual, &a, true, Decimal::from(5), false)
        .unwrap();
    pump(&mut core, &mut rx);
    core.on_ws(WsEvent::Book(synthetic_book(&a, 9.5, 3)));
    pump(&mut core, &mut rx);
    std::thread::sleep(Duration::from_millis(1_000));
    core.on_ws(WsEvent::Book(synthetic_book(&a, 9.5, 4)));
    core.on_tick();
    pump(&mut core, &mut rx);
    assert_eq!(core.paper.position(&a), dec("5"), "the person's own");
}

#[test]
fn live_legs_closed_on_another_client_are_no_longer_the_pairs() {
    let (mut core, mut rx, id, a, b) = open_pair(None);
    core.exec_mode = ExecMode::Live;
    core.on_ws(foreign_fill(1, &a, false, "20", Some("20")));
    core.on_ws(foreign_fill(2, &b, true, "8.13", Some("-8.13")));
    core.on_ws(foreign_fill(3, &a, true, "5", Some("0")));
    ask_close(&mut core, id);
    assert_eq!(
        sent(&mut core, &mut rx),
        Vec::new(),
        "nothing of the pair is left"
    );
}

#[test]
fn live_one_leg_closed_elsewhere_leaves_the_other_with_its_stop() {
    let (mut core, mut rx, _id, a, b) = open_pair(Some(1.0));
    core.exec_mode = ExecMode::Live;
    core.on_ws(foreign_fill(1, &a, false, "20", Some("20")));
    core.on_ws(foreign_fill(2, &a, true, "5", Some("0")));
    // the short alone runs 10 % against the pair
    let sent: Vec<(String, String)> = price_holds(&mut core, &mut rx, &b, 27.06)
        .into_iter()
        .map(|d| (d.coin.clone(), d.detail.clone()))
        .collect();
    assert!(
        matches!(sent.as_slice(), [(coin, detail)] if *coin == b && detail.starts_with("BUY 8.13 ")),
        "{sent:?}"
    );
}

/// The guard of the cure: an account read empty is no proof. The stop of a pair that is there still closes both legs.
#[test]
fn live_an_account_read_empty_does_not_take_the_stop_off_a_pair() {
    let (mut core, mut rx, id, a, b) = open_pair(Some(1.0));
    core.exec_mode = ExecMode::Live;
    core.live_positions = Vec::new();
    core.on_tick();
    assert_eq!(core.pairs[&id].state(), PairState::Open);
    let mut coins: Vec<String> = price_holds(&mut core, &mut rx, &a, 9.5)
        .into_iter()
        .map(|d| d.coin)
        .collect();
    coins.sort();
    let mut both = vec![a, b];
    both.sort();
    assert_eq!(coins, both, "the stop closes both legs");
}

/// The guard of the cure: a trade that leaves the pair's leg on the account, or does not say where it started, takes
/// nothing from the pair.
#[test]
fn live_a_foreign_trade_that_leaves_the_leg_there_takes_nothing_from_the_pair() {
    for start in [Some("40"), None] {
        let (mut core, mut rx, id, a, b) = open_pair(None);
        core.exec_mode = ExecMode::Live;
        core.on_ws(foreign_fill(1, &a, false, "20", start));
        ask_close(&mut core, id);
        let (mut close_a, mut close_b) = (Vec::new(), Vec::new());
        for done in iocs_out(&mut core, &mut rx) {
            if done.coin == a {
                close_a.push(done);
            } else {
                assert_eq!(done.coin, b);
                close_b.push(done);
            }
        }
        assert_eq!((close_a.len(), close_b.len()), (1, 1), "start {start:?}");
        assert!(
            close_a[0].detail.starts_with("SELL 20 "),
            "{}",
            close_a[0].detail
        );
        ioc_filled(&mut core, close_a.remove(0), "20", "9.99");
        ioc_filled(&mut core, close_b.remove(0), "8.13", "24.61");
        assert_eq!(
            core.pairs[&id].state(),
            PairState::Closed,
            "start {start:?}"
        );
    }
}
