// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use serde_json::json;
use std::str::FromStr;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

/// xyz:NVDA-like market: lot 0.001 share, tick 0.01 above $100.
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
            .map(|(px, sz)| json!({ "px": px, "sz": sz, "n": 1 }))
            .collect()
    };
    L2Book::from_wire(json!({ "coin": "xyz:NVDA", "time": 1, "levels": [side(bids), side(asks)] }))
        .unwrap()
}

fn default_book() -> L2Book {
    book(
        &[("141.64", "100"), ("141.63", "200")],
        &[("141.66", "50"), ("141.67", "300")],
    )
}

fn chase(total: &str) -> MakerChase {
    MakerChase::new(7, ChaseConfig::new("xyz:NVDA", true, d(total)), spec(), 0)
}

fn fill(c: &MakerChase, tid: u64, px: &str, sz: &str, cloid: Cloid) -> Fill {
    Fill {
        coin: "xyz:NVDA".into(),
        oid: 0,
        cloid: Some(cloid),
        tid,
        px: d(px),
        sz: d(sz),
        is_buy: c.config().is_buy,
        fee: None,
        builder_fee: None,
        fee_base: None,
        crossed: false,
        time_ms: 0,
    }
}

fn place(cmds: &[ExecCmd]) -> (u64, Decimal, Decimal, Cloid) {
    match cmds {
        [ExecCmd::Place {
            req_id,
            px,
            sz,
            tif,
            cloid,
            asset,
            ..
        }] => {
            assert_eq!(*tif, Tif::Alo, "the chase must only ever post Alo orders");
            assert_eq!(*asset, 110_002);
            (*req_id, *px, *sz, *cloid)
        }
        other => panic!("expected one Place, got {other:?}"),
    }
}

fn modify(cmds: &[ExecCmd]) -> (u64, u64, Decimal, Decimal, Cloid) {
    match cmds {
        [ExecCmd::Modify {
            req_id,
            oid,
            px,
            sz,
            cloid,
            ..
        }] => (*req_id, *oid, *px, *sz, *cloid),
        other => panic!("expected one Modify, got {other:?}"),
    }
}

fn cancel(cmds: &[ExecCmd]) -> (u64, u64) {
    match cmds {
        [ExecCmd::Cancel { req_id, oid, .. }] => (*req_id, *oid),
        other => panic!("expected one Cancel, got {other:?}"),
    }
}

fn resting(c: &mut MakerChase, req_id: u64, oid: u64, now: u64) -> Vec<ExecCmd> {
    c.on_exec_result(req_id, ExecResult::Resting { oid }, Timing::default(), now)
}

/// Starts a chase and rests the first order at the best bid; returns its cloid.
fn started(c: &mut MakerChase) -> Cloid {
    let (req, px, _, cloid) = place(&c.on_book(&default_book(), 1_000));
    assert_eq!(px, d("141.64"));
    assert!(resting(c, req, 501, 1_010).is_empty());
    cloid
}

#[test]
fn posts_alo_at_best_bid_and_best_ask() {
    let mut buy = chase("10");
    let (_, px, sz, cloid) = place(&buy.on_book(&default_book(), 1_000));
    assert_eq!((px, sz), (d("141.64"), d("10")));
    assert_eq!(crate::parse_cloid(&cloid), Some((7, 0, 1)));
    assert_eq!(buy.snapshot().phase, "placing");

    let mut sell = MakerChase::new(8, ChaseConfig::new("xyz:NVDA", false, d("10")), spec(), 0);
    let (_, px, _, _) = place(&sell.on_book(&default_book(), 1_000));
    assert_eq!(px, d("141.66"));
}

#[test]
fn offset_never_crosses_the_spread() {
    let mut c = chase("10");
    c.cfg.offset_ticks = 2;
    let (_, px, _, _) = place(&c.on_book(&default_book(), 1_000));
    assert_eq!(px, d("141.62"));

    // Improve by one tick: bid 141.64 / ask 141.66 -> rest at 141.65, still inside the spread.
    let mut c = chase("10");
    c.cfg.offset_ticks = -1;
    let (_, px, _, _) = place(&c.on_book(&default_book(), 1_000));
    assert_eq!(px, d("141.65"));

    // One-tick spread: there is no room to improve, so we join the bid instead of crossing.
    let mut c = chase("10");
    c.cfg.offset_ticks = -3;
    let tight = book(&[("141.64", "100")], &[("141.65", "50")]);
    let (_, px, _, _) = place(&c.on_book(&tight, 1_000));
    assert_eq!(px, d("141.64"));
}

#[test]
fn requotes_when_the_bbo_moves_and_only_then() {
    let mut c = chase("10");
    started(&mut c);

    // Same BBO again (only sizes changed): nothing to do.
    let same = book(&[("141.64", "180"), ("141.63", "200")], &[("141.66", "20")]);
    assert!(c.on_book(&same, 1_500).is_empty());
    assert!(c.on_tick(1_600).is_empty());

    // Best bid moves up two ticks: follow it with one modify.
    let up = book(&[("141.66", "40"), ("141.64", "110")], &[("141.68", "50")]);
    let (req, oid, px, sz, _) = modify(&c.on_book(&up, 2_000));
    assert_eq!((oid, px, sz), (501, d("141.66"), d("10")));
    assert_eq!(c.snapshot().phase, "requoting");
    assert!(resting(&mut c, req, 502, 2_020).is_empty());

    let snap = c.snapshot();
    assert_eq!(snap.resting_px.as_deref(), Some("141.66"));
    assert_eq!(snap.stats.requotes, 1);
    assert_eq!(snap.phase, "resting");
}

#[test]
fn does_not_chase_its_own_order() {
    // Improve by one tick, and our order becomes the whole top level.
    let mut c = chase("10");
    c.cfg.offset_ticks = -1;
    let (req, px, _, _) = place(&c.on_book(&default_book(), 1_000));
    assert_eq!(px, d("141.65"));
    resting(&mut c, req, 501, 1_010);

    // The book now shows us alone at 141.65 on top of the old 141.64 level.
    let with_us = book(&[("141.65", "10"), ("141.64", "100")], &[("141.67", "50")]);
    assert!(
        c.on_book(&with_us, 2_000).is_empty(),
        "must not step in front of itself"
    );
    assert!(c.on_tick(5_000).is_empty());

    // Someone else joins our level: "improve by one tick" steps in front of them again,
    // as far as the spread allows...
    let joined = book(&[("141.65", "60"), ("141.64", "100")], &[("141.67", "50")]);
    let (req, _, px, _, _) = modify(&c.on_book(&joined, 6_000));
    assert_eq!(px, d("141.66"));
    resting(&mut c, req, 502, 6_010);
    // ...and with a one-tick spread there is no room left, so it stays put.
    let tight = book(&[("141.66", "10"), ("141.65", "50")], &[("141.67", "50")]);
    assert!(c.on_book(&tight, 7_000).is_empty());
}

#[test]
fn requotes_are_throttled_and_interval_adapts() {
    let mut c = chase("10");
    started(&mut c);
    assert_eq!(c.snapshot().requote_interval_ms, 200);

    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _, _, _, _) = modify(&c.on_book(&up, 2_000));
    resting(&mut c, req, 502, 2_010);

    // 50 ms later the bid moves again: too soon, the requote is deferred...
    let up2 = book(&[("141.66", "40")], &[("141.68", "50")]);
    assert!(c.on_book(&up2, 2_050).is_empty());
    assert!(c.on_tick(2_150).is_empty());
    // ...and goes out once the interval has elapsed.
    let (req, _, px, _, _) = modify(&c.on_tick(2_200));
    assert_eq!(px, d("141.66"));
    resting(&mut c, req, 503, 2_210);

    // Keep flickering: after more than four requotes in two seconds the interval doubles.
    let mut now = 2_210;
    let mut oid = 503;
    for i in 0..3 {
        let (bid, ask) = if i % 2 == 0 {
            ("141.65", "141.67")
        } else {
            ("141.66", "141.68")
        };
        now += 250;
        oid += 1;
        let (req, _, _, _, _) = modify(&c.on_book(&book(&[(bid, "40")], &[(ask, "50")]), now));
        resting(&mut c, req, oid, now + 5);
    }
    assert_eq!(c.snapshot().requote_interval_ms, 400, "interval widened");

    // After a quiet period it relaxes back to the configured minimum.
    c.on_tick(now + 4_000);
    assert_eq!(c.snapshot().requote_interval_ms, 200);
}

#[test]
fn alo_reject_steps_back_one_tick_and_retries() {
    let mut c = chase("10");
    let (req, px, _, _) = place(&c.on_book(&default_book(), 1_000));
    assert_eq!(px, d("141.64"));

    // The ask dropped onto our price before the order arrived.
    let rejected = ExecResult::rejected(
        "Post only order would have immediately matched, bbo was 141.63@141.64.",
    );
    let (req2, px2, _, cloid2) =
        place(&c.on_exec_result(req, rejected.clone(), Timing::default(), 1_020));
    assert_eq!(px2, d("141.63"), "one tick more passive");
    assert_ne!(req, req2);

    // Rejected again: two ticks back.
    let (req3, px3, _, _) = place(&c.on_exec_result(req2, rejected, Timing::default(), 1_040));
    assert_eq!(px3, d("141.62"));
    resting(&mut c, req3, 501, 1_060);
    let snap = c.snapshot();
    assert_eq!(snap.stats.alo_rejects, 2);
    assert_eq!(snap.stats.placed, 1);
    assert_ne!(
        crate::parse_cloid(&cloid2).unwrap().2,
        1,
        "every attempt uses a fresh cloid"
    );

    // The extra distance holds until the book refreshes; then we return to the best bid.
    assert!(c.on_tick(1_500).is_empty());
    let (_, _, px, _, _) = modify(&c.on_book(&default_book(), 2_000));
    assert_eq!(px, d("141.64"));
}

#[test]
fn repeated_alo_rejects_wait_for_a_fresh_book() {
    let mut c = chase("10");
    let (mut req, _, _, _) = place(&c.on_book(&default_book(), 1_000));
    let rejected =
        ExecResult::rejected("Post only order would have immediately matched, bbo was 1@2.");
    for _ in 0..3 {
        let (next, _, _, _) =
            place(&c.on_exec_result(req, rejected.clone(), Timing::default(), 1_010));
        req = next;
    }
    // Fourth reject in a row: stop until the book refreshes.
    assert!(c
        .on_exec_result(req, rejected, Timing::default(), 1_020)
        .is_empty());
    assert!(c.on_tick(1_500).is_empty());
    assert_eq!(c.snapshot().phase, "waiting");
    let lower = book(&[("141.60", "100")], &[("141.62", "50")]);
    let (_, px, _, _) = place(&c.on_book(&lower, 2_000));
    assert_eq!(px, d("141.60"));
}

#[test]
fn partial_fill_then_requote_uses_the_remaining_size() {
    let mut c = chase("10");
    let cloid = started(&mut c);

    assert!(c
        .on_fill(&fill(&c, 1, "141.64", "4", cloid), 1_500)
        .is_empty());
    // A duplicate of the same trade (replayed after a reconnect) is ignored.
    assert!(c
        .on_fill(&fill(&c, 1, "141.64", "4", cloid), 1_501)
        .is_empty());
    let snap = c.snapshot();
    assert_eq!(snap.filled_sz, "4");
    assert_eq!(snap.resting_sz.as_deref(), Some("6"));
    assert!((snap.progress - 0.4).abs() < 1e-9);

    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _, px, sz, cloid2) = modify(&c.on_book(&up, 2_000));
    assert_eq!((px, sz), (d("141.65"), d("6")));
    resting(&mut c, req, 502, 2_010);

    // The rest fills at the new price.
    assert!(c
        .on_fill(&fill(&c, 2, "141.65", "6", cloid2), 2_500)
        .is_empty());
    let snap = c.snapshot();
    assert_eq!(snap.outcome, Some(ChaseOutcome::Done));
    assert_eq!(snap.phase, "done");
    assert_eq!(snap.filled_sz, "10");
    assert_eq!(snap.stats.fills, 2);
    assert!(c.is_terminal());
    // Nothing more is ever emitted.
    assert!(c.on_book(&default_book(), 3_000).is_empty());
    assert!(c.cancel(3_100).is_empty());
}

#[test]
fn savings_are_tracked_against_the_arrival_taker_price() {
    let mut c = chase("10");
    c.cfg.fee = FeeStamp::published(FeeTier::Growth);
    let cloid = started(&mut c);
    c.on_fill(&fill(&c, 1, "141.64", "10", cloid), 1_500);
    let s = c.savings();
    // Taker benchmark: 10 shares at the 141.66 ask.
    assert!((s.benchmark_px - 141.66).abs() < 1e-9);
    assert!((s.price_saved_usd - 0.20).abs() < 1e-9);
    let fees = 1416.4 * (0.00003 + 0.00002);
    assert!((s.fees_paid_usd - fees).abs() < 1e-9);
    assert!((s.saved_usd - (0.20 + 1416.6 * 0.00009 - fees)).abs() < 1e-9);
    assert!(
        s.headline.contains("net of 0.2 bps builder fee"),
        "{}",
        s.headline
    );
}

#[test]
fn iceberg_shows_one_slice_at_a_time() {
    let mut c = chase("30");
    c.cfg.slice_sz = Some(d("10"));
    let (req, _, sz, cloid) = place(&c.on_book(&default_book(), 1_000));
    assert_eq!(sz, d("10"), "only the slice is visible");
    resting(&mut c, req, 501, 1_010);

    // First slice fills -> the second is posted immediately.
    let (req, _, sz, cloid2) = place(&c.on_fill(&fill(&c, 1, "141.64", "10", cloid), 1_500));
    assert_eq!(sz, d("10"));
    assert_ne!(cloid, cloid2);
    resting(&mut c, req, 502, 1_510);

    // Second slice fills in two parts; the third goes out only after it is complete.
    assert!(c
        .on_fill(&fill(&c, 2, "141.64", "3", cloid2), 1_600)
        .is_empty());
    let (req, _, sz, cloid3) = place(&c.on_fill(&fill(&c, 3, "141.64", "7", cloid2), 1_700));
    assert_eq!(sz, d("10"));
    resting(&mut c, req, 503, 1_710);

    assert!(c
        .on_fill(&fill(&c, 4, "141.64", "10", cloid3), 1_800)
        .is_empty());
    let snap = c.snapshot();
    assert_eq!(snap.outcome, Some(ChaseOutcome::Done));
    assert_eq!(snap.stats.slices_done, 3);
    assert_eq!(snap.stats.placed, 3);
}

#[test]
fn iceberg_folds_tail_into_last_slice() {
    // 0.21 shares at ~$141 = $29.7; slices of 0.1 would leave a $1.4 tail (< $10 minimum).
    let mut c = chase("0.21");
    c.cfg.slice_sz = Some(d("0.1"));
    let (req, _, sz, cloid) = place(&c.on_book(&default_book(), 1_000));
    assert_eq!(sz, d("0.1"));
    resting(&mut c, req, 501, 1_010);
    let (_, _, sz, _) = place(&c.on_fill(&fill(&c, 1, "141.64", "0.1", cloid), 1_500));
    assert_eq!(sz, d("0.11"), "the last slice absorbs the tail");
}

#[test]
fn order_below_minimum_notional_fails_fast() {
    let mut c = chase("0.05"); // ~$7
    assert!(c.on_book(&default_book(), 1_000).is_empty());
    let snap = c.snapshot();
    assert_eq!(snap.outcome, Some(ChaseOutcome::Failed));
    assert!(snap.reason.contains("$10 minimum"));
}

#[test]
fn user_cancel_keeps_partial_fills() {
    let mut c = chase("10");
    let cloid = started(&mut c);
    c.on_fill(&fill(&c, 1, "141.64", "2.5", cloid), 1_200);

    let (req, oid) = cancel(&c.cancel(1_500));
    assert_eq!(oid, 501);
    assert_eq!(c.snapshot().phase, "canceling");
    // Book updates while the cancel is in flight do nothing.
    assert!(c.on_book(&default_book(), 1_510).is_empty());

    assert!(c
        .on_exec_result(req, ExecResult::Canceled, Timing::default(), 1_520)
        .is_empty());
    assert_eq!(c.snapshot().phase, "settling");
    assert!(c.on_tick(1_600).is_empty());
    assert!(c.on_tick(1_800).is_empty());
    let snap = c.snapshot();
    assert_eq!(snap.outcome, Some(ChaseOutcome::Canceled));
    assert_eq!(snap.filled_sz, "2.5");
}

#[test]
fn cancel_before_anything_rests_stops_immediately() {
    let mut c = chase("10");
    assert!(c.cancel(500).is_empty());
    assert_eq!(c.snapshot().outcome, Some(ChaseOutcome::Canceled));
    assert!(c.on_book(&default_book(), 1_000).is_empty());
}

#[test]
fn max_chase_parks_the_order_at_the_limit() {
    let mut c = chase("10");
    c.cfg.max_chase_bps = 5.0; // arrival mid 141.65 -> limit 141.72
    started(&mut c);
    assert_eq!(c.snapshot().limit_px.as_deref(), Some("141.72"));

    // The market runs 30 cents higher: we follow only up to the limit.
    let runaway = book(&[("141.95", "40")], &[("141.97", "50")]);
    let (req, _, px, _, _) = modify(&c.on_book(&runaway, 2_000));
    assert_eq!(px, d("141.72"));
    resting(&mut c, req, 502, 2_010);
    assert_eq!(c.snapshot().phase, "parked");
    // Further moves away do not trigger any more requests.
    assert!(c
        .on_book(&book(&[("142.50", "40")], &[("142.52", "50")]), 3_000)
        .is_empty());

    // The market comes back: the chase resumes.
    let (_, _, px, _, _) = modify(&c.on_book(&default_book(), 4_000));
    assert_eq!(px, d("141.64"));
}

#[test]
fn modify_of_filled_order_waits_for_fills() {
    let mut c = chase("10");
    let cloid = started(&mut c);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _, _, _, _) = modify(&c.on_book(&up, 2_000));

    // The order was filled in the meantime; the fill has not reached us yet.
    let gone = ExecResult::rejected("Cannot modify canceled or filled order");
    assert!(c
        .on_exec_result(req, gone, Timing::default(), 2_020)
        .is_empty());
    assert_eq!(c.snapshot().phase, "settling");
    assert!(
        c.on_tick(2_100).is_empty(),
        "must not re-post while the fill may still be in flight"
    );

    // The late fill arrives: the chase completes without ever posting a second order.
    assert!(c
        .on_fill(&fill(&c, 1, "141.64", "10", cloid), 2_200)
        .is_empty());
    let snap = c.snapshot();
    assert_eq!(snap.outcome, Some(ChaseOutcome::Done));
    assert_eq!(snap.stats.placed, 1);
    assert_eq!(snap.filled_sz, "10");
}

#[test]
fn vanished_order_is_reposted_after_settle() {
    let mut c = chase("10");
    started(&mut c);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _, _, _, _) = modify(&c.on_book(&up, 2_000));
    let gone = ExecResult::rejected("Cannot modify canceled or filled order");
    c.on_exec_result(req, gone, Timing::default(), 2_020);
    // No fill ever arrives (the order was canceled elsewhere): after the window we re-post.
    assert!(c.on_tick(3_000).is_empty());
    let (_, px, sz, _) = place(&c.on_tick(3_600));
    assert_eq!((px, sz), (d("141.65"), d("10")));
}

#[test]
fn rejected_modify_cancels_the_original_before_reposting() {
    let mut c = chase("10");
    started(&mut c);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _, _, _, _) = modify(&c.on_book(&up, 2_000));

    let crossed = ExecResult::rejected(
        "Post only order would have immediately matched, bbo was 141.64@141.65.",
    );
    let (req, oid) = cancel(&c.on_exec_result(req, crossed, Timing::default(), 2_020));
    assert_eq!(oid, 501, "the original order is canceled explicitly");
    c.on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_040);
    assert!(c.on_tick(2_100).is_empty());
    // After the settle window: re-post one tick behind the target.
    let (_, px, _, _) = place(&c.on_tick(2_300));
    assert_eq!(px, d("141.64"));
}

#[test]
fn rate_limits_back_off_and_retry() {
    let mut c = chase("10");
    let (req, _, _, _) = place(&c.on_book(&default_book(), 1_000));
    let limited = ExecResult::Rejected {
        kind: RejectKind::RateLimited,
        message: "HTTP 429: rate limited".into(),
    };
    assert!(c
        .on_exec_result(req, limited, Timing::default(), 1_050)
        .is_empty());
    assert!(c.on_tick(1_500).is_empty(), "still backing off");
    let (req, _, _, _) = place(&c.on_tick(2_100));
    // A hard rejection, on the other hand, fails the chase.
    c.on_exec_result(
        req,
        ExecResult::rejected("Insufficient margin to place order."),
        Timing::default(),
        2_200,
    );
    let snap = c.snapshot();
    assert_eq!(snap.outcome, Some(ChaseOutcome::Failed));
    assert!(snap.reason.contains("Insufficient margin"));
}

#[test]
fn cancel_replace_mode_reprices_with_a_fresh_order() {
    let mut c = chase("10");
    c.cfg.reprice_mode = RepriceMode::CancelReplace;
    started(&mut c);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, oid) = cancel(&c.on_book(&up, 2_000));
    assert_eq!(oid, 501);
    c.on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_020);
    assert!(c.on_tick(2_100).is_empty());
    let (_, px, sz, _) = place(&c.on_tick(2_300));
    assert_eq!((px, sz), (d("141.65"), d("10")));
}

#[test]
fn missing_builder_fee_switches_to_cancel_replace() {
    let mut c = chase("10");
    c.cfg.fee = FeeStamp::published(FeeTier::Growth);
    started(&mut c);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _, _, _, cloid2) = modify(&c.on_book(&up, 2_000));
    resting(&mut c, req, 502, 2_010);

    // The exchange reports the fee of this fill, and no part of it went to the builder.
    let mut partial = fill(&c, 1, "141.65", "4", cloid2);
    partial.fee = Some(0.017);
    partial.builder_fee = None;
    c.on_fill(&partial, 2_500);
    assert!(c.builder_lost_on_modify());
    assert_eq!(c.snapshot().reprice_mode, RepriceMode::CancelReplace);

    // From now on a price move produces a cancel (followed by a fresh order with the code).
    let up2 = book(&[("141.66", "40")], &[("141.68", "50")]);
    cancel(&c.on_book(&up2, 3_000));
}

/// The modified order filled at once by a taker: its fill comes over the socket before the answer
/// to the modify. That fill still tells that the builder code was dropped.
#[test]
fn builder_fee_loss_seen_when_the_fill_beats_the_modify_answer() {
    let mut c = chase("10");
    c.cfg.fee = FeeStamp::published(FeeTier::Growth);
    started(&mut c);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _, _, _, cloid2) = modify(&c.on_book(&up, 2_000));
    let mut early = fill(&c, 1, "141.65", "4", cloid2);
    early.fee = Some(0.017);
    early.builder_fee = None;
    c.on_fill(&early, 2_005);
    assert!(c.builder_lost_on_modify(), "seen before the answer");
    resting(&mut c, req, 502, 2_010);
    assert!(c.builder_lost_on_modify());
    assert_eq!(c.snapshot().reprice_mode, RepriceMode::CancelReplace);
}

#[test]
fn builder_fee_present_keeps_modify_mode() {
    let mut c = chase("10");
    c.cfg.fee = FeeStamp::published(FeeTier::Growth);
    started(&mut c);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _, _, _, cloid2) = modify(&c.on_book(&up, 2_000));
    resting(&mut c, req, 502, 2_010);
    let mut partial = fill(&c, 1, "141.65", "4", cloid2);
    partial.fee = Some(0.031);
    partial.builder_fee = Some(0.0057);
    c.on_fill(&partial, 2_500);
    assert!(!c.builder_lost_on_modify());
    assert_eq!(c.snapshot().reprice_mode, RepriceMode::Modify);
}

fn spot_market(coin: &str, sz_decimals: u32) -> MarketSpec {
    MarketSpec {
        coin: coin.into(),
        asset_id: 10_188,
        sz_decimals,
        taker_fee: 0.0007,
        maker_fee: 0.0004,
        spot: true,
    }
}

fn spot_book(coin: &str, bid: &str, ask: &str) -> L2Book {
    L2Book::from_wire(json!({ "coin": coin, "time": 1, "levels": [[{ "px": bid, "sz": "90000", "n": 3 }], [{ "px": ask, "sz": "80000", "n": 2 }]] })).unwrap()
}

/// UPUMP (`@188`, szDecimals 0) trades near 0.0026373: seven decimals, which only the spot grid
/// allows (8 - szDecimals). A spot chase rests there, and never as reduce-only.
#[test]
fn spot_chase_prices_on_the_spot_grid() {
    let upump = spot_market("@188", 0);
    let mut cfg = ChaseConfig::new("@188", false, d("5000"));
    cfg.reduce_only = true;
    let mut sell = MakerChase::new(7, cfg, upump.clone(), 0);
    assert!(
        !sell.snapshot().reduce_only,
        "spot has no reduce-only orders"
    );
    match sell
        .on_book(&spot_book("@188", "0.0026371", "0.0026376"), 1_000)
        .as_slice()
    {
        [ExecCmd::Place {
            px,
            sz,
            tif: Tif::Alo,
            reduce_only,
            ..
        }] => {
            assert_eq!((*px, *sz, *reduce_only), (d("0.0026376"), d("5000"), false));
            assert!(
                px::is_valid_px(*px, upump.grid()) && !px::is_valid_px(*px, 0),
                "a perp could not rest at this price"
            );
        }
        other => panic!("{other:?}"),
    }
    // one tick in front of the bid is one step of 0.0000001
    let mut buy = MakerChase::new(
        8,
        ChaseConfig {
            offset_ticks: -1,
            ..ChaseConfig::new("@188", true, d("5000"))
        },
        upump,
        0,
    );
    match buy
        .on_book(&spot_book("@188", "0.0026371", "0.0026376"), 1_000)
        .as_slice()
    {
        [ExecCmd::Place { px, .. }] => assert_eq!(*px, d("0.0026372")),
        other => panic!("{other:?}"),
    }
}

/// "Builder codes do not apply to the buying side of spot trades": a spot buy's fill without a
/// builder fee after a `batchModify` says nothing about a lost code. A spot sell's still does.
#[test]
fn feeless_spot_buy_keeps_builder_code() {
    for (is_buy, moved, lost) in [
        (true, ("60.51", "60.53"), false),
        (false, ("60.49", "60.51"), true),
    ] {
        let hype = spot_market("@107", 2);
        let mut c = MakerChase::new(7, ChaseConfig::new("@107", is_buy, d("10")), hype, 0);
        let first = c.on_book(&spot_book("@107", "60.50", "60.52"), 1_000);
        resting(&mut c, first[0].req_id(), 501, 1_010);
        let (req, _, _, _, cloid) = modify(&c.on_book(&spot_book("@107", moved.0, moved.1), 2_000));
        resting(&mut c, req, 502, 2_010);
        let mut partial = fill(&c, 1, "60.51", "4", cloid);
        (partial.coin, partial.fee, partial.builder_fee) = ("@107".into(), Some(0.0016), None);
        c.on_fill(&partial, 2_500);
        assert_eq!(c.builder_lost_on_modify(), lost, "is_buy {is_buy}");
    }
}

#[test]
fn overfill_race_shrinks_resting_order() {
    // A fill lands on the old order while a modify for the full size is already in flight.
    let mut c = chase("10");
    let cloid = started(&mut c);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _, _, sz, _) = modify(&c.on_book(&up, 2_000));
    assert_eq!(sz, d("10"));
    assert!(
        c.on_fill(&fill(&c, 1, "141.64", "4", cloid), 2_005)
            .is_empty(),
        "one request at a time"
    );

    // The exchange applied the modify with the stale size: 10 resting, but only 6 still wanted.
    let (_, oid, px, sz, _) = modify(&resting(&mut c, req, 502, 2_010));
    assert_eq!(
        (oid, px, sz),
        (502, d("141.65"), d("6")),
        "resized immediately, bypassing the throttle"
    );
}

#[test]
fn guard_pause_pulls_the_order_and_resume_reposts() {
    let mut c = chase("10");
    started(&mut c);
    let (req, _) = cancel(&c.set_paused(true, 2_000));
    c.on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_020);
    assert!(c.on_tick(2_400).is_empty());
    assert_eq!(c.snapshot().phase, "paused");
    assert!(c.on_book(&default_book(), 2_500).is_empty());
    let (_, px, _, _) = place(&c.set_paused(false, 3_000));
    assert_eq!(px, d("141.64"));
}

#[test]
fn ignores_foreign_books_fills_and_results() {
    let mut c = chase("10");
    let cloid = started(&mut c);
    let mut other = default_book();
    other.coin = "BTC".into();
    assert!(c.on_book(&other, 1_100).is_empty());
    let mut foreign = fill(&c, 9, "141.64", "1", cloid);
    foreign.coin = "BTC".into();
    assert!(c.on_fill(&foreign, 1_200).is_empty());
    let mut wrong_side = fill(&c, 10, "141.64", "1", cloid);
    wrong_side.is_buy = false;
    assert!(c.on_fill(&wrong_side, 1_300).is_empty());
    assert!(c
        .on_exec_result(999, ExecResult::Canceled, Timing::default(), 1_400)
        .is_empty());
    assert_eq!(c.snapshot().filled_sz, "0");
}

#[test]
fn starts_at_time_zero() {
    let mut c = MakerChase::new(1, ChaseConfig::new("xyz:NVDA", true, d("500")), spec(), 0);
    let cmds = c.on_book(&default_book(), 0);
    assert_eq!(cmds.len(), 1, "{:?} / {:?}", cmds, c.snapshot().reason);
}

#[test]
fn alternating_books_always_requote() {
    let deep = |bid: f64| -> L2Book {
        let levels = |start: f64, step: f64| -> Vec<serde_json::Value> {
            (0..20).map(|i| json!({ "px": format!("{:.2}", start + step * i as f64), "sz": "250.5", "n": 3 })).collect()
        };
        L2Book::from_wire(json!({ "coin": "xyz:NVDA", "time": 1, "levels": [levels(bid, -0.01), levels(bid + 0.02, 0.01)] })).unwrap()
    };
    let mut config = ChaseConfig::new("xyz:NVDA", true, d("500"));
    config.min_requote_ms = 0;
    config.max_chase_bps = 5_000.0;
    let mut c = MakerChase::new(1, config, spec(), 0);
    let (req, _, _, _) = place(&c.on_book(&deep(141.64), 0));
    resting(&mut c, req, 1, 0);
    let books = [deep(141.65), deep(141.64)];
    for i in 0..50u64 {
        let now = 10_000 * (i + 1);
        let cmds = c.on_book(&books[(i % 2) as usize], now);
        assert_eq!(
            cmds.len(),
            1,
            "iteration {i}: {:?} phase={} interval={}",
            cmds,
            c.snapshot().phase,
            c.snapshot().requote_interval_ms
        );
        let (req, _, _, _, _) = modify(&cmds);
        resting(&mut c, req, 2 + i, now);
    }
}

#[test]
fn stale_snapshot_does_not_look_like_alone() {
    // We post 500 at a level that shows only 100 from others. Until the book includes our
    // order, that level must not be mistaken for "just us" (which would step back a tick).
    let mut c = chase("500");
    let (req, px, _, _) = place(&c.on_book(&default_book(), 1_000));
    assert_eq!(px, d("141.64"));
    assert!(
        resting(&mut c, req, 501, 1_010).is_empty(),
        "no requote right after resting"
    );
    assert!(c.on_tick(2_000).is_empty());
    // The refreshed book now includes us (100 + 500): still nothing to do.
    let with_us = book(&[("141.64", "600"), ("141.63", "200")], &[("141.66", "50")]);
    assert!(c.on_book(&with_us, 3_000).is_empty());
    // The others leave and the level is exactly our size: now we really are alone on top,
    // and "join" follows the best price of the rest of the book.
    let alone = book(&[("141.64", "500"), ("141.63", "200")], &[("141.66", "50")]);
    let (_, _, px, _, _) = modify(&c.on_book(&alone, 4_000));
    assert_eq!(px, d("141.63"));
}

/// A book whose levels carry the number of orders the exchange counts at them.
fn book_n(bids: &[(&str, &str, u32)], asks: &[(&str, &str, u32)]) -> L2Book {
    let side = |levels: &[(&str, &str, u32)]| -> Vec<serde_json::Value> {
        levels
            .iter()
            .map(|(px, sz, n)| json!({ "px": px, "sz": sz, "n": n }))
            .collect()
    };
    L2Book::from_wire(json!({ "coin": "xyz:NVDA", "time": 1, "levels": [side(bids), side(asks)] }))
        .unwrap()
}

/// The live session's false retreat. Another trader bids exactly our size at the touch, alone;
/// we join him. The exchange's answer outruns the book, so what the chase holds when its order
/// is confirmed is the picture from before the order: one order of our size at our price. That
/// is the other trader's, not our echo - the chase must not leave a touch that is still held.
#[test]
fn a_level_of_our_size_from_before_our_order_is_somebody_else_s() {
    let mut c = chase("100");
    let before = book(
        &[("141.64", "100"), ("141.63", "200")],
        &[("141.66", "50"), ("141.67", "300")],
    );
    let (req, px, sz, _) = place(&c.on_book(&before, 1_000));
    assert_eq!((px, sz), (d("141.64"), d("100")));
    assert!(
        resting(&mut c, req, 501, 1_010).is_empty(),
        "no retreat from a touch another trader holds"
    );
    assert!(c.on_tick(1_500).is_empty());
    // the same picture again (a snapshot formed before the order arrived): still the other's
    assert!(c.on_book(&before, 1_600).is_empty());
    // the book with both
    let both = book_n(
        &[("141.64", "200", 2), ("141.63", "200", 1)],
        &[("141.66", "50", 1), ("141.67", "300", 1)],
    );
    assert!(c.on_book(&both, 1_700).is_empty());
    assert!(c.on_tick(9_000).is_empty(), "queued with him: it stays");
    assert_eq!(c.snapshot().stats.requotes, 0);
    // he leaves. One order of our size, after a snapshot that showed the level change: ours
    // alone, and "join" follows the best price of the rest of the book
    let (_, oid, px, _, _) = modify(&c.on_book(&before, 9_100));
    assert_eq!((oid, px), (501, d("141.63")));
}

/// The other trader leaves in the very snapshot our order arrives in: the level never looks
/// different from before. For the echo window it is taken for his; an order that has rested
/// that long has been in every snapshot since, so the level is ours alone.
#[test]
fn a_level_that_never_changed_is_ours_once_the_echo_window_is_over() {
    let mut c = chase("100");
    let before = book(
        &[("141.64", "100"), ("141.63", "200")],
        &[("141.66", "50"), ("141.67", "300")],
    );
    let (req, _, _, _) = place(&c.on_book(&before, 1_000));
    assert!(resting(&mut c, req, 501, 1_010).is_empty());
    assert!(c.on_book(&before, 1_400).is_empty());
    assert!(c.on_tick(2_009).is_empty(), "inside the window");
    let (_, _, px, _, _) = modify(&c.on_tick(2_010));
    assert_eq!(px, d("141.63"));
}

/// The count of orders at a level is the exchange's. Two orders at our price are never ours
/// alone, even when they add up to exactly what we believe we have left - here 30 of ours
/// filled (the fill is still on its way) while another trader rests 30 beside the 70 left.
#[test]
fn two_orders_at_our_price_are_never_ours_alone() {
    let mut c = chase("100");
    let thin = book(
        &[("141.64", "60"), ("141.63", "200")],
        &[("141.66", "50"), ("141.67", "300")],
    );
    let (req, _, _, _) = place(&c.on_book(&thin, 1_000));
    assert!(resting(&mut c, req, 501, 1_010).is_empty());
    let both = book_n(
        &[("141.64", "160", 2), ("141.63", "200", 1)],
        &[("141.66", "50", 1)],
    );
    assert!(c.on_book(&both, 1_200).is_empty());
    let two = book_n(
        &[("141.64", "100", 2), ("141.63", "200", 1)],
        &[("141.66", "50", 1)],
    );
    assert!(
        c.on_book(&two, 5_000).is_empty(),
        "100 in two orders: somebody rests there with us"
    );
    assert!(c.on_tick(9_000).is_empty());
    // one order of 100: ours
    let one = book_n(
        &[("141.64", "100", 1), ("141.63", "200", 1)],
        &[("141.66", "50", 1)],
    );
    let (_, _, px, _, _) = modify(&c.on_book(&one, 9_500));
    assert_eq!(px, d("141.63"));
}

/// Paper. The market data a paper desk reads never shows its orders, so a level of exactly our
/// size at our price is somebody else's for as long as it stands, and nothing of ours is taken
/// out of a level the order left (it never was in this book).
#[test]
fn in_a_book_that_never_shows_our_orders_nothing_is_ours() {
    let mut cfg = ChaseConfig::new("xyz:NVDA", true, d("100"));
    cfg.own_in_book = false;
    let mut c = MakerChase::new(7, cfg, spec(), 0);
    let held = book(
        &[("141.64", "100"), ("141.63", "200")],
        &[("141.66", "50"), ("141.67", "300")],
    );
    let (req, px, _, _) = place(&c.on_book(&held, 1_000));
    assert_eq!(px, d("141.64"));
    assert!(resting(&mut c, req, 501, 1_010).is_empty());
    assert!(c.on_book(&held, 3_000).is_empty());
    assert!(
        c.on_tick(60_000).is_empty(),
        "the other trader's, however long"
    );
    // he leaves: the market's best bid is 141.63, and the order joins it
    let left = book(
        &[("141.63", "200"), ("141.62", "50")],
        &[("141.66", "50"), ("141.67", "300")],
    );
    let (req, _, px, _, _) = modify(&c.on_book(&left, 61_000));
    assert_eq!(px, d("141.63"));
    assert!(resting(&mut c, req, 502, 61_010).is_empty());
    // a trader bids 100 at 141.64 again: followed at once (a desk that looked for its own old
    // order there would have taken these 100 for it and stayed behind)
    let (_, _, px, _, _) = modify(&c.on_book(&held, 61_300));
    assert_eq!(px, d("141.64"));
}

fn shielded(total: &str) -> MakerChase {
    let mut cfg = ChaseConfig::new("xyz:NVDA", true, d(total));
    cfg.min_requote_ms = 200;
    cfg.shield = ShieldConfig {
        cooldown_ms: 1_000,
        verdict_after_ms: 3_000,
        ..ShieldConfig::default()
    };
    MakerChase::new(7, cfg, spec(), 0)
}

#[test]
fn depth_collapse_triggers_retreat() {
    let mut c = shielded("10");
    let deep = book(
        &[("141.64", "400"), ("141.63", "300"), ("141.62", "300")],
        &[("141.66", "200"), ("141.67", "200")],
    );
    let (req, _, _, _) = place(&c.on_book(&deep, 1_000));
    resting(&mut c, req, 501, 1_010);
    assert!(c.on_book(&deep, 1_100).is_empty());

    // 300 ms later the bids under us vanish: 1000 -> 150 (85% gone), same BBO.
    let thin = book(
        &[("141.64", "60"), ("141.63", "50"), ("141.62", "40")],
        &[("141.66", "200"), ("141.67", "200")],
    );
    let (req, oid, px, _, _) = modify(&c.on_book(&thin, 1_400));
    assert_eq!(oid, 501);
    assert_eq!(
        px,
        d("141.62"),
        "two ticks back, bypassing the 200 ms throttle"
    );
    resting(&mut c, req, 502, 1_410);
    let snap = c.snapshot();
    assert_eq!(snap.phase, "retreat");
    assert_eq!(snap.shield.stats.retreats, 1);
    assert_eq!(snap.shield.stats.depth_shocks, 1);
    assert_eq!(snap.shield.active_until_ms, Some(2_400));
    assert!(snap
        .events
        .iter()
        .any(|e| e.kind == "shield" && e.text.contains("collapsed")));
    let notes = c.take_notes();
    assert_eq!(notes.len(), 1, "one note for the host execution log");
    assert!(c.take_notes().is_empty(), "notes are drained");

    // During the cooldown the same thin book does not pull us back to the BBO.
    assert!(c.on_book(&thin, 2_000).is_empty());
    assert!(c.on_tick(2_300).is_empty());
    // Cooldown over: back to the best bid.
    let (req, _, px, _, _) = modify(&c.on_tick(2_500));
    assert_eq!(px, d("141.64"));
    resting(&mut c, req, 503, 2_510);
    assert_eq!(c.snapshot().phase, "resting");
}

#[test]
fn retreat_verdict_reports_the_move_after_the_retreat() {
    let mut c = shielded("10");
    let deep = book(
        &[("141.64", "400"), ("141.63", "300")],
        &[("141.66", "200")],
    );
    let (req, _, _, _) = place(&c.on_book(&deep, 1_000));
    resting(&mut c, req, 501, 1_010);
    assert!(c.on_book(&deep, 1_100).is_empty(), "baseline after the ack");
    let thin = book(&[("141.64", "20"), ("141.63", "20")], &[("141.66", "200")]);
    let (req, _, _, _, _) = modify(&c.on_book(&thin, 1_300));
    resting(&mut c, req, 502, 1_310);

    // 3 s later the market indeed traded down 10 cents (7 bps): the toxic flow was real.
    let lower = book(
        &[("141.54", "100"), ("141.53", "100")],
        &[("141.56", "100")],
    );
    c.on_book(&lower, 4_400);
    let snap = c.snapshot();
    assert_eq!(snap.shield.stats.verdicts, 1);
    assert_eq!(snap.shield.stats.confirmed, 1);
    assert!(
        (snap.shield.stats.adverse_bps_sum - 7.06).abs() < 0.1,
        "{}",
        snap.shield.stats.adverse_bps_sum
    );
    let verdict = snap
        .events
        .iter()
        .find(|e| e.text.contains("retreat verdict"))
        .expect("verdict logged");
    assert!(
        verdict.text.contains("+7.1 bps") && verdict.text.contains("confirmed"),
        "{}",
        verdict.text
    );
    assert_eq!(c.take_notes().len(), 2, "retreat + verdict");
    // Estimated adverse selection avoided: 7.06 bps of the $1,416.40 that was resting at the touch.
    assert!(
        (snap.shield.stats.saved_usd_est - 1.0).abs() < 0.01,
        "{}",
        snap.shield.stats.saved_usd_est
    );
}

#[test]
fn false_alarm_is_reported_as_such() {
    let mut c = shielded("10");
    let deep = book(
        &[("141.64", "400"), ("141.63", "300")],
        &[("141.66", "200")],
    );
    let (req, _, _, _) = place(&c.on_book(&deep, 1_000));
    resting(&mut c, req, 501, 1_010);
    assert!(c.on_book(&deep, 1_100).is_empty(), "baseline after the ack");
    let thin = book(&[("141.64", "20"), ("141.63", "20")], &[("141.66", "200")]);
    let (req, _, _, _, _) = modify(&c.on_book(&thin, 1_300));
    resting(&mut c, req, 502, 1_310);
    // The market did not move.
    c.on_book(&deep, 4_400);
    let stats = c.snapshot().shield.stats;
    assert_eq!(
        (stats.verdicts, stats.confirmed, stats.false_alarms),
        (1, 0, 1)
    );
}

#[test]
fn imbalance_triggers_only_when_crossing_the_threshold() {
    let mut c = shielded("10");
    let balanced = book(
        &[("141.64", "100"), ("141.63", "100")],
        &[("141.66", "100"), ("141.67", "100")],
    );
    let (req, _, _, _) = place(&c.on_book(&balanced, 1_000));
    resting(&mut c, req, 501, 1_010);
    assert!(
        c.on_book(&balanced, 1_100).is_empty(),
        "first sample after the ack sets the baseline"
    );
    // Asks pile up to 6:1 against our bid.
    let heavy = book(
        &[("141.64", "100"), ("141.63", "100")],
        &[("141.66", "700"), ("141.67", "500")],
    );
    let (req, _, px, _, _) = modify(&c.on_book(&heavy, 1_200));
    assert_eq!(px, d("141.62"));
    resting(&mut c, req, 502, 1_210);
    assert_eq!(c.snapshot().shield.stats.imbalances, 1);
    // Still 6:1 on the next update: no second trip (the ratio did not cross again).
    assert!(c.on_book(&heavy, 1_500).is_empty());
    assert_eq!(c.snapshot().shield.stats.retreats, 1);
}

#[test]
fn own_order_is_excluded_from_the_depth_signal() {
    // We are the whole top level. When our order shows up in the book the "depth" must not be
    // read as having jumped, and when it is removed (filled) nothing must trip either.
    let mut c = shielded("10");
    let before = book(
        &[("141.63", "100"), ("141.62", "100")],
        &[("141.66", "100")],
    );
    c.cfg.offset_ticks = -1;
    let (req, px, _, _) = place(&c.on_book(&before, 1_000));
    assert_eq!(px, d("141.64"));
    resting(&mut c, req, 501, 1_010);
    let with_us = book(
        &[("141.64", "10"), ("141.63", "100"), ("141.62", "100")],
        &[("141.66", "100")],
    );
    assert!(c.on_book(&with_us, 1_100).is_empty());
    assert!(c.on_book(&with_us, 1_300).is_empty());
    assert_eq!(c.snapshot().shield.stats.retreats, 0);
}

#[test]
fn oracle_shift_against_the_order_triggers_a_retreat() {
    let mut c = shielded("10");
    started(&mut c);
    assert!(
        c.on_ctx(141.65, 1_100).is_empty(),
        "first reading only anchors"
    );
    assert!(
        c.on_ctx(141.63, 1_200).is_empty(),
        "1.4 bps: below the 3 bps threshold"
    );
    // 6 bps down against a resting buy.
    let (req, _, px, _, _) = modify(&c.on_ctx(141.545, 1_300));
    assert_eq!(px, d("141.62"));
    resting(&mut c, req, 502, 1_310);
    assert_eq!(c.snapshot().shield.stats.oracle_shifts, 1);
    // An oracle move in our favour never trips.
    c.on_ctx(141.70, 2_600);
    assert_eq!(c.snapshot().shield.stats.retreats, 1);
}

#[test]
fn shield_can_be_disabled() {
    let mut c = shielded("10");
    c.cfg.shield.enabled = false;
    let deep = book(
        &[("141.64", "400"), ("141.63", "300")],
        &[("141.66", "200")],
    );
    let (req, _, _, _) = place(&c.on_book(&deep, 1_000));
    resting(&mut c, req, 501, 1_010);
    let thin = book(&[("141.64", "20"), ("141.63", "20")], &[("141.66", "200")]);
    assert!(c.on_book(&thin, 1_300).is_empty());
    assert!(c.on_ctx(141.65, 1_400).is_empty());
    assert!(c.on_ctx(141.0, 1_500).is_empty());
    assert_eq!(c.snapshot().shield.stats.retreats, 0);
    assert!(!c.snapshot().shield.enabled);
}

/// The book often shows our new order before the exchange's acknowledgement arrives. Counting it
/// as someone else's depth and then subtracting it after the ack would look like a collapse.
#[test]
fn early_own_order_does_not_trip_shield() {
    let mut c = shielded("600");
    // 600 shares is most of the depth on our side.
    let before = book(
        &[("141.64", "100"), ("141.63", "50"), ("141.62", "50")],
        &[("141.66", "300"), ("141.67", "300")],
    );
    let (req, px, _, _) = place(&c.on_book(&before, 1_000));
    assert_eq!(px, d("141.64"));
    // Our order is visible in the book while the request is still in flight.
    let with_us = book(
        &[("141.64", "700"), ("141.63", "50"), ("141.62", "50")],
        &[("141.66", "300"), ("141.67", "300")],
    );
    assert!(c.on_book(&with_us, 1_050).is_empty());
    // Acknowledged: now our 600 are subtracted, leaving the same 200 of others.
    resting(&mut c, req, 501, 1_100);
    assert!(c.on_book(&with_us, 1_150).is_empty());
    assert!(c.on_book(&with_us, 1_300).is_empty());
    assert_eq!(
        c.snapshot().shield.stats.retreats,
        0,
        "no self-inflicted retreat"
    );
    // A real collapse afterwards is still caught.
    let thin = book(
        &[("141.64", "610"), ("141.63", "5"), ("141.62", "5")],
        &[("141.66", "300"), ("141.67", "300")],
    );
    let (_, _, px, _, _) = modify(&c.on_book(&thin, 1_500));
    assert_eq!(px, d("141.62"));
    assert_eq!(c.snapshot().shield.stats.depth_shocks, 1);
}

#[test]
fn req_base_separates_two_chases_of_one_owner() {
    let mut c = MakerChase::new(7, ChaseConfig::new("xyz:NVDA", true, d("10")), spec(), 0)
        .with_req_base(1 << 32);
    let (req, _, _, _) = place(&c.on_book(&default_book(), 1_000));
    assert_eq!(req, 1 << 32);
}

/// A fill of another order on the same market and side (same leg tag, different client order
/// id) must never be counted by the chase.
#[test]
fn foreign_fills_are_ignored() {
    let mut c = chase("10");
    let cloid = started(&mut c);
    // Same engine id and leg tag, but a sequence number this chase never used.
    let mut foreign = fill(&c, 1, "141.64", "4", crate::make_cloid(7, 0, 999));
    assert!(c.on_fill(&foreign, 1_500).is_empty());
    foreign.cloid = None;
    foreign.oid = 424_242;
    assert!(
        c.on_fill(&foreign, 1_510).is_empty(),
        "unknown oid without a cloid"
    );
    assert_eq!(c.snapshot().filled_sz, "0");
    // Its own fill still counts, also after the chase has finished.
    c.cancel(1_600);
    c.on_exec_result(
        c.next_req - 1,
        ExecResult::Canceled,
        Timing::default(),
        1_610,
    );
    c.on_tick(2_000);
    assert!(c.is_terminal());
    c.on_fill(&fill(&c, 2, "141.64", "3", cloid), 2_100);
    assert_eq!(
        c.snapshot().filled_sz,
        "3",
        "a late fill of our own order is still accounted for"
    );
}

#[test]
fn prices_are_reported_on_the_tick_grid() {
    let mut c = chase("10");
    let book = book(&[("141.6", "100")], &[("141.7", "50")]);
    let (req, px, _, _) = place(&c.on_book(&book, 1_000));
    assert_eq!(px, d("141.6"));
    resting(&mut c, req, 501, 1_010);
    let snap = c.snapshot();
    assert_eq!(
        snap.resting_px.as_deref(),
        Some("141.60"),
        "two decimals at this price level"
    );
    assert!(
        snap.events.iter().any(|e| e.text == "post 10 @ 141.60"),
        "{:?}",
        snap.events
    );
}

fn cancel_by_cloid(cmds: &[ExecCmd]) -> (u64, Cloid) {
    match cmds {
        [ExecCmd::CancelByCloid { req_id, cloid, .. }] => (*req_id, *cloid),
        other => panic!("expected one CancelByCloid, got {other:?}"),
    }
}

#[test]
fn lost_placement_answer_is_cleared_by_cloid() {
    let mut c = chase("10");
    let (req, _, _, cloid) = place(&c.on_book(&default_book(), 1_000));
    let lost = ExecResult::transport("timeout waiting for the exchange");
    assert!(
        c.on_exec_result(req, lost, Timing::default(), 1_200)
            .is_empty(),
        "nothing new while the doubt lasts"
    );
    assert_eq!(c.snapshot().phase, "checking");
    assert!(
        c.claimed_cloids().contains(&cloid),
        "the unconfirmed order is still ours: never an orphan"
    );
    // Book updates do not make it post a second order.
    assert!(c.on_book(&default_book(), 1_250).is_empty());
    let (clear_req, cleared) = cancel_by_cloid(&c.on_tick(1_600));
    assert_eq!(
        cleared, cloid,
        "the order that got no answer is canceled by its client id"
    );
    // It was resting: canceled. After its fills had time to land, a fresh order goes out.
    assert!(c
        .on_exec_result(clear_req, ExecResult::Canceled, Timing::default(), 1_700)
        .is_empty());
    assert!(c.on_tick(2_000).is_empty(), "settling");
    assert!(c.on_tick(2_700).is_empty(), "settling");
    let (_, px, sz, fresh) = place(&c.on_tick(3_300));
    assert_ne!(fresh, cloid);
    assert_eq!((px, sz), (d("141.64"), d("10")));
}

#[test]
fn unconfirmed_order_that_filled_is_not_reposted() {
    let mut c = chase("10");
    let (req, _, _, cloid) = place(&c.on_book(&default_book(), 1_000));
    c.on_exec_result(
        req,
        ExecResult::transport("connection reset"),
        Timing::default(),
        1_100,
    );
    let (clear_req, _) = cancel_by_cloid(&c.on_tick(1_500));
    // Not on the book: either it never landed or it filled. Here it filled completely, and the
    // fill arrives during the settle window: nothing is re-posted.
    let missing = ExecResult::rejected("Order was never placed, already canceled, or filled.");
    assert!(c
        .on_exec_result(clear_req, missing, Timing::default(), 1_550)
        .is_empty());
    c.on_fill(&fill(&c, 9, "141.64", "10", cloid), 1_700);
    for now in [2_500, 3_300, 4_000] {
        assert!(c.on_tick(now).is_empty());
    }
    assert_eq!(
        c.outcome(),
        Some(ChaseOutcome::Done),
        "filled by the order whose answer was lost: no duplicate"
    );
}

#[test]
fn order_missing_at_resync_is_reposted() {
    let mut c = chase("10");
    let cloid = started(&mut c);
    assert_eq!(c.resting_cloids(), vec![cloid]);
    assert!(
        c.on_order_gone(cloid, 2_000).is_empty(),
        "waits for late fills first"
    );
    assert_eq!(c.snapshot().phase, "settling");
    assert!(c.on_tick(2_800).is_empty());
    let (_, _, sz, fresh) = place(&c.on_tick(3_600));
    assert_ne!(fresh, cloid);
    assert_eq!(sz, d("10"));
    // A gone notice for someone else's order changes nothing.
    assert!(c.on_order_gone(make_cloid(99, 0, 1), 3_700).is_empty());
}

/// Ticks every 50 ms from `from` until the chase sends something; panics after `limit`.
fn next_command(c: &mut MakerChase, from: u64, limit: u64) -> (u64, Vec<ExecCmd>) {
    let mut t = from;
    loop {
        let cmds = c.on_tick(t);
        if !cmds.is_empty() {
            return (t, cmds);
        }
        t += 50;
        assert!(t <= limit, "nothing was sent until {limit}");
    }
}

/// A requote cancel refused for a reason the classifier does not know (a nonce clash leaves the
/// order on the book) is sent again after a back-off. Counting it as "order gone" would post a
/// second full-size order next to the live one.
#[test]
fn refused_requote_cancel_is_retried() {
    let mut c = chase("10");
    c.cfg.reprice_mode = RepriceMode::CancelReplace;
    started(&mut c);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, oid) = cancel(&c.on_book(&up, 2_000));
    assert_eq!(oid, 501);
    c.on_exec_result(
        req,
        ExecResult::rejected("Invalid nonce: duplicate nonce"),
        Timing::default(),
        2_020,
    );
    let (t, retry) = next_command(&mut c, 2_050, 15_000);
    let (req, oid) = cancel(&retry);
    assert_eq!(
        oid, 501,
        "the same order is canceled again - no new order next to it"
    );
    assert!(t >= 3_000, "after the back-off ({t})");
    c.on_exec_result(req, ExecResult::Canceled, Timing::default(), t + 10);
    let (_, px, sz, _) = place(&c.on_tick(t + 400));
    assert_eq!((px, sz), (d("141.65"), d("10")));
}

/// The same refusal on a user cancel: the chase keeps canceling (and keeps claiming the order)
/// instead of reporting "canceled" while the order may still rest.
#[test]
fn refused_user_cancel_is_retried() {
    let mut c = chase("10");
    let cloid = started(&mut c);
    let (req, _) = cancel(&c.cancel(2_000));
    c.on_exec_result(
        req,
        ExecResult::rejected("Invalid nonce: duplicate nonce"),
        Timing::default(),
        2_010,
    );
    assert!(c.on_tick(2_500).is_empty(), "backing off");
    assert!(
        !c.is_terminal() && c.claimed_cloids().contains(&cloid),
        "still ours until the cancel lands"
    );
    let (req, oid) = cancel(&c.on_tick(3_100));
    assert_eq!(oid, 501);
    c.on_exec_result(req, ExecResult::Canceled, Timing::default(), 3_110);
    c.on_tick(3_500);
    assert_eq!(c.outcome(), Some(ChaseOutcome::Canceled));
}

/// The clearing cancel of an unconfirmed order refused for an unclassified reason: the order may
/// still rest, so it stays unconfirmed and is cleared again, not forgotten.
#[test]
fn refused_clearing_cancel_is_retried() {
    let mut c = chase("10");
    let (req, _, _, cloid) = place(&c.on_book(&default_book(), 1_000));
    c.on_exec_result(
        req,
        ExecResult::transport("connection reset"),
        Timing::default(),
        1_100,
    );
    let (clear_req, _) = cancel_by_cloid(&c.on_tick(1_500));
    c.on_exec_result(
        clear_req,
        ExecResult::rejected("Invalid nonce: duplicate nonce"),
        Timing::default(),
        1_550,
    );
    assert!(c.claimed_cloids().contains(&cloid));
    let (_, next) = next_command(&mut c, 1_600, 15_000);
    let (_, again) = cancel_by_cloid(&next);
    assert_eq!(
        again, cloid,
        "cleared again, never re-posted while it may rest"
    );
}

/// A modify whose answer is lost is cleared by client id; the answer opens a settle window and
/// forces a cancel of the original. If that cancel is rate-limited the window must not expire
/// into `slice = None` and a second order next to the still-resting original: the cancel is
/// retried first, and the 1.5 s window is never shortened.
#[test]
fn lost_modify_answer_then_rate_limited_cancel() {
    for clear_answer in [
        ExecResult::rejected("Order was never placed, already canceled, or filled."),
        ExecResult::Canceled,
    ] {
        let mut c = chase("10");
        started(&mut c);
        let up = book(&[("141.65", "40")], &[("141.67", "50")]);
        let (req, _, _, _, new_cloid) = modify(&c.on_book(&up, 2_000));
        assert!(c
            .on_exec_result(
                req,
                ExecResult::transport("timeout"),
                Timing::default(),
                2_150
            )
            .is_empty());
        let (clear_req, cleared) = cancel_by_cloid(&c.on_tick(2_500));
        assert_eq!(cleared, new_cloid);
        let (cancel_req, oid) =
            cancel(&c.on_exec_result(clear_req, clear_answer.clone(), Timing::default(), 2_600));
        assert_eq!(oid, 501, "the original is canceled explicitly");
        let limited = ExecResult::Rejected {
            kind: RejectKind::RateLimited,
            message: "HTTP 429: rate limited".into(),
        };
        assert!(c
            .on_exec_result(cancel_req, limited, Timing::default(), 2_700)
            .is_empty());
        // 501 still rests: the next command is the retried cancel, never a new order.
        let (t, next) = next_command(&mut c, 2_750, 20_000);
        let (req, oid) = cancel(&next);
        assert_eq!(oid, 501, "{clear_answer:?}");
        c.on_exec_result(req, ExecResult::Canceled, Timing::default(), t + 10);
        let (t2, placed) = next_command(&mut c, t + 50, t + 5_000);
        place(&placed);
        assert!(
            t2 >= 4_100,
            "{clear_answer:?}: the window opened at 2.6 s lasts 1.5 s ({t2})"
        );
    }
}

fn refused() -> ExecResult {
    ExecResult::rejected("Invalid nonce: duplicate nonce")
}

fn rate_limited() -> ExecResult {
    ExecResult::Rejected {
        kind: RejectKind::RateLimited,
        message: "HTTP 429: rate limited".into(),
    }
}

/// A cancel refused for a reason the chase does not recognise is retried with a growing back-off.
/// The refusal must not reset the error streak, or every retry would wait the first step (1 s).
#[test]
fn refused_cancel_back_off_grows() {
    let mut c = chase("10");
    started(&mut c);
    let (mut req, _) = cancel(&c.cancel(2_000));
    let (mut t, mut gaps) = (2_000, Vec::new());
    for _ in 1..MAX_CANCEL_REFUSALS {
        c.on_exec_result(req, refused(), Timing::default(), t);
        let (next, cmds) = next_command(&mut c, t + 50, t + 60_000);
        gaps.push(next - t);
        req = cancel(&cmds).0;
        t = next;
    }
    assert_eq!(gaps, [1_000, 2_000, 4_000, 8_000]);
}

/// After MAX_CANCEL_REFUSALS refusals it does not recognise, the chase stops retrying: the order
/// counts as gone, the log says it may still rest, and the user's cancel completes (so a pair's
/// "Close Pair" is not held up for good). Rate limits and lost answers are retried without
/// counting.
#[test]
fn cancel_refused_five_times_is_given_up() {
    let mut c = chase("10");
    let cloid = started(&mut c);
    let (mut req, _) = cancel(&c.cancel(2_000));
    let mut t = 2_000;
    for answer in [
        refused(),
        rate_limited(),
        refused(),
        ExecResult::transport("timeout"),
        refused(),
        refused(),
    ] {
        c.on_exec_result(req, answer, Timing::default(), t);
        let (next, cmds) = next_command(&mut c, t + 50, t + 60_000);
        req = cancel(&cmds).0;
        t = next;
    }
    // The fifth: no more retries. The order stays claimed while its late fills may still land.
    c.on_exec_result(req, refused(), Timing::default(), t);
    assert!(c.on_tick(t + 100).is_empty());
    assert!(!c.is_terminal() && c.claimed_cloids().contains(&cloid));
    assert!(c
        .snapshot()
        .events
        .iter()
        .any(|e| e.text.contains("may still rest")));
    for step in 1..=40 {
        assert!(
            c.on_tick(t + step * 50).is_empty(),
            "nothing is sent after giving up"
        );
    }
    assert_eq!(c.outcome(), Some(ChaseOutcome::Canceled));
    assert!(
        c.snapshot().reason.contains("may still rest"),
        "{}",
        c.snapshot().reason
    );
}

/// The same give-up on the cancel of a re-price (cancel + replace): the chase ends as failed
/// instead of posting a second order next to one that may still rest.
#[test]
fn given_up_requote_cancel_never_doubles_order() {
    let mut c = chase("10");
    c.cfg.reprice_mode = RepriceMode::CancelReplace;
    started(&mut c);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (mut req, _) = cancel(&c.on_book(&up, 2_000));
    let mut t = 2_000;
    for _ in 1..MAX_CANCEL_REFUSALS {
        c.on_exec_result(req, refused(), Timing::default(), t);
        let (next, cmds) = next_command(&mut c, t + 50, t + 60_000);
        req = cancel(&cmds).0;
        t = next;
    }
    c.on_exec_result(req, refused(), Timing::default(), t);
    for step in 1..=100 {
        assert!(c.on_book(&up, t + step * 50).is_empty() && c.on_tick(t + step * 50).is_empty());
    }
    assert_eq!(c.outcome(), Some(ChaseOutcome::Failed));
    assert!(
        c.snapshot().reason.contains("may still rest"),
        "{}",
        c.snapshot().reason
    );
}

/// The wall clock steps back (a time sync): a settle window never outlasts its own length from
/// the new time.
#[test]
fn clock_step_back_keeps_settle_window() {
    let mut c = chase("10");
    c.cfg.reprice_mode = RepriceMode::CancelReplace;
    started(&mut c);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _) = cancel(&c.on_book(&up, 60_000));
    c.on_exec_result(req, ExecResult::Canceled, Timing::default(), 60_010); // a 250 ms window
                                                                            // The clock steps back by about a minute.
    assert!(
        c.on_tick(1_000).is_empty(),
        "still inside the 250 ms window"
    );
    let (_, px, sz, _) = place(&c.on_tick(1_300));
    assert_eq!((px, sz), (d("141.65"), d("10")));
}

/// The host bounds Max Chase to 10,000 bps and so does the engine; unbounded, a huge value
/// overflows the decimal limit computation.
#[test]
fn huge_max_chase_is_bounded() {
    let mut c = chase("1");
    c.cfg.max_chase_bps = 1e30;
    let high = book(&[("61709", "1")], &[("61711", "1")]);
    let (_, px, _, _) = place(&c.on_book(&high, 1_000));
    assert_eq!(px, d("61709"));
    assert_eq!(
        c.snapshot().limit_px.as_deref(),
        Some("123420"),
        "arrival mid 61710 + 100 %"
    );
}

/// A NaN or infinite oracle price is ignored; as the baseline it would skip the next
/// oracle-shift check.
#[test]
fn a_nan_oracle_price_is_ignored() {
    let mut c = shielded("10");
    started(&mut c);
    assert!(c.on_ctx(141.65, 1_100).is_empty());
    assert!(c.on_ctx(f64::NAN, 1_150).is_empty());
    assert!(c.on_ctx(f64::INFINITY, 1_175).is_empty());
    // 7 bps down from 141.65, against the resting buy: the shield still trips.
    let (_, _, px, _, _) = modify(&c.on_ctx(141.545, 1_300));
    assert_eq!(px, d("141.62"));
    assert_eq!(c.snapshot().shield.stats.oracle_shifts, 1);
}

#[test]
fn local_refusals_back_off_without_doubting_the_order() {
    let mut c = chase("10");
    let (req, _, _, cloid) = place(&c.on_book(&default_book(), 1_000));
    c.on_exec_result(
        req,
        ExecResult::blocked("KERF rate guard: optional actions paused"),
        Timing::default(),
        1_010,
    );
    assert!(
        !c.claimed_cloids().contains(&cloid),
        "a refused order was never sent"
    );
    assert!(c.on_tick(1_100).is_empty(), "backing off");
    let (_, _, _, again) = place(&c.on_tick(3_000));
    assert_ne!(again, cloid);
}

#[test]
fn dust_below_minimum_finishes_the_task() {
    let mut c = chase("1");
    let cloid = started(&mut c);
    // 0.95 of 1 share fills: 0.05 share ~ $7 is left, below $10. Then the bid moves: the
    // remainder cannot be re-posted on its own, so it is pulled and the task finishes.
    c.on_fill(&fill(&c, 1, "141.64", "0.95", cloid), 1_500);
    let up = book(&[("141.65", "100")], &[("141.67", "50")]);
    let (cancel_req, _) = cancel(&c.on_book(&up, 2_000));
    c.on_exec_result(cancel_req, ExecResult::Canceled, Timing::default(), 2_010);
    c.on_tick(2_400);
    assert_eq!(c.outcome(), Some(ChaseOutcome::Done));
    let reason = c.snapshot().reason;
    assert!(
        reason.contains("0.05") && reason.contains("$10"),
        "{reason}"
    );
}

#[test]
fn long_chase_keeps_bookkeeping_bounded() {
    let mut c = chase("10");
    started(&mut c);
    let mut now = 2_000;
    for i in 0..3_000u64 {
        now += 1_000;
        let px = if i % 2 == 0 { "141.65" } else { "141.64" };
        let cmds = c.on_book(&book(&[(px, "100")], &[("141.67", "50")]), now);
        if let [ExecCmd::Modify { req_id, .. }] = cmds.as_slice() {
            c.on_exec_result(
                *req_id,
                ExecResult::Resting { oid: 10_000 + i },
                Timing::default(),
                now + 5,
            );
        }
    }
    assert!(c.stats.requotes > 2_500, "{}", c.stats.requotes);
    assert!(c.own_cloids.len() <= RECENT_CLOIDS && c.modified_cloids.len() <= RECENT_CLOIDS);
    // pruned at twice the bound: one pass per ~1,000 orders (pruning at exactly the bound
    // scanned the whole map on every re-quote)
    assert!(
        c.oid_to_cloid.len() <= 2 * RECENT_CLOIDS + 1,
        "{}",
        c.oid_to_cloid.len()
    );
    assert!(
        c.fills_by_cloid.len() <= 2 * RECENT_CLOIDS + 1,
        "{}",
        c.fills_by_cloid.len()
    );
}

/// An iceberg slice below the $10 minimum shows the smallest tradeable slice instead of ending
/// the whole task as "dust".
#[test]
fn small_iceberg_slice_is_raised_to_minimum() {
    let mut c = chase("1"); // ~ $141
    c.cfg.slice_sz = Some(d("0.05")); // ~ $7: the exchange would refuse it
    let (req, px, sz, cloid) = place(&c.on_book(&default_book(), 1_000));
    assert_eq!(px, d("141.64"));
    assert_eq!(sz, d("0.071"), "0.070 would be $9.91");
    assert!(!c.is_terminal(), "the task keeps working");
    resting(&mut c, req, 501, 1_010);
    // The slice fills; the next one is the same smallest tradeable size, not a "dust" ending.
    let (_, _, sz, _) = place(&c.on_fill(&fill(&c, 1, "141.64", "0.071", cloid), 1_500));
    assert_eq!(sz, d("0.071"));
    assert!(!c.is_terminal());
}

/// One tick better than the best price right at a power of ten, in both directions: the finer
/// grid below it is used on the way down ($9.999 / $10.000, $99.999 / $100.00, $999.99 /
/// $1000.0). Every quote must be a valid exchange price.
#[test]
fn power_of_ten_quotes_stay_on_grid() {
    let quote = |szd: u32, is_buy: bool, bids: &[(&str, &str)], asks: &[(&str, &str)]| -> Decimal {
        let mut cfg = ChaseConfig::new("xyz:NVDA", is_buy, d("5"));
        cfg.offset_ticks = -1; // improve the best price by one tick
        let mut c = MakerChase::new(
            9,
            cfg,
            MarketSpec {
                sz_decimals: szd,
                ..spec()
            },
            0,
        );
        let (_, px, _, _) = place(&c.on_book(&book(bids, asks), 1_000));
        assert!(
            px::is_valid_px(px, szd),
            "{px} is not a valid price (szd {szd})"
        );
        px
    };
    // (szDecimals, bid below the power of ten, the power of ten, buy quote, sell quote, a far ask, a far bid)
    for (szd, below, power, buy, sell, ask_far, bid_far) in [
        (3, "9.999", "10.000", "10", "9.999", "10.05", "9.950"),
        (2, "9.9999", "10.000", "10", "9.9999", "10.05", "9.9500"),
        (2, "99.999", "100.00", "100", "99.999", "100.50", "99.500"),
        (1, "999.99", "1000.0", "1000", "999.99", "1005.0", "995.00"),
    ] {
        // Buy: best bid right below the power of ten -> one tick up is the power of ten itself.
        assert_eq!(
            quote(szd, true, &[(below, "10")], &[(ask_far, "10")]),
            d(buy),
            "buy at {below} (szd {szd})"
        );
        // Sell: best ask at the power of ten -> one tick down, on the finer grid below it.
        assert_eq!(
            quote(szd, false, &[(bid_far, "10")], &[(power, "10")]),
            d(sell),
            "sell at {power} (szd {szd})"
        );
    }
}

/// Runs a stealth iceberg to completion, filling each slice in full; returns the slice sizes and
/// the pause before each slice after the first.
fn run_stealth_iceberg(total: &str, slice: &str, seed: u64) -> (Vec<Decimal>, Vec<u64>) {
    let mut cfg = ChaseConfig::new("xyz:NVDA", true, d(total));
    cfg.slice_sz = Some(d(slice));
    cfg.stealth = true;
    cfg.seed = seed;
    let mut c = MakerChase::new(7, cfg, spec(), 0);
    assert!(c.snapshot().stealth);
    let mut now = 1_000;
    let (mut req, _, mut sz, mut cloid) = place(&c.on_book(&default_book(), now));
    let (mut sizes, mut pauses) = (vec![sz], Vec::new());
    for tid in 1..10_000u64 {
        assert!(resting(&mut c, req, 500 + tid, now + 10).is_empty());
        now += 1_000;
        let after = c.on_fill(&fill(&c, tid, "141.64", &sz.to_string(), cloid), now);
        assert!(
            after.is_empty(),
            "the next slice is never shown at once in stealth mode: {after:?}"
        );
        if c.is_terminal() {
            break;
        }
        let mut waited = 0;
        let next = loop {
            waited += 10;
            let cmds = c.on_tick(now + waited);
            if !cmds.is_empty() {
                break cmds;
            }
            assert!(waited <= 1_000, "the next slice never came");
        };
        pauses.push(waited);
        (req, _, sz, cloid) = place(&next);
        now += waited;
        sizes.push(sz);
    }
    assert_eq!(c.snapshot().outcome, Some(ChaseOutcome::Done));
    (sizes, pauses)
}

#[test]
fn stealth_varies_slice_size_and_pause() {
    // 200 shares (~$28k) in slices of 10 (~$1.4k).
    let (sizes, pauses) = run_stealth_iceberg("200", "10", 42);
    assert_eq!(
        sizes.iter().copied().sum::<Decimal>(),
        d("200"),
        "the total is exact"
    );
    let (body, last) = sizes.split_at(sizes.len() - 1);
    for sz in body {
        assert!(
            *sz >= d("8.5") && *sz <= d("11.5"),
            "slice {sz} outside 10 +- 15%"
        );
        assert_eq!(
            sz.scale().min(3),
            sz.scale(),
            "{sz} is on the 0.001 lot grid"
        );
    }
    assert!(
        last[0] * d("141.64") >= d("10"),
        "the last slice is still worth $10"
    );
    let distinct: std::collections::BTreeSet<Decimal> = body.iter().copied().collect();
    assert!(
        distinct.len() >= body.len() / 2,
        "no fixed pattern: {sizes:?}"
    );
    // Ticks every 10 ms: the measured pause is the random one rounded up to the tick.
    for pause in &pauses {
        assert!(
            (100..=410).contains(pause),
            "pause {pause} ms outside 100-400 ms"
        );
    }
    assert!(
        pauses.iter().any(|p| *p < 250) && pauses.iter().any(|p| *p > 250),
        "pauses vary: {pauses:?}"
    );
    // A seed replays exactly; another seed gives another sequence.
    assert_eq!(run_stealth_iceberg("200", "10", 42).0, sizes);
    assert_ne!(run_stealth_iceberg("200", "10", 43).0, sizes);
}

#[test]
fn stealth_never_shows_a_slice_below_ten_dollars() {
    // Slices of 0.08 (~$11.3): -15% would be ~$9.6 - lifted to the smallest tradeable size.
    let (sizes, _) = run_stealth_iceberg("1.2", "0.08", 7);
    assert_eq!(sizes.iter().copied().sum::<Decimal>(), d("1.2"));
    for sz in &sizes {
        assert!(
            *sz * d("141.64") >= d("10"),
            "slice {sz} is below the $10 minimum"
        );
    }
}

/// A live chase (`await_order_final`) with oid 501 resting for 10; returns it and its cloid.
fn live_chase(mode: RepriceMode) -> (MakerChase, Cloid) {
    let mut c = chase("10");
    c.cfg.reprice_mode = mode;
    c.cfg.await_order_final = true;
    let cloid = started(&mut c);
    (c, cloid)
}

/// After a confirmed cancel nothing is posted until the canceled order's final status has
/// arrived and the fills it reports are in, then exactly what is left. A fixed 250 ms pause can
/// be outrun by a fill in transit, and the re-post would over-fill the task.
#[test]
fn confirmed_cancel_waits_for_final_status() {
    let (mut c, cloid) = live_chase(RepriceMode::CancelReplace);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _) = cancel(&c.on_book(&up, 2_000));
    assert!(c
        .on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_020)
        .is_empty());
    assert!(
        c.on_tick(2_400).is_empty(),
        "no final status yet: nothing is posted after 250 ms"
    );
    // The order had filled 4 before the cancel; its final status says so...
    assert!(
        c.on_order_final(&cloid, d("4"), 2_500).is_empty(),
        "...and the chase waits for those 4"
    );
    assert!(c.on_tick(3_000).is_empty());
    assert_eq!(c.snapshot().phase, "settling");
    // ...which arrive 1.2 s after the cancel: only now is the rest posted, sized on them.
    let (_, px, sz, _) = place(&c.on_fill(&fill(&c, 1, "141.64", "4", cloid), 3_200));
    assert_eq!((px, sz), (d("141.65"), d("6")));
}

/// Fills a final status reports count once: after `FINAL_FILLS_WAIT_MS` even if they never
/// arrive, and not again when they do arrive later.
#[test]
fn final_status_fills_count_once() {
    let (mut c, cloid) = live_chase(RepriceMode::CancelReplace);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _) = cancel(&c.on_book(&up, 2_000));
    c.on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_020);
    c.on_order_final(&cloid, d("4"), 2_050);
    let (t, cmds) = next_command(&mut c, 2_100, 20_000);
    assert!(t >= 7_050, "the reported fills were awaited for 5 s ({t})");
    let (req, _, sz, _) = place(&cmds);
    assert_eq!(sz, d("6"), "sized on the 4 the exchange reported");
    assert!(resting(&mut c, req, 502, t + 10).is_empty());
    // The late fill arrives after all: counted once, nothing is resized.
    assert!(c
        .on_fill(&fill(&c, 1, "141.64", "4", cloid), t + 100)
        .is_empty());
    let snap = c.snapshot();
    assert_eq!(
        (snap.filled_sz.as_str(), snap.resting_sz.as_deref()),
        ("4", Some("6"))
    );
}

/// Without a final status (a stalled order stream) the wait is bounded: after 2 s the chase goes
/// on with the fills it has seen.
#[test]
fn wait_for_missing_final_status_is_bounded() {
    let (mut c, _) = live_chase(RepriceMode::CancelReplace);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _) = cancel(&c.on_book(&up, 2_000));
    c.on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_020);
    let (t, cmds) = next_command(&mut c, 2_050, 10_000);
    assert!(t >= 4_020, "{t}");
    let (_, _, sz, _) = place(&cmds);
    assert_eq!(sz, d("10"));
}

/// The final status of the order the chase believes is resting (the exchange canceled it itself,
/// say for margin, after 3 filled) is noticed at once: the chase waits for the 3, then posts 7.
#[test]
fn exchange_ended_order_is_noticed() {
    let (mut c, cloid) = live_chase(RepriceMode::Modify);
    assert!(c.on_order_final(&cloid, d("3"), 2_000).is_empty());
    assert_eq!(c.snapshot().phase, "settling");
    assert!(c
        .snapshot()
        .events
        .iter()
        .any(|e| e.text.contains("exchange ended the order (3 filled)")));
    assert!(c.on_tick(2_500).is_empty());
    let (_, px, sz, _) = place(&c.on_fill(&fill(&c, 1, "141.64", "3", cloid), 2_600));
    assert_eq!((px, sz), (d("141.64"), d("7")));
}

/// A user cancel finishes once the final status and its fills are in, so the filled size it
/// reports is complete.
#[test]
fn user_cancel_waits_for_final_status_and_fills() {
    let (mut c, cloid) = live_chase(RepriceMode::Modify);
    let (req, _) = cancel(&c.cancel(2_000));
    c.on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_010);
    assert!(c.on_tick(2_500).is_empty());
    assert!(!c.is_terminal(), "waiting for the final status");
    c.on_order_final(&cloid, d("2"), 2_600);
    assert!(!c.is_terminal(), "and for the 2 it reports");
    assert!(
        !c.snapshot()
            .events
            .iter()
            .any(|e| e.text.contains("exchange ended")),
        "our own cancel, not the exchange's"
    );
    c.on_fill(&fill(&c, 1, "141.64", "2", cloid), 2_700);
    assert_eq!(c.outcome(), Some(ChaseOutcome::Canceled));
    assert_eq!(c.snapshot().filled_sz, "2");
}

/// The `batchModify` race: the old order filled 4 between the decision and the exchange applying
/// the re-price, so the replacement rests for the size decided before (10 where 6 are left). The
/// old order's final status reveals it before its fills arrive. The replacement rests at the
/// touch, where it may be filling too: it is canceled, not shrunk by a second `batchModify` with
/// the same race, and the rest goes up once both orders have reported.
#[test]
fn final_status_cancels_oversized_replacement() {
    let (mut c, cloid) = live_chase(RepriceMode::Modify);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _, _, sz, replacement) = modify(&c.on_book(&up, 2_000));
    assert_eq!(sz, d("10"));
    assert!(resting(&mut c, req, 502, 2_010).is_empty());
    let (req, oid) = cancel(&c.on_order_final(&cloid, d("4"), 2_050));
    assert_eq!(oid, 502);
    assert!(c
        .on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_100)
        .is_empty());
    let (_, px, sz, _) = place(&c.on_order_final(&replacement, d("0"), 2_150));
    assert_eq!(
        (px, sz),
        (d("141.65"), d("6")),
        "sized on the 4 the old order's final status reported"
    );
}

/// Behind the touch the replacement cannot be filling: the final status that shows it too large
/// shrinks it with one `batchModify` (here together with the re-price the book asks for).
#[test]
fn final_status_shrinks_oversized_replacement() {
    let (mut c, cloid) = live_chase(RepriceMode::Modify);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _, _, _, _) = modify(&c.on_book(&up, 2_000));
    assert!(resting(&mut c, req, 502, 2_010).is_empty());
    // others now bid above it (the re-price is throttled)
    let higher = book(&[("141.67", "40")], &[("141.69", "50")]);
    assert!(c.on_book(&higher, 2_020).is_empty());
    let (_, oid, px, sz, _) = modify(&c.on_order_final(&cloid, d("4"), 2_050));
    assert_eq!(
        (oid, px, sz),
        (502, d("141.67"), d("6")),
        "resized on the old order's final status"
    );
}

/// An order alone in front of the book can fill at any moment, also while a `batchModify` is on
/// its way, and the replacement would not count that fill. So live, the re-price of an order at
/// the touch is a cancel + replace, even when it moves forward.
#[test]
fn order_at_the_touch_reprices_with_cancel_replace() {
    let mut c = chase("10");
    c.cfg.await_order_final = true;
    c.cfg.offset_ticks = -1;
    let (req, px, _, _) = place(&c.on_book(&default_book(), 1_000));
    assert_eq!(px, d("141.65"), "one tick in front of the best bid");
    assert!(resting(&mut c, req, 501, 1_010).is_empty());
    // others join it at 141.65 and the ask lifts: one tick in front is now 141.66
    let joined = book(&[("141.65", "60")], &[("141.68", "50")]);
    let (_, oid) = cancel(&c.on_book(&joined, 2_000));
    assert_eq!(oid, 501);
    assert_eq!(c.snapshot().stats.cancel_reprices, 1);
    assert!(c
        .snapshot()
        .events
        .iter()
        .any(|e| e.text.contains("at the touch")));
}

/// A re-price to a more passive price follows a book that moved toward the order: a fill can land
/// while a `batchModify` is on its way. Live it is a cancel + replace, and the rest is sized on
/// what the old order really filled (here 4, during the cancel's flight).
#[test]
fn reprice_toward_the_order_goes_cancel_replace() {
    let mut c = chase("10");
    c.cfg.await_order_final = true;
    c.cfg.offset_ticks = 2;
    let (req, px, _, cloid) = place(&c.on_book(&default_book(), 1_000));
    assert_eq!(px, d("141.62"));
    assert!(resting(&mut c, req, 501, 1_010).is_empty());
    // the best bid drops a tick toward the order, still above it
    let lower = book(&[("141.63", "100")], &[("141.65", "50")]);
    let (req, oid) = cancel(&c.on_book(&lower, 2_000));
    assert_eq!(oid, 501);
    assert!(c
        .snapshot()
        .events
        .iter()
        .any(|e| e.text.contains("moved toward the order")));
    assert!(c
        .on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_050)
        .is_empty());
    assert!(c.on_order_final(&cloid, d("4"), 2_100).is_empty());
    let (_, px, sz, _) = place(&c.on_fill(&fill(&c, 1, "141.62", "4", cloid), 2_200));
    assert_eq!((px, sz), (d("141.61"), d("6")));
}

/// Chasing a market that moves away keeps `batchModify`: the order is behind the touch and
/// cannot fill before the exchange moves it.
#[test]
fn chasing_reprice_behind_the_touch_keeps_batch_modify() {
    let (mut c, _) = live_chase(RepriceMode::Modify);
    let up = book(&[("141.66", "40")], &[("141.68", "50")]);
    let (_, oid, px, sz, _) = modify(&c.on_book(&up, 2_000));
    assert_eq!((oid, px, sz), (501, d("141.66"), d("10")));
    assert_eq!(c.snapshot().stats.cancel_reprices, 0);
}

/// An iceberg slice with room behind it keeps `batchModify` even at the touch: a full fill of the
/// old slice in flight could not over-fill the task.
#[test]
fn iceberg_slice_with_room_keeps_modify() {
    let mut c = chase("10");
    c.cfg.await_order_final = true;
    c.cfg.slice_sz = Some(d("2"));
    let (req, _, sz, _) = place(&c.on_book(&default_book(), 1_000));
    assert_eq!(sz, d("2"));
    assert!(resting(&mut c, req, 501, 1_010).is_empty());
    let lower = book(&[("141.63", "100")], &[("141.65", "50")]);
    let (_, _, px, sz, _) = modify(&c.on_book(&lower, 2_000));
    assert_eq!((px, sz), (d("141.63"), d("2")));
}

/// Live, what the order a `batchModify` replaced filled before the exchange applied it is known
/// only from its final status. A second `batchModify` before that would stack a second unknown on
/// the first: the re-price waits for the final status, then goes out sized on it.
#[test]
fn second_modify_waits_for_replaced_order() {
    let (mut c, cloid) = live_chase(RepriceMode::Modify);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _, _, _, _) = modify(&c.on_book(&up, 2_000));
    assert!(resting(&mut c, req, 502, 2_010).is_empty());
    let higher = book(&[("141.67", "40")], &[("141.69", "50")]);
    assert!(
        c.on_book(&higher, 2_300).is_empty(),
        "the replaced order has not reported"
    );
    assert!(c.on_tick(2_400).is_empty());
    let (_, oid, px, sz, _) = modify(&c.on_order_final(&cloid, d("0"), 2_450));
    assert_eq!((oid, px, sz), (502, d("141.67"), d("10")));
}

/// The wait for a replaced order's final status is bounded: without one in 2 s the re-price goes
/// as cancel + replace.
#[test]
fn wait_for_replaced_order_is_bounded() {
    let (mut c, _) = live_chase(RepriceMode::Modify);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _, _, _, _) = modify(&c.on_book(&up, 2_000));
    assert!(resting(&mut c, req, 502, 2_010).is_empty());
    let higher = book(&[("141.67", "40")], &[("141.69", "50")]);
    assert!(c.on_book(&higher, 2_300).is_empty());
    let (t, cmds) = next_command(&mut c, 2_350, 6_000);
    assert!(t >= 4_010, "{t}");
    let (_, oid) = cancel(&cmds);
    assert_eq!(oid, 502);
    assert_eq!(c.snapshot().stats.cancel_reprices, 1);
}

/// An order that goes away right after a `batchModify` (here pulled by a pause) is re-posted
/// only once the order the re-price replaced has reported too: its 4 fills count.
#[test]
fn repost_waits_for_replaced_order() {
    let (mut c, cloid) = live_chase(RepriceMode::Modify);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _, _, _, replacement) = modify(&c.on_book(&up, 2_000));
    assert!(resting(&mut c, req, 502, 2_010).is_empty());
    let (req, _) = cancel(&c.set_paused(true, 2_100));
    assert!(c
        .on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_150)
        .is_empty());
    assert!(c.on_order_final(&replacement, d("0"), 2_200).is_empty());
    assert!(
        c.set_paused(false, 2_250).is_empty(),
        "the replaced order has not reported"
    );
    assert!(
        c.on_order_final(&cloid, d("4"), 2_300).is_empty(),
        "its 4 are on the way"
    );
    let (_, _, sz, _) = place(&c.on_fill(&fill(&c, 1, "141.64", "4", cloid), 2_400));
    assert_eq!(sz, d("6"));
}

/// An order found larger than what is left is canceled at once, even while a refused re-price
/// backs off: waiting out the back-off would leave the excess on the book.
#[test]
fn oversized_order_is_canceled_during_a_back_off() {
    let mut c = chase("10");
    let cloid = started(&mut c);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _, _, _, _) = modify(&c.on_book(&up, 2_000));
    assert!(resting(&mut c, req, 502, 2_010).is_empty());
    let higher = book(&[("141.67", "40")], &[("141.69", "50")]);
    let (req, _, _, _, _) = modify(&c.on_book(&higher, 2_300));
    let limited = ExecResult::Rejected {
        kind: RejectKind::RateLimited,
        message: "HTTP 429: rate limited".into(),
    };
    assert!(c
        .on_exec_result(req, limited, Timing::default(), 2_350)
        .is_empty());
    // a late fill of the first order shows the replacement too large
    let (_, oid) = cancel(&c.on_fill(&fill(&c, 1, "141.64", "4", cloid), 2_400));
    assert_eq!(oid, 502);
}

/// Without final statuses (no `await_order_final`) a cancel keeps the short fixed pause.
#[test]
fn without_final_statuses_cancel_pauses_briefly() {
    let mut c = chase("10");
    c.cfg.reprice_mode = RepriceMode::CancelReplace;
    started(&mut c);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _) = cancel(&c.on_book(&up, 2_000));
    c.on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_020);
    let (t, cmds) = next_command(&mut c, 2_050, 5_000);
    assert!((2_270..=2_300).contains(&t), "{t}");
    place(&cmds);
}

/// A public trade print of xyz:NVDA at `px` (trade id `tid`, exchange time `time`).
fn trade(px: &str, tid: u64, time: u64) -> Trade {
    Trade {
        coin: "xyz:NVDA".into(),
        side: "A".into(),
        px: d(px),
        sz: d("1"),
        time,
        tid,
        users: None,
    }
}

/// A trade at the resting order's price that none of its fills explains may be a fill of it
/// still in transit: the re-price goes as cancel + replace (sized exactly once the final status
/// and its fills are in) instead of a `batchModify` sized on the fills seen so far.
#[test]
fn unexplained_print_at_price_uses_cancel_replace() {
    let (mut c, cloid) = live_chase(RepriceMode::Modify);
    c.on_trade(&trade("141.64", 9, 1_500), 1_520);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, oid) = cancel(&c.on_book(&up, 2_000));
    assert_eq!(oid, 501);
    assert_eq!(c.snapshot().stats.cancel_reprices, 1);
    assert!(c
        .snapshot()
        .events
        .iter()
        .any(|e| e.text.contains("may have filled it")));
    // It was a fill of 4 (trade 9): the cancel, the final status and that fill size the rest.
    assert!(c
        .on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_020)
        .is_empty());
    assert!(c.on_order_final(&cloid, d("4"), 2_050).is_empty());
    let (_, px, sz, _) = place(&c.on_fill(
        &Fill {
            time_ms: 1_500,
            ..fill(&c, 9, "141.64", "4", cloid)
        },
        2_100,
    ));
    assert_eq!((px, sz), (d("141.65"), d("6")));
}

/// A trade below a resting bid went through its price: the same.
#[test]
fn trade_through_price_uses_cancel_replace() {
    let (mut c, _) = live_chase(RepriceMode::Modify);
    c.on_trade(&trade("141.62", 9, 1_500), 1_500);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    cancel(&c.on_book(&up, 2_000));
    assert_eq!(c.snapshot().stats.cancel_reprices, 1);
}

/// Trades the chase can explain keep `batchModify`: the print of a fill it has (same trade id), a
/// trade older than its latest fill, a trade above its bid, and one from before the order was
/// sent.
#[test]
fn trades_the_chase_can_explain_keep_batch_modify() {
    let mut c = chase("10");
    c.cfg.await_order_final = true;
    c.on_trade(&trade("141.64", 1, 900), 900);
    let cloid = started(&mut c);
    assert!(c
        .on_fill(
            &Fill {
                time_ms: 1_400,
                ..fill(&c, 5, "141.64", "4", cloid)
            },
            1_450
        )
        .is_empty());
    c.on_trade(&trade("141.64", 5, 1_400), 1_500);
    c.on_trade(&trade("141.64", 4, 1_300), 1_510);
    c.on_trade(&trade("141.65", 6, 1_600), 1_600);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (_, oid, px, sz, _) = modify(&c.on_book(&up, 2_000));
    assert_eq!((oid, px, sz), (501, d("141.65"), d("6")));
    assert_eq!(c.snapshot().stats.cancel_reprices, 0);
}

/// Without final statuses (no `await_order_final`) trade prints change nothing.
#[test]
fn without_final_statuses_trade_prints_change_nothing() {
    let mut c = chase("10");
    started(&mut c);
    c.on_trade(&trade("141.62", 9, 1_500), 1_500);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    modify(&c.on_book(&up, 2_000));
    assert_eq!(c.snapshot().stats.cancel_reprices, 0);
}

/// Paper as the desk now runs it: final statuses awaited (its exchange reports them), each fill
/// delivered as the paper exchange makes it, before the answer to the cancel, and the final
/// status right after that answer. The rest goes up on the final status, sized on every fill,
/// with no fixed pause.
#[test]
fn paper_reposts_on_final_status() {
    let (mut c, cloid) = live_chase(RepriceMode::CancelReplace);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _) = cancel(&c.on_book(&up, 2_000));
    assert!(c
        .on_fill(&fill(&c, 1, "141.64", "3", cloid), 2_000)
        .is_empty());
    assert!(
        c.on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_001)
            .is_empty(),
        "waits for the final status"
    );
    let (_, px, sz, _) = place(&c.on_order_final(&cloid, d("3"), 2_001));
    assert_eq!((px, sz), (d("141.65"), d("7")));
}

/// Ticks every 50 ms from `from` to `to`, as the host does; nothing may be sent meanwhile.
fn quiet_ticks(c: &mut MakerChase, from: u64, to: u64) {
    for t in (from..=to).step_by(50) {
        let cmds = c.on_tick(t);
        assert!(cmds.is_empty(), "sent at {t}: {cmds:?}");
    }
}

/// A Strict Zero-Overfill chase resting 10 (or one `slice`) at the best bid, oid 501.
fn strict_chase(total: &str, slice: Option<&str>) -> (MakerChase, Cloid) {
    let mut cfg = ChaseConfig::new("xyz:NVDA", true, d(total));
    cfg.zero_overfill = true;
    cfg.slice_sz = slice.map(d);
    let mut c = MakerChase::new(7, cfg, spec(), 0);
    let cloid = started(&mut c);
    (c, cloid)
}

/// Strict mode decides on final statuses, so it turns waiting for them on, and keeps it on.
#[test]
fn strict_mode_turns_await_order_final_on() {
    let (mut c, _) = strict_chase("10", None);
    assert!(c.config().await_order_final);
    c.set_await_order_final(false);
    assert!(c.config().await_order_final);
    assert!(c.snapshot().zero_overfill);
}

/// Chasing a market that moves away is the one re-price the fast mode still sends as a
/// `batchModify` (behind the touch). In strict mode it is a cancel, and the rest goes up sized on
/// what the old order's final status reports.
#[test]
fn strict_mode_cancels_where_fast_modifies() {
    let up = book(&[("141.66", "40")], &[("141.68", "50")]);
    let (mut fast, _) = live_chase(RepriceMode::Modify);
    modify(&fast.on_book(&up, 2_000));

    let (mut c, cloid) = strict_chase("10", None);
    let (req, oid) = cancel(&c.on_book(&up, 2_000));
    assert_eq!(oid, 501);
    let snap = c.snapshot();
    assert_eq!(snap.stats.cancel_reprices, 1);
    assert!(
        snap.events
            .iter()
            .any(|e| e.text.contains("Strict Zero-Overfill")),
        "{:?}",
        snap.events.first()
    );
    // the old order filled 4 while the cancel was on its way
    assert!(c
        .on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_020)
        .is_empty());
    assert!(c.on_order_final(&cloid, d("4"), 2_050).is_empty());
    let (_, px, sz, _) = place(&c.on_fill(&fill(&c, 1, "141.64", "4", cloid), 2_100));
    assert_eq!((px, sz), (d("141.66"), d("6")));
}

/// Whatever the book does, a strict chase never moves a whole-size order with `batchModify`: any
/// fill of it on its way could make the replacement over-fill. 400 random books, every command
/// answered, every canceled order's final status delivered.
#[test]
fn strict_mode_never_modifies_filling_order() {
    let (mut c, first) = strict_chase("10", None);
    let mut cloids: HashMap<u64, Cloid> = HashMap::from([(501, first)]);
    let (mut seed, mut next_oid, mut t) = (7u64, 502u64, 2_000u64);
    let mut queue: VecDeque<ExecCmd> = VecDeque::new();
    let mut cancels = 0;
    for _ in 0..400 {
        let bid = 141.60 + (splitmix64(&mut seed) % 9) as f64 * 0.01;
        let spread = 1 + splitmix64(&mut seed) % 3;
        let b = book(
            &[(&format!("{bid:.2}"), "40")],
            &[(&format!("{:.2}", bid + 0.01 * spread as f64), "50")],
        );
        queue.extend(c.on_book(&b, t));
        t += 100;
        queue.extend(c.on_tick(t));
        while let Some(cmd) = queue.pop_front() {
            t += 10;
            match cmd {
                ExecCmd::Place { req_id, cloid, .. } => {
                    cloids.insert(next_oid, cloid);
                    queue.extend(resting(&mut c, req_id, next_oid, t));
                    next_oid += 1;
                }
                ExecCmd::Cancel { req_id, oid, .. } => {
                    cancels += 1;
                    queue.extend(c.on_exec_result(
                        req_id,
                        ExecResult::Canceled,
                        Timing::default(),
                        t,
                    ));
                    queue.extend(c.on_order_final(&cloids[&oid], Decimal::ZERO, t + 5));
                }
                other => panic!("strict mode sent {other:?}"),
            }
        }
        t += 400;
    }
    assert!(cancels > 50, "the books moved the order: {cancels} cancels");
    assert_eq!(c.snapshot().stats.requotes, 0);
}

/// The one `batchModify` strict mode keeps: an iceberg slice with room behind it, where full fills
/// of the old slice could not over-fill. Without that room it cancels.
#[test]
fn strict_mode_modifies_only_when_safe() {
    let lower = book(&[("141.63", "100")], &[("141.65", "50")]);
    let (mut c, _) = strict_chase("10", Some("2"));
    let (_, _, px, sz, _) = modify(&c.on_book(&lower, 2_000));
    assert_eq!((px, sz), (d("141.63"), d("2")));
    // 2 shown of 3.5: a full fill of the old slice plus the new one would be 4
    let (mut c, _) = strict_chase("3.5", Some("2"));
    let (_, oid) = cancel(&c.on_book(&lower, 2_000));
    assert_eq!(oid, 501);
}

/// Without a final status in 2 s the fast mode posts on the fills it has seen; a fill on its way
/// would then over-fill. Strict mode keeps the canceled order's unfilled size counted as filled:
/// nothing goes up until the final status says what it filled.
#[test]
fn strict_mode_holds_on_late_final() {
    let up = book(&[("141.66", "40")], &[("141.68", "50")]);
    let (mut c, cloid) = strict_chase("10", None);
    let (req, _) = cancel(&c.on_book(&up, 2_000));
    assert!(c
        .on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_020)
        .is_empty());
    quiet_ticks(&mut c, 2_050, 10_950);
    let snap = c.snapshot();
    assert_eq!(snap.phase, "settling");
    assert!(
        snap.events
            .iter()
            .any(|e| e.text.contains("stays counted as filled until it reports")),
        "{:?}",
        snap.events.first()
    );
    assert_eq!(
        c.committed_sz(),
        Some(d("10")),
        "its 10 may still have filled"
    );
    // the final status: 4 filled (fills still on their way); 6 go up at once
    let (_, px, sz, _) = place(&c.on_order_final(&cloid, d("4"), 11_000));
    assert_eq!((px, sz), (d("141.66"), d("6")));
}

/// The held-back order's fills cover it: nothing is left to post, the task is done.
#[test]
fn strict_mode_hold_ends_when_covered() {
    let up = book(&[("141.66", "40")], &[("141.68", "50")]);
    let (mut c, cloid) = strict_chase("10", None);
    let (req, _) = cancel(&c.on_book(&up, 2_000));
    c.on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_020);
    quiet_ticks(&mut c, 2_050, 4_100);
    assert!(c
        .snapshot()
        .events
        .iter()
        .any(|e| e.text.contains("stays counted as filled")));
    assert!(c
        .on_fill(&fill(&c, 1, "141.64", "10", cloid), 4_500)
        .is_empty());
    assert_eq!(c.outcome(), Some(ChaseOutcome::Done));
}

/// No final status at all: after `STRICT_HOLD_MS` of unpaused time the chase goes on with the fills
/// it has seen. A pause (the stale-data guard waiting out the stream) does not count.
#[test]
fn strict_mode_hold_counts_unpaused_time_only() {
    let up = book(&[("141.66", "40")], &[("141.68", "50")]);
    let (mut c, _) = strict_chase("10", None);
    let (req, _) = cancel(&c.on_book(&up, 2_000));
    c.on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_020);
    quiet_ticks(&mut c, 2_050, 4_100);
    assert!(
        c.snapshot()
            .events
            .iter()
            .any(|e| e.text.contains("stays counted as filled")),
        "held from 4,050"
    );
    assert!(c.set_paused(true, 4_150).is_empty());
    quiet_ticks(&mut c, 4_200, 24_500);
    assert!(c.set_paused(false, 24_550).is_empty());
    let (t, cmds) = next_command(&mut c, 24_600, 60_000);
    // 100 ms of the hold went before the pause: the 20 s pause did not run it down
    assert!(
        (24_550 + STRICT_HOLD_MS - 200..=24_550 + STRICT_HOLD_MS).contains(&t),
        "{t}"
    );
    let (_, _, sz, _) = place(&cmds);
    assert_eq!(sz, d("10"));
    assert!(c.snapshot().events.iter().any(|e| e
        .text
        .contains("going on with the fills seen (Strict Zero-Overfill)")));
}

/// A user cancel does not wait for a held-back order: nothing rests, the task ends.
#[test]
fn strict_mode_user_cancel_skips_hold() {
    let up = book(&[("141.66", "40")], &[("141.68", "50")]);
    let (mut c, cloid) = strict_chase("10", None);
    let (req, _) = cancel(&c.on_book(&up, 2_000));
    c.on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_020);
    quiet_ticks(&mut c, 2_050, 4_100);
    assert_eq!(c.snapshot().phase, "settling");
    assert!(c.cancel(4_150).is_empty());
    assert_eq!(c.outcome(), Some(ChaseOutcome::Canceled));
    assert!(c.on_order_final(&cloid, d("3"), 4_300).is_empty());
}

/// An order whose placement was never confirmed and is not on the book either may have filled in
/// full with its fills on their way. In both modes its size is not posted again until the exchange says what the
/// order did, however long that takes (the fast mode posted again after 2 s, and could buy twice).
#[test]
fn an_order_whose_answer_was_lost_waits_for_the_exchanges_word() {
    for (strict, word) in [(false, "0"), (false, "10"), (false, "4"), (true, "0")] {
        let mut cfg = ChaseConfig::new("xyz:NVDA", true, d("10"));
        cfg.zero_overfill = strict;
        cfg.await_order_final = true;
        let mut c = MakerChase::new(7, cfg, spec(), 0);
        let (req, _, _, cloid) = place(&c.on_book(&default_book(), 1_000));
        assert!(c
            .on_exec_result(
                req,
                ExecResult::transport("timeout"),
                Timing::default(),
                1_010
            )
            .is_empty());
        let (t, cmds) = next_command(&mut c, 1_050, 5_000);
        let [ExecCmd::CancelByCloid {
            req_id,
            cloid: target,
            ..
        }] = cmds.as_slice()
        else {
            panic!("{cmds:?}")
        };
        assert_eq!(*target, cloid);
        let missing = ExecResult::rejected("Order was never placed, already canceled, or filled.");
        assert!(c
            .on_exec_result(*req_id, missing, Timing::default(), t + 10)
            .is_empty());
        for now in (t + 50..90_000).step_by(50) {
            assert!(c.on_tick(now).is_empty(), "sent at {now} with no word");
        }
        assert_eq!(c.unknown_orders(), [cloid]);
        // it came to rest after the cancel: canceled by its client id again, and asked about again
        let again = c.on_order_open(&cloid, 90_000);
        let (req_id, target) = cancel_by_cloid(&again);
        assert_eq!(target, cloid);
        assert!(c
            .on_exec_result(req_id, ExecResult::Canceled, Timing::default(), 90_100)
            .is_empty());
        assert_eq!(c.unknown_orders(), [cloid]);
        // the word: what is left goes out once the fills it tells of are in (or 5 s later), and never what filled
        let mut out = c.on_order_final(&cloid, d(word), 90_200);
        assert!(c.unknown_orders().is_empty());
        for now in (90_250..97_000).step_by(50) {
            out.extend(c.on_tick(now));
        }
        if word == "10" {
            assert!(out.is_empty(), "{out:?}");
            assert_eq!(c.outcome(), Some(ChaseOutcome::Done));
        } else {
            assert_eq!(place(&out).2, d("10") - d(word));
        }
    }
}

/// The user cancels a task that waits for the word: it posts nothing more, so it ends without it. A router's venue
/// does wait: the router gives what is left to another venue.
#[test]
fn a_canceled_task_does_not_wait_for_the_word_and_a_routers_venue_does() {
    for standing in [false, true] {
        let mut cfg = ChaseConfig::new("xyz:NVDA", true, d("10"));
        cfg.await_order_final = true;
        cfg.standing = standing;
        let mut c = MakerChase::new(7, cfg, spec(), 0);
        let (req, _, _, cloid) = place(&c.on_book(&default_book(), 1_000));
        c.on_exec_result(
            req,
            ExecResult::transport("timeout"),
            Timing::default(),
            1_010,
        );
        let (t, cmds) = next_command(&mut c, 1_050, 5_000);
        let (req_id, _) = cancel_by_cloid(&cmds);
        let missing = ExecResult::rejected("Order was never placed, already canceled, or filled.");
        c.on_exec_result(req_id, missing, Timing::default(), t + 10);
        assert!(c.cancel(t + 20).is_empty());
        for now in (t + 50..t + 20_000).step_by(50) {
            assert!(c.on_tick(now).is_empty());
        }
        assert_eq!(c.is_terminal(), !standing);
        if standing {
            c.on_order_final(&cloid, Decimal::ZERO, t + 21_000);
            assert!(c.is_terminal(), "the word ends the wait");
        }
    }
}

/// The best bid we joined moves down and leaves our order alone on top. The cancel goes out, and
/// the snapshot the next price comes from still shows our canceled order: the new order must go
/// to the real best bid, not back next to our own old price.
#[test]
fn canceled_order_is_not_followed() {
    for mode in [RepriceMode::CancelReplace, RepriceMode::Modify] {
        let mut cfg = ChaseConfig::new("xyz:NVDA", true, d("1"));
        cfg.reprice_mode = mode;
        cfg.min_requote_ms = 0;
        cfg.shield.enabled = false;
        let mut c = MakerChase::new(7, cfg, spec(), 0);
        let cmds = c.on_book(&book(&[("141.65", "5")], &[("141.67", "5")]), 0);
        let (req, px, _, _) = place(&cmds);
        assert_eq!(px, d("141.65"));
        assert!(resting(&mut c, req, 1, 10).is_empty());
        // the others left 141.65: our order is alone there, the real best bid is 141.64
        let moved = book(&[("141.65", "1"), ("141.64", "24")], &[("141.67", "5")]);
        let cmds = c.on_book(&moved, 100);
        if mode == RepriceMode::Modify {
            let (req, _, px, _, _) = modify(&cmds);
            assert_eq!(px, d("141.64"));
            // re-priced, and no fresh book yet: it stays there
            let more =
                c.on_exec_result(req, ExecResult::Resting { oid: 2 }, Timing::default(), 110);
            assert!(more.is_empty(), "{more:?}");
            assert!(c.on_tick(200).is_empty() && c.on_tick(5_000).is_empty());
        } else {
            let (req, _) = cancel(&cmds);
            assert!(c
                .on_exec_result(req, ExecResult::Canceled, Timing::default(), 110)
                .is_empty());
            // after the settle pause, still on the same snapshot
            let cmds = c.on_tick(400);
            let (req, px, _, _) = place(&cmds);
            assert_eq!(px, d("141.64"), "not back to its own old price");
            assert!(resting(&mut c, req, 2, 410).is_empty());
            assert!(c.on_tick(5_000).is_empty());
        }
        assert_eq!(c.snapshot().resting_px.as_deref(), Some("141.64"));
    }
}

/// A chase that re-quotes without the anti-flicker pause (what a tick after it would send).
fn unthrottled(total: &str, shield: bool) -> MakerChase {
    let mut cfg = ChaseConfig::new("xyz:NVDA", true, d(total));
    cfg.min_requote_ms = 0;
    cfg.shield = ShieldConfig {
        enabled: shield,
        cooldown_ms: 1_000,
        verdict_after_ms: 3_000,
        ..ShieldConfig::default()
    };
    MakerChase::new(7, cfg, spec(), 0)
}

/// A re-quote is acknowledged while the stored book is still the one from before the order
/// existed: its level at our old price is smaller than the order, so nothing of ours is in it.
/// Nothing is taken out of that level, and no second re-quote a tick deeper follows.
#[test]
fn requote_ack_keeps_foreign_level() {
    let mut c = unthrottled("10", true);
    // 3 shares at the best bid, less than our 10: this snapshot cannot show our order
    let thin_top = book(
        &[("141.64", "3"), ("141.63", "200"), ("141.62", "200")],
        &[("141.66", "50"), ("141.67", "300")],
    );
    let (req, px, _, _) = place(&c.on_book(&thin_top, 1_000));
    assert_eq!(px, d("141.64"));
    assert!(resting(&mut c, req, 501, 1_010).is_empty());
    // the oracle drops before the next snapshot: the shield steps two ticks back
    assert!(c.on_ctx(141.65, 1_100).is_empty());
    let (req, _, px, _, _) = modify(&c.on_ctx(141.545, 1_300));
    assert_eq!(px, d("141.62"));
    let more = resting(&mut c, req, 502, 1_310);
    assert!(
        more.is_empty(),
        "a second re-quote, one tick deeper: {more:?}"
    );
    assert_eq!(c.resting().map(|(px, _)| px), Some(d("141.62")));
    assert_eq!(c.stats().requotes, 1);
}

/// The order left the top of the book to join the next level. A snapshot formed before the
/// exchange moved it arrives after the acknowledgement and still shows the order at its old
/// price. That is not somebody else's bid to join.
#[test]
fn late_snapshot_with_old_order_ignored() {
    let mut c = unthrottled("10", false);
    started(&mut c);
    // the others leave 141.64: we are alone there, the next level is 141.63
    let alone = book(
        &[("141.64", "10"), ("141.63", "200")],
        &[("141.66", "50"), ("141.67", "300")],
    );
    let (req, _, px, _, _) = modify(&c.on_book(&alone, 1_500));
    assert_eq!(px, d("141.63"));
    assert!(resting(&mut c, req, 502, 1_520).is_empty());
    // formed before the move: our 10 still at 141.64, and 141.63 without us
    let more = c.on_book(&alone, 1_560);
    assert!(
        more.is_empty(),
        "went back up to its own old order: {more:?}"
    );
    // the next one shows the order where it is
    let after = book(
        &[("141.63", "210"), ("141.62", "100")],
        &[("141.66", "50"), ("141.67", "300")],
    );
    assert!(c.on_book(&after, 1_800).is_empty());
    assert_eq!(c.stats().requotes, 1);
}

/// Right after such a move somebody else really bids at the old price, or above it: the order
/// follows on that very snapshot.
#[test]
fn real_bid_after_requote_is_followed() {
    for (bids, wanted) in [
        // 40 of somebody else's at the price we left
        ([("141.64", "40"), ("141.63", "210")], "141.64"),
        // a new best bid above it
        ([("141.65", "25"), ("141.63", "210")], "141.65"),
    ] {
        let mut c = unthrottled("10", false);
        started(&mut c);
        let alone = book(
            &[("141.64", "10"), ("141.63", "200")],
            &[("141.67", "50"), ("141.68", "300")],
        );
        let (req, _, px, _, _) = modify(&c.on_book(&alone, 1_500));
        assert_eq!(px, d("141.63"));
        assert!(resting(&mut c, req, 502, 1_520).is_empty());
        let (_, _, px, _, _) =
            modify(&c.on_book(&book(&bids, &[("141.67", "50"), ("141.68", "300")]), 1_560));
        assert_eq!(px, d(wanted));
    }
}

/// The shield is not held back by a move of our own order: an oracle shift right after the
/// acknowledgement, and a collapse of the depth two snapshots later, are answered at once.
#[test]
fn shield_retreats_at_once_after_a_requote() {
    let mut c = unthrottled("10", true);
    let deep = book(
        &[("141.64", "400"), ("141.63", "300"), ("141.62", "300")],
        &[("141.66", "200"), ("141.67", "300")],
    );
    let (req, _, _, _) = place(&c.on_book(&deep, 1_000));
    assert!(resting(&mut c, req, 501, 1_010).is_empty());
    assert!(c.on_ctx(141.65, 1_100).is_empty());
    let alone = book(
        &[("141.64", "10"), ("141.63", "300"), ("141.62", "300")],
        &[("141.66", "200"), ("141.67", "300")],
    );
    let (req, _, px, _, _) = modify(&c.on_book(&alone, 1_500));
    assert_eq!(px, d("141.63"));
    assert!(resting(&mut c, req, 502, 1_520).is_empty());
    // 6 bps against the buy, 20 ms after the acknowledgement
    let (req, _, px, _, _) = modify(&c.on_ctx(141.565, 1_540));
    assert_eq!(px, d("141.61"), "two ticks back from 141.63");
    assert!(resting(&mut c, req, 503, 1_550).is_empty());
    assert_eq!(c.snapshot().shield.stats.retreats, 1);

    // the same for the depth signal: a baseline snapshot after the move, then the collapse
    let mut c = unthrottled("10", true);
    let (req, _, _, _) = place(&c.on_book(&deep, 1_000));
    assert!(resting(&mut c, req, 501, 1_010).is_empty());
    let (req, _, _, _, _) = modify(&c.on_book(&alone, 1_500));
    assert!(resting(&mut c, req, 502, 1_520).is_empty());
    let settled = book(
        &[("141.63", "310"), ("141.62", "300"), ("141.61", "300")],
        &[("141.66", "200"), ("141.67", "300")],
    );
    assert!(c.on_book(&settled, 1_600).is_empty());
    let hit = book(
        &[("141.63", "12"), ("141.62", "5"), ("141.61", "5")],
        &[("141.66", "200"), ("141.67", "300")],
    );
    let (_, _, px, _, _) = modify(&c.on_book(&hit, 1_700));
    assert_eq!(px, d("141.61"));
    assert_eq!(c.snapshot().shield.stats.retreats, 1);
}

/// The machine sleeps two hours right after a cancel was confirmed, the canceled order's final
/// status still out. The jump does not end the wait for it: the first steps after waking post
/// nothing (a fill of the old order may be on its way), the wait runs on a second from there, and
/// the fill that arrives meanwhile is in the size of the re-post.
#[test]
fn long_sleep_keeps_fill_wait() {
    let (mut c, cloid) = live_chase(RepriceMode::CancelReplace);
    let up = book(&[("141.65", "40")], &[("141.67", "50")]);
    let (req, _) = cancel(&c.on_book(&up, 2_000));
    assert!(c
        .on_exec_result(req, ExecResult::Canceled, Timing::default(), 2_020)
        .is_empty());
    let woke = 2_020 + 7_200_000;
    assert!(
        c.on_tick(woke).is_empty(),
        "two hours on the clock are not two seconds of waiting"
    );
    assert!(c.on_tick(woke + 900).is_empty());
    assert!(
        c.on_fill(&fill(&c, 1, "141.64", "4", cloid), woke + 950)
            .is_empty(),
        "counted, the final status still out"
    );
    let (_, px, sz, _) = place(&c.on_tick(woke + 1_000));
    assert_eq!((px, sz), (d("141.65"), d("6")));
}

fn guarded(total: &str) -> MakerChase {
    let mut cfg = ChaseConfig::new("xyz:NVDA", true, d(total));
    cfg.shield.enabled = false;
    cfg.toxicity = ToxicityConfig {
        enabled: true,
        ..ToxicityConfig::default()
    };
    MakerChase::new(7, cfg, spec(), 0)
}

fn flow(vpin: f64, obi: f64, absorbing: Option<BookSide>, now: u64) -> FlowSignals {
    FlowSignals {
        obi: Some(obi),
        vpin: Some(vpin),
        absorbing,
        at_ms: now,
    }
}

/// Toxic flow against a resting buy: VPIN high with the asks outweighing the bids steps it back
/// a tick; very high takes it off the book and nothing is posted until the flow calms down and
/// the book levels out; then it goes back to the best bid.
#[test]
fn toxicity_guard_steps_back_then_pauses_then_returns() {
    let mut c = guarded("10");
    started(&mut c);
    // VPIN 0.7 and the book 0.5 against the buy: one tick back (a modify to 141.63)
    c.on_flow(&flow(0.7, -0.5, None, 1_100), 1_100);
    let (_, oid, px, _, _) = modify(&c.on_book(&default_book(), 1_100));
    assert_eq!((oid, px), (501, d("141.63")));
    assert_eq!(c.snapshot().toxicity.state, "retreat");
    assert_eq!(c.snapshot().phase, "requoting");
    // a benign reading changes nothing within the hold
    c.on_flow(&flow(0.2, 0.1, None, 1_200), 1_200);
    assert_eq!(c.snapshot().toxicity.state, "retreat");
    // VPIN 0.9 against: off the book
    let mut c = guarded("10");
    started(&mut c);
    c.on_flow(&flow(0.9, -0.6, None, 1_100), 1_100);
    let (req, oid) = cancel(&c.on_book(&default_book(), 1_100));
    assert_eq!(oid, 501);
    c.on_exec_result(req, ExecResult::Canceled, Timing::default(), 1_120);
    // while the flow stays one-sided and the book against, nothing is posted
    for t in (1_200..6_000).step_by(250) {
        c.on_flow(&flow(0.75, -0.4, None, t), t);
        assert!(c.on_book(&default_book(), t).is_empty(), "{t}");
        assert!(c.on_tick(t).is_empty(), "{t}");
    }
    assert_eq!(c.snapshot().phase, "retreat");
    assert_eq!(c.snapshot().toxicity.stats.pauses, 1);
    // the book levels out: past the hold the order goes back to the best bid
    c.on_flow(&flow(0.75, 0.0, None, 6_100), 6_100);
    let back = c.on_tick(6_000 + 1_500 + 300);
    let (_, px, sz, _) = place(&back);
    assert_eq!((px, sz), (d("141.64"), d("10")));
    assert_eq!(c.snapshot().toxicity.state, "none");
}

/// An absorption on the bid (sells absorbed there) ends a step back at once.
#[test]
fn absorption_on_the_own_side_brings_the_order_back() {
    let mut c = guarded("10");
    started(&mut c);
    c.on_flow(&flow(0.7, -0.5, None, 1_100), 1_100);
    let (req, _, px, _, _) = modify(&c.on_book(&default_book(), 1_100));
    assert_eq!(px, d("141.63"));
    resting(&mut c, req, 502, 1_120);
    // asks absorbing buys is no reason to come back; bids absorbing sells is
    c.on_flow(&flow(0.7, -0.5, Some(BookSide::Ask), 1_200), 1_200);
    assert_eq!(c.snapshot().toxicity.state, "retreat");
    c.on_flow(&flow(0.7, -0.5, Some(BookSide::Bid), 1_300), 1_300);
    assert_eq!(c.snapshot().toxicity.state, "none");
    assert_eq!(c.snapshot().toxicity.stats.absorption_returns, 1);
    let (_, oid, px, _, _) = modify(&c.on_book(&default_book(), 1_300));
    assert_eq!((oid, px), (502, d("141.64")));
}

/// Off (the default), or with the book on the order's side, the readings change nothing; a sell
/// reads the imbalance the other way round.
#[test]
fn toxicity_guard_reads_the_side_and_stays_off_by_default() {
    let mut c = chase("10");
    started(&mut c);
    c.on_flow(&flow(0.95, -0.9, None, 1_100), 1_100);
    assert!(c.on_book(&default_book(), 1_100).is_empty());
    assert_eq!(c.snapshot().toxicity.state, "none");
    assert!(!c.snapshot().toxicity.enabled);
    // a buy with the bids outweighing the asks: not against it
    let mut c = guarded("10");
    started(&mut c);
    c.on_flow(&flow(0.95, 0.9, None, 1_100), 1_100);
    assert!(c.on_book(&default_book(), 1_100).is_empty());
    // a sell with the bids outweighing the asks: against it, off the book
    let mut cfg = ChaseConfig::new("xyz:NVDA", false, d("10"));
    cfg.shield.enabled = false;
    cfg.toxicity.enabled = true;
    let mut s = MakerChase::new(8, cfg, spec(), 0);
    let (req, px, _, _) = place(&s.on_book(&default_book(), 1_000));
    assert_eq!(px, d("141.66"));
    resting(&mut s, req, 601, 1_010);
    s.on_flow(&flow(0.95, 0.9, None, 1_100), 1_100);
    let (_, oid) = cancel(&s.on_book(&default_book(), 1_100));
    assert_eq!(oid, 601);
    // no VPIN yet (too few buckets): no decision
    let mut c = guarded("10");
    started(&mut c);
    c.on_flow(
        &FlowSignals {
            obi: Some(-0.9),
            vpin: None,
            absorbing: None,
            at_ms: 1_100,
        },
        1_100,
    );
    assert!(c.on_book(&default_book(), 1_100).is_empty());
}

#[test]
fn toxicity_settings_out_of_range_are_refused() {
    let on = ToxicityConfig {
        enabled: true,
        ..ToxicityConfig::default()
    };
    assert!(on.clone().checked().is_ok());
    let bad = [
        ToxicityConfig {
            vpin_high: 0.0,
            ..on.clone()
        },
        ToxicityConfig {
            vpin_pause: 1.5,
            ..on.clone()
        },
        ToxicityConfig {
            vpin_pause: 0.5,
            ..on.clone()
        },
        ToxicityConfig {
            obi_against: f64::NAN,
            ..on.clone()
        },
        ToxicityConfig {
            vpin_release: 0.6,
            ..on.clone()
        },
        ToxicityConfig {
            retreat_ticks: 0,
            ..on.clone()
        },
        ToxicityConfig {
            retreat_ticks: 11,
            ..on.clone()
        },
        ToxicityConfig {
            hold_ms: 100,
            ..on.clone()
        },
        ToxicityConfig {
            hold_ms: 60_000,
            ..on.clone()
        },
    ];
    for config in bad {
        assert!(config.clone().checked().is_err(), "{config:?}");
    }
}

/// A storm of post-only rejects - the price runs away faster than the book reaches the desk, and
/// every fresh snapshot is stale again by the time the order lands. The first three rejects are
/// answered at once (a tick further back each time); from the fourth the next attempt waits, and
/// the wait doubles: 250 ms, 500 ms, 1 s, 2 s, 4 s, then 8 s for good. A fresh book alone does
/// not shorten it. Over a ten-second storm with a new book every 50 ms the chase sends a handful
/// of orders, never more than five rejects in any one second, where it used to send one per book.
#[test]
fn an_alo_reject_storm_backs_off_exponentially() {
    use crate::maker_chase::{ALO_BACKOFF_MAX_MS, MAX_ALO_REJECTS_PER_SEC};
    let mut c = chase("10");
    let rejected =
        ExecResult::rejected("Post only order would have immediately matched, bbo was 1@2.");
    let mut pending: Option<u64> = None;
    let mut reject_times: Vec<u64> = Vec::new();
    let take = |cmds: &[ExecCmd]| -> Option<u64> {
        cmds.iter().find_map(|cmd| match cmd {
            ExecCmd::Place { req_id, .. } => Some(*req_id),
            _ => None,
        })
    };
    let mut now = 1_000u64;
    let end = now + 10_000;
    while now < end {
        // a fresh book every 50 ms, a tick lower every time: the market is running
        let step = ((now - 1_000) / 50) as i64;
        let bid = d("141.64") - Decimal::new(step, 2);
        let book_now = book(
            &[(&bid.to_string(), "100")],
            &[(&(bid + d("0.02")).to_string(), "50")],
        );
        let mut cmds = c.on_book(&book_now, now);
        cmds.extend(c.on_tick(now));
        if pending.is_none() {
            pending = take(&cmds);
        }
        // the exchange answers 10 ms later: rejected, the price has moved on
        if let Some(req) = pending.take() {
            reject_times.push(now + 10);
            let cmds = c.on_exec_result(req, rejected.clone(), Timing::default(), now + 10);
            pending = take(&cmds);
        }
        now += 50;
    }
    let total = reject_times.len();
    assert!(
        (6..=12).contains(&total),
        "{total} rejects in a ten-second storm (one per book would be 200): {reject_times:?}"
    );
    assert_eq!(c.snapshot().stats.alo_rejects as usize, total);
    // never more than the ceiling within any one second
    for (i, start) in reject_times.iter().enumerate() {
        let within = reject_times[i..]
            .iter()
            .take_while(|t| **t < start + 1_000)
            .count();
        assert!(
            within <= MAX_ALO_REJECTS_PER_SEC,
            "{within} rejects within a second from {start}: {reject_times:?}"
        );
    }
    // the gaps grow: each wait at least as long as the one before, up to the cap
    let gaps: Vec<u64> = reject_times.windows(2).map(|w| w[1] - w[0]).collect();
    let late = &gaps[3..];
    assert!(
        late.windows(2).all(|w| w[1] + 60 >= w[0]),
        "the waits never shrink during the storm: {gaps:?}"
    );
    assert!(
        late.iter().all(|gap| *gap <= ALO_BACKOFF_MAX_MS + 100),
        "{gaps:?}"
    );
    assert!(*late.last().unwrap() >= 2_000, "{gaps:?}");
    assert!(!c.is_terminal(), "a storm does not end the task");

    // the storm ends: the next order rests, and the streak is forgotten
    let calm = book(&[("130.00", "100")], &[("130.02", "50")]);
    let mut placed = None;
    let mut at = end;
    while placed.is_none() && at < end + ALO_BACKOFF_MAX_MS + 1_000 {
        let mut cmds = c.on_book(&calm, at);
        cmds.extend(c.on_tick(at));
        placed = take(&cmds).or(pending.take());
        at += 50;
    }
    let req = placed.expect("the chase posts again after the back-off");
    resting(&mut c, req, 777, at);
    assert_eq!(c.snapshot().stats.placed, 1);
    // one more reject later is a first reject again: answered at once
    let lower = book(&[("129.90", "100")], &[("129.92", "50")]);
    let cmds = c.on_book(&lower, at + 5_000);
    assert!(
        !cmds.is_empty(),
        "the chase follows the market again: {cmds:?}"
    );
}

/// The price a person set is the limit from the first order on, whatever the book shows. With one
/// side of it empty there is no mid, and the chase limit is not known yet; the person's is.
#[test]
fn the_price_limit_holds_on_a_book_with_one_side() {
    for (is_buy, only, limit) in [(true, "141.66", "141.50"), (false, "141.64", "141.80")] {
        for take in [None, Some(0)] {
            let mut cfg = ChaseConfig::new("xyz:NVDA", is_buy, d("10"));
            cfg.price_limit = Some(d(limit));
            cfg.urgency.take_after_ms = take;
            let mut c = MakerChase::new(7, cfg, spec(), 0);
            let side: &[(&str, &str)] = &[(only, "50")];
            let one = if is_buy {
                book(&[], side)
            } else {
                book(side, &[])
            };
            // it still works, resting at the limit
            let (_, px, _, _) = place(&c.on_book(&one, 1_000));
            assert_eq!(px, d(limit), "buy {is_buy}, take {take:?}");
        }
    }
}

/// The limit is set while the order rests: the order leaves a price beyond it at the next look,
/// and comes back when the limit is taken off.
#[test]
fn a_new_price_limit_moves_the_resting_order() {
    let mut c = chase("10");
    started(&mut c);
    c.set_price_limit(Some(d("141.50")));
    let (req, oid, px, sz, _) = modify(&c.on_book(&default_book(), 3_000));
    assert_eq!((px, sz), (d("141.50"), d("10")));
    resting(&mut c, req, oid + 1, 3_010);
    assert!(c.on_book(&default_book(), 5_000).is_empty());
    c.set_price_limit(None);
    let (_, _, px, _, _) = modify(&c.on_book(&default_book(), 7_000));
    assert_eq!(px, d("141.64"));
}

/// The cancel is refused five times while the chase is paused (stale data). It ends then, as it
/// would unpaused: "paused" would never become anything else, with an order that may still rest.
#[test]
fn given_up_cancel_ends_a_paused_chase() {
    let mut c = chase("10");
    started(&mut c);
    let (mut req, _) = cancel(&c.set_paused(true, 2_000));
    let mut t = 2_000;
    for _ in 1..MAX_CANCEL_REFUSALS {
        c.on_exec_result(req, refused(), Timing::default(), t);
        let (next, cmds) = next_command(&mut c, t + 50, t + 60_000);
        req = cancel(&cmds).0;
        t = next;
    }
    c.on_exec_result(req, refused(), Timing::default(), t);
    for step in 1..=100 {
        assert!(c.on_tick(t + step * 50).is_empty());
    }
    assert_eq!(
        c.outcome(),
        Some(ChaseOutcome::Failed),
        "{}",
        c.snapshot().phase
    );
    assert!(c.snapshot().reason.contains("may still rest"));
}

/// The clock is set back by an hour during the waits it backs off with: a post-only reject storm
/// and the Toxicity Guard's hold last their own length, not an hour.
#[test]
fn clock_step_back_keeps_the_other_waits() {
    let hour = 3_600_000;
    let rejected =
        ExecResult::rejected("Post only order would have immediately matched, bbo was 1@2.");
    let mut c = chase("10");
    let mut now = hour;
    let mut rejects = 0;
    let mut sent = Vec::new();
    while rejects < 6 {
        now += 50;
        assert!(now < hour + 60_000, "{rejects} rejects");
        if sent.is_empty() {
            sent = c.on_book(&default_book(), now);
        }
        if let Some(cmd) = sent.pop() {
            sent = c.on_exec_result(cmd.req_id(), rejected.clone(), Timing::default(), now);
            rejects += 1;
        }
    }
    let again = (0..200).find(|i| !c.on_book(&default_book(), 1_000 + i * 50).is_empty());
    assert!(again.is_some(), "still holding ten seconds later");

    let mut c = guarded("10");
    let (req, _, _, _) = place(&c.on_book(&default_book(), hour));
    resting(&mut c, req, 501, hour + 10);
    c.on_flow(&flow(0.9, -0.6, None, hour + 100), hour + 100);
    let (req, _) = cancel(&c.on_book(&default_book(), hour + 100));
    c.on_exec_result(req, ExecResult::Canceled, Timing::default(), hour + 120);
    c.on_tick(1_000);
    c.on_flow(&flow(0.1, 0.0, None, 2_000), 2_000);
    let again = (0..200).find(|i| !c.on_book(&default_book(), 2_000 + i * 50).is_empty());
    assert!(again.is_some(), "{}", c.snapshot().toxicity.state);
}

/// A cancel nobody answers counts as a request without an answer, as a placement does.
#[test]
fn an_unanswered_cancel_is_seen() {
    let mut c = chase("10");
    started(&mut c);
    assert_eq!(c.unanswered_ms(1_500), None);
    cancel(&c.cancel(2_000));
    assert_eq!(c.unanswered_ms(7_000), Some(5_000));
}

#[path = "maker_chase_review_tests.rs"]
mod review;
