// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The rules of `edge.rs` on a working Smart Maker order: each one moves the order back or leaves
//! it where it is, each is off unless asked for, and none of them takes.

use super::*;
use serde_json::json;
use std::str::FromStr;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

fn spec() -> MarketSpec {
    MarketSpec {
        coin: "xyz:NVDA".into(),
        asset_id: 110_002,
        sz_decimals: 3,
        taker_fee: 0.00009,
        maker_fee: 0.00003,
        spot: false,
    }
}

fn book(bids: &[(&str, &str)], asks: &[(&str, &str)]) -> L2Book {
    let side = |levels: &[(&str, &str)]| -> Vec<serde_json::Value> {
        levels
            .iter()
            .map(|(px, sz)| json!({ "px": px, "sz": sz, "n": 2 }))
            .collect()
    };
    L2Book::from_wire(json!({ "coin": "xyz:NVDA", "time": 1, "levels": [side(bids), side(asks)] }))
        .unwrap()
}

fn level_book() -> L2Book {
    book(
        &[("141.64", "100"), ("141.63", "200")],
        &[("141.66", "100"), ("141.67", "300")],
    )
}

fn chase(edge: EdgeConfig) -> MakerChase {
    let mut cfg = ChaseConfig::new("xyz:NVDA", true, d("10"));
    cfg.shield.enabled = false;
    cfg.min_requote_ms = 200;
    cfg.edge = edge.checked().unwrap();
    MakerChase::new(7, cfg, spec(), 0)
}

/// The price of the one post-only order of `cmds`, resting from now on.
fn placed(c: &mut MakerChase, cmds: &[ExecCmd], now: u64) -> Decimal {
    match cmds {
        [ExecCmd::Place {
            req_id,
            px,
            tif: Tif::Alo,
            ..
        }] => {
            let after = c.on_exec_result(
                *req_id,
                ExecResult::Resting { oid: 501 },
                Timing::default(),
                now,
            );
            assert!(after.is_empty(), "{after:?}");
            *px
        }
        other => panic!("expected one post-only order, got {other:?}"),
    }
}

/// The price the one modify of `cmds` moves the order to, accepted by the exchange.
fn moved(c: &mut MakerChase, cmds: &[ExecCmd], oid: u64, now: u64) -> Decimal {
    match cmds {
        [ExecCmd::Modify { req_id, px, .. }] => {
            let after =
                c.on_exec_result(*req_id, ExecResult::Resting { oid }, Timing::default(), now);
            assert!(after.is_empty(), "{after:?}");
            *px
        }
        other => panic!("expected one modify, got {other:?}"),
    }
}

fn sell_print(tid: u64, px: &str, sz: &str, time: u64) -> Trade {
    Trade {
        coin: "xyz:NVDA".into(),
        side: "A".into(),
        px: d(px),
        sz: d(sz),
        time,
        tid,
        users: None,
    }
}

#[test]
fn with_no_rule_asked_for_the_order_is_the_order_of_1_2() {
    let mut c = chase(EdgeConfig::default());
    // a book that leans hard against a buy, a move of the leading venue, a burst of sells
    let leaning = book(
        &[("141.64", "5"), ("141.63", "200")],
        &[("141.66", "500"), ("141.67", "300")],
    );
    let first = c.on_book(&leaning, 1_000);
    assert_eq!(placed(&mut c, &first, 1_010), d("141.64"));
    assert!(c.on_lead_move(25.0, 1_100).is_empty());
    for tid in 0..40 {
        c.on_trade(&sell_print(tid, "141.64", "1", 7_000 + tid), 7_000 + tid);
    }
    assert!(c.on_tick(8_000).is_empty());
    assert_eq!(c.edge_stats(), EdgeStats::default());
}

#[test]
fn lean_the_order_rests_a_tick_back_while_the_top_of_the_book_leans_against_it() {
    let mut c = chase(EdgeConfig {
        lean_against: Some(0.6),
        ..EdgeConfig::default()
    });
    // 20 at the bid against 100 at the ask: (100 - 20) / 120 = 0.67
    let leaning = book(
        &[("141.64", "20"), ("141.63", "200")],
        &[("141.66", "100"), ("141.67", "300")],
    );
    let first = c.on_book(&leaning, 1_000);
    assert_eq!(
        placed(&mut c, &first, 1_010),
        d("141.63"),
        "a tick behind the bid"
    );
    assert_eq!(c.edge_stats().leans, 1);
    // still leaning, though less (0.43 is above half the limit): it stays
    let less = book(
        &[("141.64", "40"), ("141.63", "210")],
        &[("141.66", "100"), ("141.67", "300")],
    );
    assert!(c.on_book(&less, 2_000).is_empty());
    // the book is level again: back to the bid
    let level = book(
        &[("141.64", "100"), ("141.63", "210")],
        &[("141.66", "100"), ("141.67", "300")],
    );
    let back = c.on_book(&level, 3_000);
    assert_eq!(moved(&mut c, &back, 502, 3_010), d("141.64"));
    assert_eq!(c.edge_stats().leans, 1);
    assert!(c.taking().is_none());
}

#[test]
fn lead_the_order_steps_back_by_the_move_of_the_leading_venue_and_returns() {
    let mut c = chase(EdgeConfig {
        lead_shift_bps: Some(1.5),
        lead_hold_ms: 1_500,
        ..EdgeConfig::default()
    });
    let first = c.on_book(&level_book(), 1_000);
    assert_eq!(placed(&mut c, &first, 1_010), d("141.64"));
    // short of the limit: nothing
    assert!(c.on_lead_move(1.4, 1_500).is_empty());
    assert!(c.on_lead_move(f64::NAN, 1_500).is_empty());
    // 2 bps of 141.64 is 2.8 ticks of 0.01: three ticks and one more, at once (no throttle)
    let back = c.on_lead_move(2.0, 1_600);
    assert_eq!(moved(&mut c, &back, 502, 1_610), d("141.60"));
    assert_eq!(c.edge_stats().leads, 1);
    // the venue keeps moving: the hold is extended, the same step back is not counted again
    assert!(c.on_lead_move(1.6, 2_000).is_empty());
    assert_eq!(c.edge_stats().leads, 1);
    assert!(
        c.on_book(&level_book(), 3_000).is_empty(),
        "held until 3,500"
    );
    let again = c.on_book(&level_book(), 3_600);
    assert_eq!(
        moved(&mut c, &again, 503, 3_610),
        d("141.64"),
        "back at the bid"
    );
    // a paused order and one being canceled are left alone
    c.set_paused(true, 4_000);
    assert!(c.on_lead_move(9.0, 4_100).is_empty());
    assert_eq!(c.edge_stats().leads, 1);
}

#[test]
fn lead_a_large_move_sends_the_order_back_no_further_than_the_cap() {
    let mut c = chase(EdgeConfig {
        lead_shift_bps: Some(1.5),
        ..EdgeConfig::default()
    });
    let first = c.on_book(&level_book(), 1_000);
    assert_eq!(placed(&mut c, &first, 1_010), d("141.64"));
    let back = c.on_lead_move(500.0, 1_600);
    assert_eq!(
        moved(&mut c, &back, 502, 1_610),
        d("141.64") - d("0.01") * Decimal::from(crate::edge::MAX_LEAD_TICKS)
    );
}

/// A tape busy enough for a forecast: the mid moves and sellers hit the bid, for seven seconds.
fn busy_tape(c: &mut MakerChase, from: u64) -> u64 {
    let wide = book(
        &[("141.64", "100"), ("141.63", "200")],
        &[("141.67", "100"), ("141.68", "300")],
    );
    let mut now = from;
    for step in 0..28u64 {
        now = from + step * 250;
        let shown = if step % 2 == 0 {
            level_book()
        } else {
            wide.clone()
        };
        assert!(c.on_book(&shown, now).is_empty(), "the bid has not moved");
        c.on_trade(&sell_print(step, "141.64", "20", now), now);
    }
    now
}

#[test]
fn hold_the_order_keeps_its_place_while_a_fill_is_likely_where_it_rests() {
    let outbid = book(
        &[("141.65", "3"), ("141.64", "100")],
        &[("141.67", "100"), ("141.68", "300")],
    );
    // without the rule the order follows the bid
    let mut plain = chase(EdgeConfig::default());
    let first = plain.on_book(&level_book(), 1_000);
    assert_eq!(placed(&mut plain, &first, 1_010), d("141.64"));
    let now = busy_tape(&mut plain, 1_250);
    let follow = plain.on_book(&outbid, now + 250);
    assert_eq!(moved(&mut plain, &follow, 502, now + 260), d("141.65"));

    let mut c = chase(EdgeConfig {
        hold_above: Some(0.3),
        ..EdgeConfig::default()
    });
    let first = c.on_book(&level_book(), 1_000);
    assert_eq!(placed(&mut c, &first, 1_010), d("141.64"));
    let now = busy_tape(&mut c, 1_250);
    assert!(
        c.on_book(&outbid, now + 250).is_empty(),
        "it keeps its place in the queue"
    );
    let chance = c.forecast(now + 250).expect("a forecast").p30;
    assert!(chance >= 0.3, "{chance}");
    assert!(c.on_tick(now + 600).is_empty());
    assert_eq!(c.edge_stats().holds, 1, "one stretch, counted once");
    // the market walks away: the chance is gone, and the order follows
    let gone = book(
        &[("141.95", "50"), ("141.94", "100")],
        &[("141.97", "100"), ("141.98", "300")],
    );
    let follow = c.on_book(&gone, now + 1_000);
    assert_eq!(moved(&mut c, &follow, 502, now + 1_010), d("141.95"));
}

#[test]
fn thin_the_order_joins_the_first_price_that_holds_enough_and_stays_once_it_is_there() {
    // 10 to buy, and a price is worth joining when it holds 2 x 10
    let mut c = chase(EdgeConfig {
        thin_touch: Some(2.0),
        ..EdgeConfig::default()
    });
    let thin = book(
        &[("141.64", "3"), ("141.63", "8"), ("141.62", "400")],
        &[("141.66", "100"), ("141.67", "300")],
    );
    let first = c.on_book(&thin, 1_000);
    assert_eq!(
        placed(&mut c, &first, 1_010),
        d("141.62"),
        "past the two thin prices"
    );
    assert_eq!(c.edge_stats().thins, 1);
    // the best price fills up: the order joins it
    let filled_up = book(
        &[("141.64", "60"), ("141.63", "8"), ("141.62", "410")],
        &[("141.66", "100"), ("141.67", "300")],
    );
    let up = c.on_book(&filled_up, 2_000);
    assert_eq!(moved(&mut c, &up, 502, 2_010), d("141.64"));
    // those ahead of it leave: it is at the front of its price now, and it stays
    let alone = book(
        &[("141.64", "12"), ("141.63", "8"), ("141.62", "400")],
        &[("141.66", "100"), ("141.67", "300")],
    );
    assert!(c.on_book(&alone, 3_000).is_empty());
    assert_eq!(c.edge_stats().thins, 1);
    // no price of the three holds enough: the last of them
    let mut d3 = chase(EdgeConfig {
        thin_touch: Some(50.0),
        ..EdgeConfig::default()
    });
    let first = d3.on_book(&thin, 1_000);
    assert_eq!(placed(&mut d3, &first, 1_010), d("141.62"));
}

#[test]
fn settle_the_order_follows_a_new_best_price_only_once_it_has_stood() {
    let mut c = chase(EdgeConfig {
        follow_after_ms: Some(1_000),
        ..EdgeConfig::default()
    });
    let first = c.on_book(&level_book(), 1_000);
    assert_eq!(placed(&mut c, &first, 1_010), d("141.64"));
    let outbid = book(
        &[("141.65", "3"), ("141.64", "110")],
        &[("141.67", "100"), ("141.68", "300")],
    );
    assert!(
        c.on_book(&outbid, 2_000).is_empty(),
        "a new best price: wait"
    );
    assert!(c.on_tick(2_900).is_empty());
    // it went away again: nothing was moved, and the next one starts its own wait
    assert!(c.on_book(&level_book(), 2_950).is_empty());
    assert!(c.on_book(&outbid, 3_500).is_empty());
    assert!(c.on_tick(4_400).is_empty());
    let follow = c.on_tick(4_500);
    assert_eq!(moved(&mut c, &follow, 502, 4_510), d("141.65"));
    assert_eq!(c.edge_stats().settles, 2);
    // a step back is never delayed
    let thin = book(
        &[("141.60", "50"), ("141.59", "100")],
        &[("141.62", "100"), ("141.63", "300")],
    );
    let back = c.on_book(&thin, 5_000);
    assert!(
        matches!(back.as_slice(), [ExecCmd::Modify { px, .. }] if *px == d("141.60")),
        "{back:?}"
    );
}

#[test]
fn hold_never_keeps_an_order_from_stepping_back() {
    let mut c = chase(EdgeConfig {
        hold_above: Some(0.3),
        lead_shift_bps: Some(1.5),
        ..EdgeConfig::default()
    });
    let first = c.on_book(&level_book(), 1_000);
    assert_eq!(placed(&mut c, &first, 1_010), d("141.64"));
    let now = busy_tape(&mut c, 1_250);
    let back = c.on_lead_move(2.0, now + 100);
    assert_eq!(moved(&mut c, &back, 502, now + 110), d("141.60"));
}

#[test]
fn burst_a_run_of_sells_far_above_the_usual_second_steps_a_buy_back_for_a_while() {
    let mut c = chase(EdgeConfig {
        burst_ratio: Some(5.0),
        burst_hold_ms: 2_000,
        ..EdgeConfig::default()
    });
    let first = c.on_book(&level_book(), 1_000);
    assert_eq!(placed(&mut c, &first, 1_010), d("141.64"));
    // a quiet tape: one small sell a second for eight seconds
    for second in 0..8u64 {
        let now = 1_500 + second * 1_000;
        c.on_trade(&sell_print(second, "141.64", "1", now), now);
        assert!(c.on_tick(now + 10).is_empty());
    }
    assert_eq!(c.edge_stats().bursts, 0);
    // buyers, however many, are with a buy
    for n in 0..6u64 {
        let mut print = sell_print(100 + n, "141.66", "30", 9_600 + n);
        print.side = "B".into();
        c.on_trade(&print, 9_600 + n);
    }
    assert!(c.on_tick(9_700).is_empty());
    // six sells of 10 within 50 ms: sixty in a second against one a second
    for n in 0..6u64 {
        c.on_trade(
            &sell_print(200 + n, "141.64", "10", 10_000 + n * 10),
            10_000 + n * 10,
        );
    }
    let back = c.on_tick(10_100);
    assert_eq!(
        moved(&mut c, &back, 502, 10_110),
        d("141.63"),
        "a tick back, with no throttle"
    );
    assert_eq!(c.edge_stats().bursts, 1);
    assert!(
        c.on_book(&level_book(), 11_500).is_empty(),
        "held for two seconds"
    );
    let again = c.on_book(&level_book(), 12_200);
    assert_eq!(moved(&mut c, &again, 503, 12_210), d("141.64"));
    assert!(c.taking().is_none());
}
