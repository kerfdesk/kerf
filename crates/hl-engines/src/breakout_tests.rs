// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use std::str::FromStr;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

/// Lot 0.01, tick 0.01 between 100 and 1000.
fn spec() -> MarketSpec {
    MarketSpec {
        coin: "TEST".into(),
        asset_id: 7,
        sz_decimals: 2,
        taker_fee: 0.00045,
        maker_fee: 0.00015,
        spot: false,
    }
}

fn config(is_buy: bool, cross: Cross, level: &str, sz: &str) -> EntryConfig {
    EntryConfig::new("TEST", is_buy, cross, d(level), d(sz))
}

fn stop(stop_px: Option<f64>, stop_pct: Option<f64>) -> BracketConfig {
    BracketConfig {
        stop_px,
        stop_pct,
        ..BracketConfig::default()
    }
}

/// A buy of 1 armed at 99 for a cross up through 100.
fn buy_up() -> BreakoutEntry {
    BreakoutEntry::new(1, config(true, Cross::Up, "100", "1"), spec(), 99.0, 1_000).unwrap()
}

/// Two readings beyond the level, far enough apart to confirm: what the second returns.
fn confirm(entry: &mut BreakoutEntry, price: f64, at: u64) -> Vec<ExecCmd> {
    assert!(
        entry.on_price(price, at).is_empty(),
        "one reading is no cross"
    );
    entry.on_price(price, at + CONFIRM_MS)
}

fn placed(commands: &[ExecCmd]) -> (bool, Decimal, Decimal, Tif, u64, Cloid) {
    match commands {
        [ExecCmd::Place {
            is_buy,
            px,
            sz,
            tif,
            reduce_only: false,
            req_id,
            cloid,
            ..
        }] => (*is_buy, *px, *sz, *tif, *req_id, *cloid),
        other => panic!("expected one order, got {other:?}"),
    }
}

fn fill(cloid: Cloid, px: &str, sz: &str, tid: u64) -> Fill {
    Fill {
        coin: "TEST".into(),
        oid: 77,
        cloid: Some(cloid),
        tid,
        px: d(px),
        sz: d(sz),
        is_buy: true,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: true,
        time_ms: 0,
    }
}

fn answer(entry: &mut BreakoutEntry, req_id: u64, result: ExecResult, at: u64) -> Vec<ExecCmd> {
    entry.on_exec_result(req_id, result, Timing::default(), at)
}

fn filled(total: &str, avg: &str) -> ExecResult {
    ExecResult::Filled {
        oid: 77,
        total_sz: d(total),
        avg_px: d(avg),
    }
}

#[test]
fn fires_for_every_side_and_direction() {
    // (buy, direction, armed at, crossing price, limit 20 bps from the level against the order)
    let cases = [
        (true, Cross::Up, 99.0, 100.05, "100.2"),
        (false, Cross::Down, 101.0, 99.95, "99.8"),
        (true, Cross::Down, 101.0, 99.95, "100.2"),
        (false, Cross::Up, 99.0, 100.05, "99.8"),
    ];
    for (is_buy, cross, start, through, limit) in cases {
        let mut entry =
            BreakoutEntry::new(1, config(is_buy, cross, "100", "1"), spec(), start, 1_000)
                .unwrap_or_else(|e| panic!("{is_buy} {cross:?}: {e}"));
        assert_eq!(entry.state(), EntryState::Waiting);
        assert!(entry.on_tick(1_050).is_empty());
        let commands = confirm(&mut entry, through, 2_000);
        let (side, px, sz, tif, _, cloid) = placed(&commands);
        assert_eq!(
            (side, px, sz, tif),
            (is_buy, d(limit), d("1"), Tif::Ioc),
            "{is_buy} {cross:?}"
        );
        assert_eq!(crate::parse_cloid(&cloid), Some((1, LEG_ORDER, 1)));
        assert_eq!(entry.state(), EntryState::Fired);
    }
    assert_eq!(Cross::natural(true), Cross::Up);
    assert_eq!(Cross::natural(false), Cross::Down);
}

#[test]
fn crossed_level_is_refused() {
    for (cross, price, text) in [
        (Cross::Up, 100.0, "already at or above the level (100)"),
        (Cross::Up, 100.5, "already at or above the level (100)"),
        (Cross::Down, 100.0, "already at or below the level (100)"),
        (Cross::Down, 99.5, "already at or below the level (100)"),
    ] {
        for is_buy in [true, false] {
            let error =
                BreakoutEntry::new(1, config(is_buy, cross, "100", "1"), spec(), price, 1_000)
                    .err()
                    .expect("an entry whose level is crossed is not armed");
            assert!(error.contains(text), "{error}");
        }
    }
}

#[test]
fn one_bad_tick_does_not_fire() {
    let mut entry = buy_up();
    // a spike through the level and back
    assert!(entry.on_price(100.4, 2_000).is_empty());
    assert_eq!(entry.snapshot().confirm, (1, CONFIRM_READINGS));
    assert!(entry.on_price(99.6, 2_400).is_empty());
    assert_eq!(
        entry.snapshot().confirm.0,
        0,
        "back below: the count starts again"
    );
    // another single spike, long after the first
    assert!(entry.on_price(100.4, 3_000).is_empty());
    assert!(entry.on_price(99.9, 3_500).is_empty());
    assert_eq!(entry.state(), EntryState::Waiting);
    // two frames of one burst are one observation
    assert!(entry.on_price(100.1, 4_000).is_empty());
    assert!(entry.on_price(100.1, 4_000 + CONFIRM_MS - 1).is_empty());
    assert_eq!(entry.state(), EntryState::Waiting);
    // the next reading beyond the level, late enough, confirms
    let commands = entry.on_price(100.1, 4_000 + CONFIRM_MS);
    placed(&commands);
    assert_eq!(entry.state(), EntryState::Fired);
}

#[test]
fn readings_far_apart_are_not_in_a_row() {
    let mut entry = buy_up();
    assert!(entry.on_price(100.1, 2_000).is_empty());
    assert!(
        entry
            .on_price(100.1, 2_000 + MAX_READING_GAP_MS + 1)
            .is_empty(),
        "nobody saw the price in between"
    );
    assert_eq!(entry.snapshot().confirm.0, 1);
    placed(&entry.on_price(100.1, 2_000 + MAX_READING_GAP_MS + 1 + CONFIRM_MS));
}

#[test]
fn sleep_through_the_level_fires_capped() {
    let mut entry = buy_up();
    // the last reading before the machine sleeps is through the level
    assert!(entry.on_price(100.1, 2_000).is_empty());
    assert_eq!(entry.snapshot().confirm.0, 1);
    // two hours later the socket hands over what it buffered, still through the level: the
    // count starts again, and two frames of one burst are not a confirmation
    let woke = 2_000 + 2 * 3_600_000;
    assert!(entry.on_price(100.1, woke).is_empty());
    assert!(entry.on_price(100.1, woke + 5).is_empty());
    assert_eq!(entry.snapshot().confirm.0, 2);
    // the host holds the entry while the desk settles after the gap
    entry.set_hold(Some("the desk was not running for 7200 s".into()));
    assert!(entry.on_price(100.1, woke + CONFIRM_MS).is_empty());
    assert!(entry.on_price(100.1, woke + 2 * CONFIRM_MS).is_empty());
    assert_eq!(
        (entry.state(), entry.snapshot().confirm.0),
        (EntryState::Waiting, 0)
    );
    entry.set_hold(None);
    // the first fresh reading is back below the level: nothing is left of the cross
    assert!(entry.on_price(99.9, woke + 2_100).is_empty());
    assert_eq!(entry.snapshot().confirm.0, 0);
    // fresh readings far beyond the cap confirm a cross: the order is priced from the level
    let commands = confirm(&mut entry, 104.0, woke + 2_500);
    let (_, px, sz, tif, req_id, _) = placed(&commands);
    assert_eq!((px, sz, tif), (d("100.2"), d("1"), Tif::Ioc));
    // nothing is offered within the cap: the entry ends, and nothing more goes out
    let none =
        ExecResult::rejected("Order could not immediately match against any resting orders.");
    assert!(answer(&mut entry, req_id, none, woke + 2_600).is_empty());
    assert_eq!(entry.state(), EntryState::Unfilled);
    assert_eq!(
        entry.reason(),
        "nothing to take within the cap (100.20): not chased"
    );
    assert!(confirm(&mut entry, 100.1, woke + 3_000).is_empty());
    assert!(entry.on_tick(woke + 60_000).is_empty());
}

#[test]
fn clock_set_back_restarts_the_count() {
    let mut entry = buy_up();
    assert!(entry.on_price(100.1, 5_000_000).is_empty());
    // set back an hour: the first reading cannot be measured against this one
    let back = 5_000_000 - 3_600_000;
    assert!(entry.on_price(100.1, back).is_empty());
    assert_eq!(entry.snapshot().confirm.0, 1);
    assert!(entry.on_price(100.1, back + CONFIRM_MS - 1).is_empty());
    // the usual confirmation on the new clock, not an hour later
    placed(&entry.on_price(100.1, back + CONFIRM_MS));
    // set forward: a gap nobody watched
    let mut entry = buy_up();
    assert!(entry.on_price(100.1, 2_000).is_empty());
    assert!(entry.on_price(100.1, 2_000 + 3_600_000).is_empty());
    assert_eq!(entry.snapshot().confirm.0, 1);
}

#[test]
fn touching_the_level_counts_as_crossed() {
    let mut entry = buy_up();
    placed(&confirm(&mut entry, 100.0, 2_000));
    let mut entry = BreakoutEntry::new(
        1,
        config(false, Cross::Down, "100", "1"),
        spec(),
        100.01,
        1_000,
    )
    .unwrap();
    placed(&confirm(&mut entry, 100.0, 2_000));
}

#[test]
fn fires_only_once() {
    let mut entry = buy_up();
    let (_, _, _, _, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    // more readings, ticks and a hold change while the order is in flight
    for step in 0..20u64 {
        let at = 3_000 + step * 400;
        assert!(entry.on_price(100.3, at).is_empty());
        assert!(entry.on_tick(at + 10).is_empty());
    }
    entry.set_hold(Some("stale".into()));
    entry.set_hold(None);
    assert!(confirm(&mut entry, 100.3, 12_000).is_empty());
    // the price falls back and crosses again after the entry is done
    assert!(answer(&mut entry, req_id, filled("1", "100.1"), 13_000).is_empty());
    assert!(entry
        .on_fill(&fill(cloid, "100.1", "1", 1), 13_010)
        .is_empty());
    assert_eq!(entry.state(), EntryState::Filled);
    assert!(entry.on_price(99.0, 14_000).is_empty());
    assert!(confirm(&mut entry, 100.5, 15_000).is_empty());
    assert_eq!(entry.reason(), "filled 1 @ 100.10");
    assert!(entry.saved().is_none(), "a finished entry is not kept");
}

#[test]
fn held_readings_do_not_count() {
    let mut entry = buy_up();
    assert!(entry.on_price(100.1, 2_000).is_empty());
    // market data goes stale with one reading counted: the count is dropped
    entry.set_hold(Some("no market data for 6 s".into()));
    assert_eq!(
        entry.snapshot().held.as_deref(),
        Some("no market data for 6 s")
    );
    for step in 0..10u64 {
        assert!(entry.on_price(103.0, 3_000 + step * 500).is_empty());
    }
    assert_eq!(entry.snapshot().confirm.0, 0);
    assert_eq!(
        entry.snapshot().last_px,
        Some(100.1),
        "a held reading is not taken"
    );
    // data is back with the price far through the level: two fresh readings, and the order is
    // still capped from the level, not from the price
    entry.set_hold(None);
    let commands = confirm(&mut entry, 103.0, 9_000);
    let (_, px, _, _, _, _) = placed(&commands);
    assert_eq!(px, d("100.2"));
}

#[test]
fn cap_bounds_both_order_styles() {
    for style in [EntryStyle::Ioc, EntryStyle::Limit] {
        for (is_buy, cross, start, gap, cap, limit) in [
            (true, Cross::Up, 99.0, 140.0, 20.0, "100.2"),
            (true, Cross::Up, 99.0, 140.0, 1.0, "100.01"),
            (false, Cross::Down, 101.0, 60.0, 20.0, "99.8"),
            (false, Cross::Down, 101.0, 60.0, 500.0, "95"),
            // 33.3 bps above 100 is 100.333, off the grid: a buy never rounds up past its cap, and
            // 33.33 bps below is 99.6667: a sell never rounds down past it
            (true, Cross::Up, 99.0, 100.0, 33.3, "100.33"),
            (false, Cross::Down, 101.0, 100.0, 33.33, "99.667"),
        ] {
            let mut cfg = config(is_buy, cross, "100", "1");
            cfg.style = style;
            cfg.cap_bps = cap;
            let mut entry = BreakoutEntry::new(1, cfg, spec(), start, 1_000).unwrap();
            let (_, px, _, tif, _, _) = placed(&confirm(&mut entry, gap, 2_000));
            assert_eq!(px, d(limit), "{style:?} {cross:?} cap {cap}");
            let bound = 100.0 * (1.0 + if is_buy { cap } else { -cap } / 10_000.0);
            if is_buy {
                assert!(to_f64(px) <= bound + 1e-9);
            } else {
                assert!(to_f64(px) >= bound - 1e-9);
            }
            assert_eq!(
                tif,
                if style == EntryStyle::Ioc {
                    Tif::Ioc
                } else {
                    Tif::Gtc
                }
            );
        }
    }
}

#[test]
fn expires_while_waiting() {
    let mut cfg = config(true, Cross::Up, "100", "1");
    cfg.expires_ms = Some(60_000);
    let mut entry = BreakoutEntry::new(1, cfg.clone(), spec(), 99.0, 1_000).unwrap();
    assert!(entry.on_tick(59_999).is_empty());
    assert_eq!(entry.state(), EntryState::Waiting);
    assert!(entry.on_tick(60_000).is_empty());
    assert_eq!(entry.state(), EntryState::Expired);
    assert_eq!(entry.reason(), "expired: the level was not crossed in time");
    assert!(confirm(&mut entry, 100.5, 61_000).is_empty());

    // a cross confirmed by a reading that arrives after the expiry does not fire either
    let mut entry = BreakoutEntry::new(1, cfg, spec(), 99.0, 1_000).unwrap();
    assert!(entry.on_price(100.5, 59_900).is_empty());
    assert!(entry.on_price(100.5, 60_300).is_empty());
    assert_eq!(entry.state(), EntryState::Expired);
}

#[test]
fn partial_ioc_is_not_chased() {
    let mut entry = buy_up();
    let (_, _, _, _, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    assert!(answer(&mut entry, req_id, filled("0.4", "100.15"), 2_400).is_empty());
    assert_eq!(
        entry.state(),
        EntryState::Fired,
        "its fills are on their way"
    );
    assert!(entry
        .on_fill(&fill(cloid, "100.1", "0.1", 1), 2_410)
        .is_empty());
    assert!(entry
        .on_fill(&fill(cloid, "100.1", "0.1", 1), 2_411)
        .is_empty());
    assert_eq!(entry.filled(), d("0.1"), "the same trade twice counts once");
    assert!(entry
        .on_fill(&fill(cloid, "100.2", "0.3", 2), 2_420)
        .is_empty());
    assert_eq!(entry.state(), EntryState::Filled);
    let snapshot = entry.snapshot();
    assert!(snapshot.partial);
    assert_eq!(
        (snapshot.filled_sz.as_str(), snapshot.avg_px.as_deref()),
        ("0.4", Some("100.18"))
    );
    assert_eq!(
        entry.reason(),
        "filled 0.4 of 1 @ 100.18: the rest found nothing within the cap and is not chased"
    );
    for at in [3_000u64, 9_000, 40_000] {
        assert!(entry.on_tick(at).is_empty());
        assert!(entry.on_price(100.1, at).is_empty());
    }
}

#[test]
fn answer_without_fills_settles_on_the_answer() {
    let mut entry = buy_up();
    let (_, _, _, _, req_id, _) = placed(&confirm(&mut entry, 100.1, 2_000));
    answer(&mut entry, req_id, filled("0.4", "100.15"), 2_400);
    assert!(entry.on_tick(2_400 + FILLS_WAIT_MS - 1).is_empty());
    assert_eq!(entry.state(), EntryState::Fired);
    assert!(entry.on_tick(2_400 + FILLS_WAIT_MS).is_empty());
    assert_eq!(entry.state(), EntryState::Filled);
    assert_eq!(entry.filled(), d("0.4"));
    assert_eq!(entry.snapshot().avg_px.as_deref(), Some("100.15"));
}

#[test]
fn fills_before_the_answer_are_counted() {
    let mut entry = buy_up();
    let (_, _, _, _, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    assert!(entry
        .on_fill(&fill(cloid, "100.1", "1", 5), 2_300)
        .is_empty());
    assert_eq!(entry.state(), EntryState::Filled, "the whole size filled");
    assert!(answer(&mut entry, req_id, filled("1", "100.1"), 2_400).is_empty());
    assert_eq!(entry.filled(), d("1"));
    // a fill of somebody else's order is not ours
    let mut other = fill(cloid, "100.1", "1", 6);
    other.cloid = Some(make_cloid(2, LEG_ORDER, 1));
    entry.on_fill(&other, 2_500);
    assert_eq!(entry.filled(), d("1"));
}

#[test]
fn ioc_without_liquidity_ends_unfilled() {
    let mut entry = buy_up();
    let (_, _, _, _, req_id, _) = placed(&confirm(&mut entry, 104.0, 2_000));
    let nothing =
        ExecResult::rejected("Order could not immediately match against any resting orders.");
    assert!(answer(&mut entry, req_id, nothing, 2_300).is_empty());
    assert_eq!(entry.state(), EntryState::Unfilled);
    assert_eq!(
        entry.reason(),
        "nothing to take within the cap (100.20): not chased"
    );
    assert!(confirm(&mut entry, 104.0, 3_000).is_empty());
}

#[test]
fn resting_remainder_times_out() {
    let mut cfg = config(true, Cross::Up, "100", "1");
    cfg.style = EntryStyle::Limit;
    cfg.rest_ms = 30_000;
    let mut entry = BreakoutEntry::new(1, cfg.clone(), spec(), 99.0, 1_000).unwrap();
    let (_, px, _, tif, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    assert_eq!((px, tif), (d("100.2"), Tif::Gtc));
    assert!(answer(&mut entry, req_id, ExecResult::Resting { oid: 9 }, 2_400).is_empty());
    assert_eq!(entry.state(), EntryState::Resting);
    assert_eq!(entry.resting_cloids(), vec![cloid]);
    assert_eq!(entry.snapshot().rest_until_ms, Some(32_400));
    assert!(entry
        .on_fill(&fill(cloid, "100.2", "0.3", 1), 5_000)
        .is_empty());
    assert!(entry.on_tick(32_399).is_empty());
    let commands = entry.on_tick(32_400);
    let cancel_req = match commands.as_slice() {
        [ExecCmd::CancelByCloid {
            req_id, cloid: c, ..
        }] if *c == cloid => *req_id,
        other => panic!("expected the remainder's cancel, got {other:?}"),
    };
    assert_eq!(entry.state(), EntryState::Closing);
    assert!(entry.on_tick(32_450).is_empty(), "one cancel at a time");
    assert!(answer(&mut entry, cancel_req, ExecResult::Canceled, 32_600).is_empty());
    assert_eq!(entry.state(), EntryState::Filled);
    assert_eq!(
        entry.reason(),
        "filled 0.3 of 1 @ 100.20: the rest was canceled after 30 s"
    );
    assert!(entry.claimed_cloids().is_empty());

    // nothing filled at all
    let mut entry = BreakoutEntry::new(1, cfg, spec(), 99.0, 1_000).unwrap();
    let (_, _, _, _, req_id, _) = placed(&confirm(&mut entry, 100.1, 2_000));
    answer(&mut entry, req_id, ExecResult::Resting { oid: 9 }, 2_400);
    let cancel_req = entry.on_tick(32_400)[0].req_id();
    answer(&mut entry, cancel_req, ExecResult::Canceled, 32_600);
    assert_eq!(entry.state(), EntryState::Unfilled);
    assert_eq!(
        entry.reason(),
        "nothing filled at 100.20 within 30 s: the order was canceled"
    );
}

#[test]
fn resting_order_fills_completely() {
    let mut cfg = config(false, Cross::Down, "100", "2");
    cfg.style = EntryStyle::Limit;
    let mut entry = BreakoutEntry::new(1, cfg, spec(), 101.0, 1_000).unwrap();
    let (_, px, _, _, req_id, cloid) = placed(&confirm(&mut entry, 99.9, 2_000));
    assert_eq!(px, d("99.8"));
    answer(&mut entry, req_id, ExecResult::Resting { oid: 9 }, 2_400);
    entry.on_fill(&fill(cloid, "99.9", "1.5", 1), 3_000);
    assert_eq!(entry.state(), EntryState::Resting);
    entry.on_fill(&fill(cloid, "99.8", "0.5", 2), 4_000);
    assert_eq!(entry.state(), EntryState::Filled);
    assert_eq!(entry.reason(), "filled 2 @ 99.875");
    assert!(entry.on_tick(120_000).is_empty(), "nothing left to cancel");
}

#[test]
fn refused_cancel_is_sent_again() {
    let mut cfg = config(true, Cross::Up, "100", "1");
    cfg.style = EntryStyle::Limit;
    let mut entry = BreakoutEntry::new(1, cfg, spec(), 99.0, 1_000).unwrap();
    let (_, _, _, _, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    answer(&mut entry, req_id, ExecResult::Resting { oid: 9 }, 2_400);
    let first = entry.cancel("canceled by the user", true, 3_000);
    let first_req = first[0].req_id();
    answer(
        &mut entry,
        first_req,
        ExecResult::rejected("HTTP 429: rate limited"),
        3_100,
    );
    assert_eq!(entry.state(), EntryState::Closing);
    assert!(entry.on_tick(3_500).is_empty());
    let again = entry.on_tick(3_000 + CANCEL_RETRY_MS);
    assert!(
        matches!(again.as_slice(), [ExecCmd::CancelByCloid { cloid: c, req_id, .. }] if *c == cloid && *req_id != first_req)
    );
    // the order was gone already (it filled, or the first cancel landed after all)
    answer(
        &mut entry,
        again[0].req_id(),
        ExecResult::rejected("Order was never placed, already canceled, or filled."),
        4_200,
    );
    // which of the two, the exchange is asked
    assert_eq!(entry.state(), EntryState::Closing);
    assert_eq!(entry.unknown_orders(), vec![cloid]);
    entry.on_order_final(&cloid, Decimal::ZERO, 4_300);
    assert_eq!(entry.state(), EntryState::Canceled);
    assert_eq!(entry.reason(), "canceled by the user");

    // a cancel nobody answers is given up after a bounded number of tries, and says so
    let mut cfg = config(true, Cross::Up, "100", "1");
    cfg.style = EntryStyle::Limit;
    let mut entry = BreakoutEntry::new(1, cfg, spec(), 99.0, 1_000).unwrap();
    let (_, _, _, _, req_id, _) = placed(&confirm(&mut entry, 100.1, 2_000));
    answer(&mut entry, req_id, ExecResult::Resting { oid: 9 }, 2_400);
    let mut sent = entry.cancel("canceled by the user", true, 3_000).len();
    let mut at = 3_000;
    while !entry.is_terminal() {
        at += CANCEL_RETRY_MS;
        sent += entry.on_tick(at).len();
        assert!(sent <= MAX_CANCEL_TRIES as usize, "{sent} cancels");
    }
    assert_eq!(sent, MAX_CANCEL_TRIES as usize);
    assert_eq!(entry.state(), EntryState::Failed);
    assert!(entry.reason().contains("could not be canceled"));
}

#[test]
fn refusals_at_the_cross() {
    // the host refuses new exposure on the market (the HIP-3 Guard)
    let mut entry = buy_up();
    entry.set_refusal(Some("HIP-3 Guard has TEST in reduce-only mode".into()));
    assert!(confirm(&mut entry, 100.1, 2_000).is_empty());
    assert_eq!(entry.state(), EntryState::Failed);
    assert_eq!(
        entry.reason(),
        "the price crossed 100 but the entry was not sent: HIP-3 Guard has TEST in reduce-only mode"
    );

    // a refusal that was lifted before the cross does not matter
    let mut entry = buy_up();
    entry.set_refusal(Some("HIP-3 Guard paused TEST".into()));
    assert!(entry.on_price(99.5, 1_500).is_empty());
    entry.set_refusal(None);
    placed(&confirm(&mut entry, 100.1, 2_000));

    // the price fell through the level and through the stop in one move
    let mut cfg = config(true, Cross::Down, "100", "1");
    cfg.bracket = Some(stop(Some(99.5), None));
    let mut entry = BreakoutEntry::new(1, cfg, spec(), 101.0, 1_000).unwrap();
    assert!(confirm(&mut entry, 99.4, 2_000).is_empty());
    assert_eq!(entry.state(), EntryState::Failed);
    assert_eq!(
        entry.reason(),
        "the price crossed 100 and is already at its stop (99.4 against a stop at 99.5): the entry was not sent"
    );

    // Max Risk: a sell that fades a cross up, with a percentage stop. The market gapped far above
    // the level, so the same size now loses more dollars at its stop than the limit allows.
    let mut cfg = config(false, Cross::Up, "100", "10");
    cfg.bracket = Some(stop(None, Some(2.0)));
    cfg.risk_usd = Some(21.0);
    let mut entry = BreakoutEntry::new(1, cfg, spec(), 99.0, 1_000).unwrap();
    assert!(confirm(&mut entry, 112.0, 2_000).is_empty());
    assert_eq!(entry.state(), EntryState::Failed);
    assert_eq!(
        entry.reason(),
        "the price crossed 100 but the entry was not sent: Max Risk - the loss at the stop would now be $22.40, above the $21.00 limit"
    );
    assert!(
        confirm(&mut entry, 100.5, 5_000).is_empty(),
        "a refusal is final"
    );
}

#[test]
fn exchange_refusal_is_final() {
    for (message, kind) in [
        ("Insufficient margin to place order.", RejectKind::Margin),
        (
            "Order must have minimum value of $10.",
            RejectKind::MinNotional,
        ),
        ("HTTP 429: rate limited", RejectKind::RateLimited),
        ("Invalid leverage for this asset", RejectKind::Other),
    ] {
        let mut entry = buy_up();
        let (_, _, _, _, req_id, _) = placed(&confirm(&mut entry, 100.1, 2_000));
        let result = ExecResult::rejected(message);
        assert!(matches!(&result, ExecResult::Rejected { kind: k, .. } if *k == kind));
        assert!(answer(&mut entry, req_id, result, 2_300).is_empty());
        assert_eq!(entry.state(), EntryState::Failed, "{message}");
        assert_eq!(
            entry.reason(),
            format!("the entry order was refused: {message} - not sent again")
        );
        for step in 0..50u64 {
            assert!(entry.on_tick(3_000 + step * 1_000).is_empty());
            assert!(entry.on_price(100.4, 3_000 + step * 1_000).is_empty());
        }
    }
    // a local refusal (the guard's gate, the account not verified) is final too
    let mut entry = buy_up();
    let (_, _, _, _, req_id, _) = placed(&confirm(&mut entry, 100.1, 2_000));
    answer(
        &mut entry,
        req_id,
        ExecResult::blocked("blocked by HIP-3 Guard: market is reduce-only"),
        2_300,
    );
    assert_eq!(entry.state(), EntryState::Failed);
    assert!(entry.reason().contains("HIP-3 Guard"));
}

#[test]
fn lost_answer_never_sends_again() {
    // IOC: nothing can rest, so the exchange is asked what it filled, for as long as it takes
    let mut entry = buy_up();
    let (_, _, _, _, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    let lost = ExecResult::transport("connection reset");
    assert!(answer(&mut entry, req_id, lost.clone(), 2_500).is_empty());
    assert_eq!(entry.state(), EntryState::Fired);
    assert_eq!(entry.claimed_cloids(), vec![cloid]);
    assert_eq!(entry.unknown_orders(), vec![cloid]);
    assert!(entry.on_tick(4_000).is_empty());
    assert!(entry
        .on_fill(&fill(cloid, "100.1", "0.6", 3), 5_000)
        .is_empty());
    assert!(entry.on_tick(600_000).is_empty());
    assert_eq!(entry.unknown_orders(), vec![cloid]);
    let six = "0.6".parse().unwrap();
    assert!(entry.on_order_final(&cloid, six, 600_100).is_empty());
    assert!(entry.unknown_orders().is_empty());
    assert_eq!(entry.state(), EntryState::Filled);
    assert_eq!(
        entry.reason(),
        "filled 0.6 of 1 @ 100.10: the order's answer was lost on the network"
    );

    // IOC, the exchange says it filled, and its fills come after the word
    let mut entry = buy_up();
    let (_, _, _, _, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    answer(&mut entry, req_id, lost.clone(), 2_500);
    entry.on_order_final(&cloid, Decimal::ONE, 3_300);
    assert_eq!(entry.state(), EntryState::Fired);
    assert!(entry.unknown_orders().is_empty());
    entry.on_fill(&fill(cloid, "100.1", "1", 3), 3_900);
    assert_eq!(entry.state(), EntryState::Filled);

    // IOC, and it never reached the exchange, or found nothing
    let mut entry = buy_up();
    let (_, _, _, _, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    answer(&mut entry, req_id, lost.clone(), 2_500);
    assert!(
        entry.on_order_open(&cloid, 3_000).is_empty(),
        "an IOC rests nowhere"
    );
    entry.on_order_final(&cloid, Decimal::ZERO, 5_000);
    assert_eq!(entry.state(), EntryState::Unfilled);
    assert!(entry.reason().contains("got no answer"));

    // limit: canceled by client id, which settles it whether it reached the book or not
    let mut cfg = config(true, Cross::Up, "100", "1");
    cfg.style = EntryStyle::Limit;
    let mut entry = BreakoutEntry::new(1, cfg, spec(), 99.0, 1_000).unwrap();
    let (_, _, _, _, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    let commands = answer(&mut entry, req_id, lost, 2_500);
    assert!(
        matches!(commands.as_slice(), [ExecCmd::CancelByCloid { cloid: c, .. }] if *c == cloid)
    );
    answer(
        &mut entry,
        commands[0].req_id(),
        ExecResult::rejected("Order was never placed, already canceled, or filled."),
        2_900,
    );
    // never placed, or filled: the same words, so the exchange is asked which
    assert_eq!(entry.state(), EntryState::Closing);
    assert_eq!(entry.unknown_orders(), vec![cloid]);
    // it arrived after its cancel: canceled again
    let again = entry.on_order_open(&cloid, 3_600);
    assert!(matches!(again.as_slice(), [ExecCmd::CancelByCloid { cloid: c, .. }] if *c == cloid));
    answer(&mut entry, again[0].req_id(), ExecResult::Canceled, 3_700);
    assert_eq!(entry.state(), EntryState::Unfilled);

    // a request nobody answered at all counts as lost after a while
    let mut entry = buy_up();
    let (_, _, _, _, _, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    let fired = 2_000 + CONFIRM_MS;
    assert!(entry.on_tick(fired + ANSWER_WAIT_MS - 1).is_empty());
    assert!(entry.unknown_orders().is_empty());
    assert!(entry.on_tick(fired + ANSWER_WAIT_MS).is_empty());
    assert_eq!(entry.unknown_orders(), vec![cloid]);
    // the person's cancel while the word is awaited is the reason it gives
    entry.cancel("canceled by hand", true, fired + ANSWER_WAIT_MS + 10);
    assert_eq!(entry.unknown_orders(), vec![cloid]);
    entry.on_order_final(&cloid, Decimal::ZERO, fired + ANSWER_WAIT_MS + 900);
    assert_eq!(entry.state(), EntryState::Canceled);
}

#[test]
fn cancel_in_every_state() {
    // waiting: dropped, nothing to send
    let mut entry = buy_up();
    assert!(entry.cancel("CANCEL ALL", true, 1_500).is_empty());
    assert_eq!(
        (entry.state(), entry.reason()),
        (EntryState::Canceled, "CANCEL ALL")
    );
    assert!(confirm(&mut entry, 100.1, 2_000).is_empty());

    // IOC in flight: it ends by itself, and what it filled is kept
    let mut entry = buy_up();
    let (_, _, _, _, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    assert!(entry.cancel("CANCEL ALL", true, 2_350).is_empty());
    assert_eq!(entry.state(), EntryState::Fired);
    answer(&mut entry, req_id, filled("0.4", "100.1"), 2_400);
    entry.on_fill(&fill(cloid, "100.1", "0.4", 1), 2_410);
    assert_eq!(entry.state(), EntryState::Filled);
    assert_eq!(entry.reason(), "filled 0.4 of 1 @ 100.10: CANCEL ALL");

    // IOC in flight that filled nothing
    let mut entry = buy_up();
    let (_, _, _, _, req_id, _) = placed(&confirm(&mut entry, 100.1, 2_000));
    entry.cancel("CANCEL ALL", true, 2_350);
    answer(
        &mut entry,
        req_id,
        ExecResult::rejected("Order could not immediately match against any resting orders."),
        2_400,
    );
    assert_eq!(entry.state(), EntryState::Canceled);

    // limit in flight: pulled the moment it is known to rest
    let mut cfg = config(true, Cross::Up, "100", "1");
    cfg.style = EntryStyle::Limit;
    let mut entry = BreakoutEntry::new(1, cfg.clone(), spec(), 99.0, 1_000).unwrap();
    let (_, _, _, _, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    assert!(entry.cancel("FLATTEN ALL", true, 2_350).is_empty());
    let commands = answer(&mut entry, req_id, ExecResult::Resting { oid: 4 }, 2_400);
    assert!(
        matches!(commands.as_slice(), [ExecCmd::CancelByCloid { cloid: c, .. }] if *c == cloid)
    );
    answer(
        &mut entry,
        commands[0].req_id(),
        ExecResult::Canceled,
        2_600,
    );
    assert_eq!(
        (entry.state(), entry.reason()),
        (EntryState::Canceled, "FLATTEN ALL")
    );

    // resting: pulled by the host (stale data) rather than by the user
    let mut entry = BreakoutEntry::new(1, cfg, spec(), 99.0, 1_000).unwrap();
    let (_, _, _, _, req_id, _) = placed(&confirm(&mut entry, 100.1, 2_000));
    answer(&mut entry, req_id, ExecResult::Resting { oid: 4 }, 2_400);
    let commands = entry.cancel(
        "market data went stale: the resting order was pulled",
        false,
        3_000,
    );
    assert_eq!(commands.len(), 1);
    assert!(
        entry.cancel("again", true, 3_010).is_empty(),
        "already closing"
    );
    answer(
        &mut entry,
        commands[0].req_id(),
        ExecResult::Canceled,
        3_200,
    );
    assert_eq!(entry.state(), EntryState::Unfilled);
    assert_eq!(
        entry.reason(),
        "market data went stale: the resting order was pulled"
    );
    assert!(entry.cancel("late", true, 4_000).is_empty());
}

#[test]
fn order_stream_ends_a_resting_entry() {
    let mut cfg = config(true, Cross::Up, "100", "1");
    cfg.style = EntryStyle::Limit;
    // canceled by other hands with nothing filled
    let mut entry = BreakoutEntry::new(1, cfg.clone(), spec(), 99.0, 1_000).unwrap();
    let (_, _, _, _, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    answer(&mut entry, req_id, ExecResult::Resting { oid: 4 }, 2_400);
    assert!(entry
        .on_order_final(&cloid, Decimal::ZERO, 5_000)
        .is_empty());
    assert_eq!(entry.state(), EntryState::Unfilled);
    assert_eq!(
        entry.reason(),
        "its resting order left the book without a fill"
    );

    // the final status says more filled than the fills seen so far: they are waited for
    let mut entry = BreakoutEntry::new(1, cfg.clone(), spec(), 99.0, 1_000).unwrap();
    let (_, _, _, _, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    answer(&mut entry, req_id, ExecResult::Resting { oid: 4 }, 2_400);
    entry.on_order_final(&cloid, d("1"), 5_000);
    assert!(!entry.is_terminal());
    entry.on_fill(&fill(cloid, "100.2", "1", 1), 5_050);
    assert_eq!(entry.state(), EntryState::Filled);
    assert_eq!(entry.reason(), "filled 1 @ 100.20");

    // a re-sync finds the order gone
    let mut entry = BreakoutEntry::new(1, cfg, spec(), 99.0, 1_000).unwrap();
    let (_, _, _, _, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    assert!(entry.on_order_gone(cloid, 2_100).is_empty());
    assert_eq!(entry.state(), EntryState::Fired, "in flight is not gone");
    answer(&mut entry, req_id, ExecResult::Resting { oid: 4 }, 2_400);
    entry.on_fill(&fill(cloid, "100.2", "0.25", 1), 3_000);
    entry.on_order_gone(cloid, 60_000);
    assert_eq!(entry.state(), EntryState::Filled);
    assert_eq!(
        entry.reason(),
        "filled 0.25 of 1 @ 100.20: the rest left the book"
    );
}

#[test]
fn restart_rearms_or_misses() {
    let mut cfg = config(true, Cross::Up, "100", "1");
    cfg.expires_ms = Some(900_000);
    cfg.bracket = Some(stop(None, Some(1.0)));
    let entry = BreakoutEntry::new(3, cfg, spec(), 99.0, 1_000).unwrap();
    let saved = entry.saved().expect("a waiting entry is kept");
    assert_eq!(
        (saved.id, saved.created_ms, saved.fired_ms),
        (3, 1_000, None)
    );
    let text = serde_json::to_string(&saved).unwrap();
    let read: SavedEntry = serde_json::from_str(&text).unwrap();
    assert_eq!(read, saved, "{text}");

    // the price is still below the level: armed again, and it fires like a new one
    let mut entry = BreakoutEntry::restore(1, read.clone(), spec(), 500_000);
    assert!(entry.snapshot().restored);
    entry.take_notes();
    assert!(entry.on_price(99.4, 500_100).is_empty());
    assert!(!entry.snapshot().restored);
    let notes = entry.take_notes();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].kind, "rearmed");
    assert!(notes[0]
        .text
        .starts_with("armed again after the restart (price 99.4)"));
    placed(&confirm(&mut entry, 100.1, 501_000));

    // the level was crossed while the desk was away: never fired late
    let mut entry = BreakoutEntry::restore(1, read.clone(), spec(), 500_000);
    assert!(entry.on_price(100.6, 500_100).is_empty());
    assert_eq!(entry.state(), EntryState::Missed);
    assert_eq!(
        entry.reason(),
        "missed while offline: the price (100.6) crossed 100 while the desk was not running - not fired late"
    );
    assert!(confirm(&mut entry, 100.6, 501_000).is_empty());
    assert!(entry.saved().is_none());

    // held (stale data) at the first reading: the decision waits for a live price
    let mut entry = BreakoutEntry::restore(1, read.clone(), spec(), 500_000);
    entry.set_hold(Some("no order book yet".into()));
    assert!(entry.on_price(100.6, 500_100).is_empty());
    assert_eq!(entry.state(), EntryState::Waiting);
    assert!(entry.snapshot().restored);
    assert!(entry
        .relevel(d("101"), d("1"), 99.0, 500_200)
        .unwrap_err()
        .contains("still being checked"));
    entry.set_hold(None);
    entry.on_price(100.6, 500_300);
    assert_eq!(entry.state(), EntryState::Missed);

    // its expiry passed while the desk was off
    let entry = BreakoutEntry::restore(1, read.clone(), spec(), 900_000);
    assert_eq!(entry.state(), EntryState::Expired);
    assert_eq!(entry.reason(), "expired while the desk was not running");

    // it had fired: never armed again, whatever the price does
    let mut fired = read.clone();
    fired.fired_ms = Some(400_000);
    let mut entry = BreakoutEntry::restore(1, fired, spec(), 500_000);
    assert_eq!(entry.state(), EntryState::Interrupted);
    assert_eq!(
        entry.reason(),
        "fired before the restart: its order went out and is not sent again. An exchange stop it was to attach may be missing: check the position."
    );
    assert!(entry.on_price(99.0, 500_100).is_empty());
    assert!(confirm(&mut entry, 100.6, 501_000).is_empty());
    assert!(entry.claimed_cloids().is_empty());

    // a record that makes no sense is not armed
    let mut broken = read;
    broken.cfg.total_sz = Decimal::ZERO;
    let entry = BreakoutEntry::restore(1, broken, spec(), 500_000);
    assert_eq!(entry.state(), EntryState::Failed);
}

#[test]
fn fired_state_is_saved_before_the_answer() {
    let mut entry = buy_up();
    assert!(entry.take_dirty(), "a new entry is saved");
    assert!(!entry.take_dirty());
    entry.on_price(100.1, 2_000);
    assert!(
        !entry.take_dirty(),
        "a reading changes nothing worth saving"
    );
    let commands = entry.on_price(100.1, 2_000 + CONFIRM_MS);
    placed(&commands);
    assert!(
        entry.take_dirty(),
        "the cross is saved with the order still unsent"
    );
    assert_eq!(
        entry.saved().and_then(|s| s.fired_ms),
        Some(2_000 + CONFIRM_MS)
    );

    // the host could not save it: the order is dropped and nothing is on the exchange
    entry.abort_unsent("disk full", 2_400);
    assert_eq!(entry.state(), EntryState::Failed);
    assert_eq!(
        entry.reason(),
        "the entry was not sent: its state could not be saved (disk full)"
    );
    assert!(entry.claimed_cloids().is_empty());
    assert!(entry.saved().is_none());
}

#[test]
fn validation_texts() {
    let base = || config(true, Cross::Up, "100", "1");
    let refused = |change: &dyn Fn(&mut EntryConfig), price: f64| {
        let mut cfg = base();
        change(&mut cfg);
        cfg.validate(&spec(), price, 10_000).unwrap_err()
    };
    assert_eq!(
        refused(&|c| c.level = Decimal::ZERO, 99.0),
        "enter a trigger level above zero"
    );
    assert_eq!(
        refused(&|c| c.level = d("-5"), 99.0),
        "enter a trigger level above zero"
    );
    for price in [0.0, -1.0, f64::NAN, f64::INFINITY] {
        assert_eq!(
            refused(&|_| {}, price),
            "no price for this market yet - select it and retry"
        );
    }
    assert_eq!(
        refused(&|_| {}, 100.0),
        "the price (100) is already at or above the level (100): a cross-up entry is armed from below its level"
    );
    assert_eq!(
        refused(&|c| c.cross = Cross::Down, 99.0),
        "the price (99) is already at or below the level (100): a cross-down entry is armed from above its level"
    );
    for cap in [0.0, 0.5, 501.0, f64::NAN, -3.0] {
        assert_eq!(
            refused(&|c| c.cap_bps = cap, 99.0),
            "the slippage cap must be between 1 and 500 bps"
        );
    }
    for rest in [0, 999, 86_400_001] {
        assert_eq!(
            refused(
                &|c| {
                    c.style = EntryStyle::Limit;
                    c.rest_ms = rest;
                },
                99.0
            ),
            "the resting time must be between 1 second and 24 hours"
        );
    }
    assert!(
        {
            let mut cfg = base();
            cfg.rest_ms = 0;
            cfg.validate(&spec(), 99.0, 10_000).is_ok()
        },
        "an IOC has no resting time to check"
    );
    assert_eq!(
        refused(&|c| c.expires_ms = Some(10_000), 99.0),
        "the expiry is already in the past"
    );
    assert_eq!(
        refused(&|c| c.total_sz = Decimal::ZERO, 99.0),
        "enter a size"
    );
    assert_eq!(
        refused(&|c| c.total_sz = d("0.09"), 99.0),
        "order must be worth at least $10"
    );
    assert_eq!(
        refused(&|c| c.confirm_readings = 0, 99.0),
        "a cross needs at least one confirming reading"
    );
    // a sell's capped price decides the $10 minimum: 0.1 x 99.8 is below it
    let mut sell = config(false, Cross::Down, "100", "0.1");
    assert_eq!(
        sell.validate(&spec(), 101.0, 10_000).unwrap_err(),
        "order must be worth at least $10"
    );
    sell.total_sz = d("0.11");
    sell.validate(&spec(), 101.0, 10_000).unwrap();

    // the stop and the take-profit against the level and the capped price
    assert!(
        refused(&|c| c.bracket = Some(stop(Some(100.0), None)), 99.0)
            .contains("a long's stop must be below the price")
    );
    assert!(refused(&|c| c.bracket = Some(stop(None, None)), 99.0).contains("set a stop distance"));
    assert!(refused(
        &|c| {
            c.bracket = Some(BracketConfig {
                stop_pct: Some(1.0),
                tp_px: Some(100.1),
                ..BracketConfig::default()
            })
        },
        99.0
    )
    .contains("a long's take-profit must be above the price (take-profit 100.1 <= 100.2)"));
    // a stop between the price and the level is a stop below the entry: fine
    let mut cfg = base();
    cfg.bracket = Some(stop(Some(99.5), None));
    cfg.validate(&spec(), 99.0, 10_000).unwrap();

    // Max Risk
    assert_eq!(
        refused(&|c| c.risk_usd = Some(50.0), 99.0),
        "Max Risk sizes the entry from its exchange stop: attach a stop (a distance or a price) on the losing side of the level"
    );
    assert_eq!(
        refused(
            &|c| {
                c.risk_usd = Some(0.0);
                c.bracket = Some(stop(None, Some(1.0)));
            },
            99.0
        ),
        "enter the dollar amount you are willing to lose"
    );
    assert_eq!(
        refused(
            &|c| {
                c.risk_usd = Some(0.5);
                c.bracket = Some(stop(None, Some(1.0)));
            },
            99.0
        ),
        "Max Risk: the loss at the stop would be $1.00, above the $0.50 limit - reduce the size or tighten the stop"
    );
}

#[test]
fn max_risk_sizes_from_the_stop() {
    // buy above 100, capped at 100.2, stop 1 % below the entry, 4.5 bps each way plus nothing
    // else: the worst fill is the capped price
    let mut cfg = config(true, Cross::Up, "100", "1");
    cfg.bracket = Some(stop(None, Some(1.0)));
    cfg.fee_entry = 0.0005;
    cfg.fee_exit = 0.0005;
    let unit = cfg.worst_unit_loss(&spec(), Some(99.0)).unwrap();
    let expected = 100.2 * 0.01 + 100.2 * 0.0005 + 100.2 * 0.99 * 0.0005;
    assert!((unit - expected).abs() < 1e-9, "{unit} vs {expected}");
    let size = cfg.size_for_risk(&spec(), 50.0, Some(99.0)).unwrap();
    assert_eq!(size, d("45.38"));
    cfg.total_sz = size;
    cfg.risk_usd = Some(50.0);
    cfg.validate(&spec(), 99.0, 10_000).unwrap();
    assert!(to_f64(size) * unit <= 50.0);
    assert!(
        to_f64(size + d("0.01")) * unit > 50.0,
        "one lot more breaks the limit"
    );

    // a fixed stop: the loss is the distance from the worst fill to the stop
    let mut cfg = config(false, Cross::Down, "100", "1");
    cfg.bracket = Some(stop(Some(101.0), None));
    let unit = cfg.worst_unit_loss(&spec(), Some(100.5)).unwrap();
    assert!(
        (unit - 1.2).abs() < 1e-9,
        "sold at 99.8, stopped at 101: {unit}"
    );
    assert_eq!(cfg.size_for_risk(&spec(), 12.0, None).unwrap(), d("10"));

    assert_eq!(
        cfg.size_for_risk(&spec(), 0.001, None).unwrap_err(),
        "the risk is smaller than one lot at this stop distance"
    );
    assert_eq!(
        cfg.size_for_risk(&spec(), f64::NAN, None).unwrap_err(),
        "enter the dollar amount you are willing to lose"
    );
    cfg.bracket = None;
    assert!(cfg
        .size_for_risk(&spec(), 12.0, None)
        .unwrap_err()
        .starts_with("Max Risk sizes the entry from its exchange stop"));
}

#[test]
fn relevel_moves_only_a_waiting_entry() {
    let mut entry = buy_up();
    entry.take_dirty();
    assert!(entry.on_price(100.1, 2_000).is_empty());
    entry.relevel(d("102"), d("1"), 100.1, 2_100).unwrap();
    assert!(entry.take_dirty());
    assert_eq!(entry.snapshot().level, "102");
    assert_eq!(entry.snapshot().confirm.0, 0, "the count starts again");
    assert_eq!(entry.snapshot().limit_px, "102.20");
    // not onto a level the price has crossed already
    assert!(entry
        .relevel(d("100"), d("1"), 100.1, 2_200)
        .unwrap_err()
        .contains("already at or above the level"));
    assert_eq!(entry.snapshot().level, "102");
    assert!(confirm(&mut entry, 101.5, 3_000).is_empty());
    let (_, px, _, _, _, _) = placed(&confirm(&mut entry, 102.0, 4_000));
    assert_eq!(px, d("102.2"));
    assert_eq!(
        entry.relevel(d("103"), d("1"), 99.0, 5_000).unwrap_err(),
        "only a waiting entry can be moved"
    );
}

#[test]
fn notes_reach_the_host_once() {
    let mut entry = buy_up();
    let kinds = |entry: &mut BreakoutEntry| -> Vec<&'static str> {
        entry.take_notes().iter().map(|e| e.kind).collect()
    };
    assert_eq!(kinds(&mut entry), ["armed"]);
    assert!(kinds(&mut entry).is_empty());
    let (_, _, _, _, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    assert_eq!(kinds(&mut entry), ["fired"]);
    answer(&mut entry, req_id, filled("1", "100.1"), 2_400);
    entry.on_fill(&fill(cloid, "100.1", "1", 1), 2_410);
    assert_eq!(kinds(&mut entry), ["filled"]);
    let snapshot = entry.snapshot();
    assert_eq!(snapshot.state, EntryState::Filled);
    assert_eq!(snapshot.events.len(), 3);
    assert_eq!(
        serde_json::to_value(&snapshot).unwrap()["state"],
        serde_json::json!("filled")
    );
    assert_eq!(
        serde_json::to_value(&snapshot).unwrap()["cross"],
        serde_json::json!("up")
    );
    for state in [
        EntryState::Waiting,
        EntryState::Fired,
        EntryState::Resting,
        EntryState::Closing,
        EntryState::Filled,
        EntryState::Unfilled,
        EntryState::Canceled,
        EntryState::Expired,
        EntryState::Missed,
        EntryState::Failed,
        EntryState::Interrupted,
    ] {
        assert_eq!(
            serde_json::to_value(state).unwrap(),
            serde_json::json!(state.name())
        );
    }
}

fn missing() -> ExecResult {
    ExecResult::rejected("Order was never placed, already canceled, or filled.")
}

/// A limit entry resting at 100.2 whose cancel (the person's) is on its way: the entry, the
/// request of the cancel and the client id of the order.
fn being_canceled() -> (BreakoutEntry, u64, Cloid) {
    let mut cfg = config(true, Cross::Up, "100", "1");
    cfg.style = EntryStyle::Limit;
    let mut entry = BreakoutEntry::new(1, cfg, spec(), 99.0, 1_000).unwrap();
    let (_, _, _, _, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    answer(&mut entry, req_id, ExecResult::Resting { oid: 9 }, 2_400);
    let req = entry.cancel("canceled by the user", true, 3_000)[0].req_id();
    entry.take_notes();
    (entry, req, cloid)
}

/// The cancel finds no order: it filled a moment before, and its fill is still on its way. The
/// entry must not say that nothing was opened.
#[test]
fn a_cancel_that_finds_a_filled_order_waits_for_its_fills() {
    let (mut entry, req, cloid) = being_canceled();
    assert!(answer(&mut entry, req, missing(), 3_100).is_empty());
    assert_eq!(entry.state(), EntryState::Closing, "{}", entry.reason());
    assert_eq!(entry.unknown_orders(), vec![cloid], "the exchange is asked");
    assert_eq!(entry.claimed_cloids(), vec![cloid]);
    entry.on_fill(&fill(cloid, "100.2", "1", 1), 3_200);
    assert_eq!(entry.state(), EntryState::Filled);
    assert_eq!(entry.reason(), "filled 1 @ 100.20");

    // the exchange's word comes before the fill
    let (mut entry, req, cloid) = being_canceled();
    answer(&mut entry, req, missing(), 3_100);
    entry.on_order_final(&cloid, d("1"), 3_150);
    assert!(!entry.is_terminal());
    entry.on_fill(&fill(cloid, "100.2", "1", 1), 3_200);
    assert_eq!(entry.reason(), "filled 1 @ 100.20");

    // it had filled nothing: the word ends it, and so does the end of the wait
    let (mut entry, req, cloid) = being_canceled();
    answer(&mut entry, req, missing(), 3_100);
    entry.on_order_final(&cloid, Decimal::ZERO, 3_150);
    assert_eq!(entry.state(), EntryState::Canceled);
    let (mut entry, req, _) = being_canceled();
    answer(&mut entry, req, missing(), 3_100);
    assert!(entry.on_tick(3_100 + DOUBT_WAIT_MS - 1).is_empty());
    assert_eq!(entry.state(), EntryState::Closing);
    assert!(entry.on_tick(3_100 + DOUBT_WAIT_MS).is_empty());
    assert_eq!(entry.state(), EntryState::Canceled);
}

/// The order was canceled, and a fill made before that arrives after the answer: the entry's
/// last word becomes what it bought.
#[test]
fn a_fill_after_the_end_corrects_the_last_word() {
    let (mut entry, req, cloid) = being_canceled();
    answer(&mut entry, req, ExecResult::Canceled, 3_100);
    assert_eq!(entry.state(), EntryState::Canceled);
    entry.take_notes();
    entry.on_fill(&fill(cloid, "100.2", "0.3", 1), 3_200);
    assert_eq!(entry.state(), EntryState::Filled);
    assert_eq!(
        entry.reason(),
        "filled 0.3 of 1 @ 100.20: canceled by the user"
    );
    let said: Vec<&str> = entry.take_notes().iter().map(|n| n.kind).collect();
    assert_eq!(said, ["filled"]);
    // one more: the text follows, nobody is told twice
    entry.on_fill(&fill(cloid, "100.2", "0.2", 2), 3_300);
    assert_eq!(
        entry.reason(),
        "filled 0.5 of 1 @ 100.20: canceled by the user"
    );
    assert!(entry.take_notes().is_empty());
}

/// The size the exchange's answer gave is counted when the wait for its fills ends; the fills
/// that come after that are the same size, not more.
#[test]
fn fills_after_the_wait_are_not_counted_twice() {
    let mut entry = buy_up();
    let (_, _, _, _, req_id, cloid) = placed(&confirm(&mut entry, 100.1, 2_000));
    answer(&mut entry, req_id, filled("1", "100.1"), 2_400);
    entry.on_tick(2_400 + FILLS_WAIT_MS);
    assert_eq!(
        (entry.state(), entry.filled()),
        (EntryState::Filled, d("1"))
    );
    entry.on_fill(&fill(cloid, "100.1", "1", 1), 9_000);
    assert_eq!(entry.filled(), d("1"));
    assert_eq!(entry.reason(), "filled 1 @ 100.10");
}

/// The clock is set back by an hour while the order rests: it does not rest an hour longer.
#[test]
fn a_clock_set_back_does_not_keep_the_order_resting() {
    let hour = 3_600_000;
    let mut cfg = config(true, Cross::Up, "100", "1");
    cfg.style = EntryStyle::Limit;
    cfg.rest_ms = 30_000;
    let mut entry = BreakoutEntry::new(1, cfg, spec(), 99.0, hour).unwrap();
    let (_, _, _, _, req_id, _) = placed(&confirm(&mut entry, 100.1, hour + 1_000));
    answer(
        &mut entry,
        req_id,
        ExecResult::Resting { oid: 9 },
        hour + 1_400,
    );
    assert!(entry.on_tick(hour + 11_400).is_empty());
    // ten seconds of the thirty are gone when the clock steps back
    assert!(entry.on_tick(11_400).is_empty());
    assert!(entry.on_tick(31_300).is_empty());
    let commands = entry.on_tick(31_400);
    assert!(
        matches!(commands.as_slice(), [ExecCmd::CancelByCloid { .. }]),
        "{commands:?}"
    );
    // and a refused cancel is sent again on time after one more step back
    answer(
        &mut entry,
        commands[0].req_id(),
        ExecResult::rejected("HTTP 429: rate limited"),
        31_500,
    );
    assert!(entry.on_tick(1_000).is_empty());
    assert_eq!(entry.on_tick(1_000 + CANCEL_RETRY_MS).len(), 1);
}

#[path = "breakout_review_tests.rs"]
mod review;
