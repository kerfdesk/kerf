// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use crate::maker_chase::RepriceMode;
use crate::pairs_engine::{CloseMode, PairConfig, PairKind, PairsEngine};
use crate::{make_cloid, Fill, MarketSpec};
use hl_core::builder::{FeeStamp, FeeTier};
use std::str::FromStr;

fn dec(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

const HOUR: u64 = 3_600_000;

fn payment(time: u64, coin: &str, usdc: &str, szi: &str) -> FundingPayment {
    FundingPayment {
        time,
        coin: coin.to_string(),
        usdc: dec(usdc),
        szi: dec(szi),
        funding_rate: dec("0.0000125"),
    }
}

fn shares(booked: &BookedFunding) -> Vec<(u32, Decimal)> {
    booked.shares.iter().map(|s| (s.pair, s.usdc)).collect()
}

/// One payment settled with every fill delivered.
fn book(ledger: &mut FundingLedger, payment: FundingPayment) -> BookedFunding {
    assert_eq!(ledger.offer(payment), Offer::Accepted);
    let mut booked = ledger.settle(u64::MAX);
    assert_eq!(booked.len(), 1);
    booked.remove(0)
}

#[test]
fn pair_owns_whole_payment() {
    let mut ledger = FundingLedger::new(0);
    ledger.on_pair_fill(7, "HYPE", dec("-1.5"), 1_000);
    ledger.on_pair_fill(7, "HYPE", dec("-1"), 2_000);
    let booked = book(&mut ledger, payment(HOUR + 24, "HYPE", "0.001251", "-2.5"));
    assert_eq!(shares(&booked), vec![(7, dec("0.001251"))]);
    assert_eq!(booked.shares[0].szi, dec("-2.5"));
    assert_eq!(booked.account_usdc(), Decimal::ZERO);
    assert_eq!(booked.account_szi(), Decimal::ZERO);
    // another coin is nobody's
    let other = book(&mut ledger, payment(HOUR + 24, "BTC", "-0.75", "0.1"));
    assert!(other.shares.is_empty());
    assert_eq!(other.account_usdc(), dec("-0.75"));
}

/// The host reads the exchange's clock before it knows where the ledger begins, and a pair can be opened in those
/// seconds: its fills are kept, or its funding would be the account's.
#[test]
fn a_ledger_that_begins_after_a_pair_was_opened_still_knows_the_pair() {
    let mut ledger = FundingLedger::new(5_000);
    ledger.on_pair_fill(7, "HYPE", dec("-2.5"), 6_000);
    ledger.begin_at(4_000);
    assert_eq!(ledger.floor_ms(), 4_000);
    assert_eq!(ledger.followed_pairs(), vec![7]);
    let booked = book(&mut ledger, payment(HOUR, "HYPE", "0.001251", "-2.5"));
    assert_eq!(shares(&booked), vec![(7, dec("0.001251"))]);
    assert_eq!(booked.account_usdc(), Decimal::ZERO);
    // and where it begins is the new place: a payment from before it is of an earlier session
    assert_eq!(
        ledger.offer(payment(3_999, "HYPE", "0.001", "-2.5")),
        Offer::TooOld
    );
}

#[test]
fn outside_position_keeps_its_part() {
    let mut ledger = FundingLedger::new(0);
    ledger.on_pair_fill(1, "HYPE", dec("-2.5"), 1_000);
    // the account is short 10 in all: a manual short of 7.5 next to the pair's 2.5
    let booked = book(&mut ledger, payment(HOUR, "HYPE", "0.005", "-10"));
    assert_eq!(shares(&booked), vec![(1, dec("0.00125"))]);
    assert_eq!(booked.account_usdc(), dec("0.00375"));
    assert_eq!(booked.account_szi(), dec("-7.5"));
    // a manual long larger than the pair's short: the account is net long and pays, the pair's
    // short still earned its rate
    let booked = book(&mut ledger, payment(2 * HOUR, "HYPE", "-0.003", "3"));
    assert_eq!(shares(&booked), vec![(1, dec("0.0025"))]);
    assert_eq!(booked.account_usdc(), dec("-0.0055"));
    assert_eq!(booked.account_szi(), dec("5.5"));
}

#[test]
fn two_pairs_share_by_leg_size() {
    let mut ledger = FundingLedger::new(0);
    ledger.on_pair_fill(1, "ETH", dec("-1"), 1_000);
    ledger.on_pair_fill(2, "ETH", dec("-3"), 1_500);
    let booked = book(&mut ledger, payment(HOUR, "ETH", "0.1", "-4"));
    assert_eq!(shares(&booked), vec![(1, dec("0.025")), (2, dec("0.075"))]);
    assert_eq!(booked.account_usdc(), Decimal::ZERO);
    // thirds do not divide evenly: the shares still add up to the payment, to the last digit
    let mut ledger = FundingLedger::new(0);
    for pair in 1..=3 {
        ledger.on_pair_fill(pair, "ETH", dec("-1"), 1_000);
    }
    let booked = book(&mut ledger, payment(HOUR, "ETH", "0.000100", "-3"));
    let total: Decimal = booked.shares.iter().map(|s| s.usdc).sum();
    assert_eq!(total, dec("0.0001"));
    assert_eq!(booked.account_usdc(), Decimal::ZERO);
    assert!(booked.shares.iter().all(|s| s.usdc >= dec("0.000033")));
}

#[test]
fn opposite_outside_position_is_netted_out() {
    let mut ledger = FundingLedger::new(0);
    // two pairs long 2 each next to a manual short of 1: the exchange pays on a net long of 3
    ledger.on_pair_fill(1, "ETH", dec("2"), 1_000);
    ledger.on_pair_fill(2, "ETH", dec("2"), 1_000);
    let booked = book(&mut ledger, payment(HOUR, "ETH", "-0.3", "3"));
    assert_eq!(shares(&booked), vec![(1, dec("-0.2")), (2, dec("-0.2"))]);
    assert_eq!(
        booked.account_usdc(),
        dec("0.1"),
        "the manual short received its part"
    );
    assert_eq!(booked.account_szi(), dec("-1"));
}

#[test]
fn payment_after_close_is_the_accounts() {
    let mut ledger = FundingLedger::new(0);
    ledger.on_pair_fill(4, "HYPE", dec("-2.5"), 1_000);
    let held = book(&mut ledger, payment(HOUR, "HYPE", "0.00125", "-2.5"));
    assert_eq!(shares(&held), vec![(4, dec("0.00125"))]);
    // the pair bought its short back; someone else's position is paid at the next hour
    ledger.on_pair_fill(4, "HYPE", dec("2.5"), HOUR + 60_000);
    let after = book(&mut ledger, payment(2 * HOUR, "HYPE", "0.004", "-8"));
    assert!(after.shares.is_empty(), "{after:?}");
    assert_eq!(after.account_usdc(), dec("0.004"));
    // a failed pair that still holds a leg owns its payments until it leaves the desk
    let mut ledger = FundingLedger::new(0);
    ledger.on_pair_fill(5, "BTC", dec("0.01"), 1_000);
    assert_eq!(ledger.followed_pairs(), vec![5]);
    ledger.release_pair(5, HOUR + 5);
    assert!(ledger.followed_pairs().is_empty());
    let before = book(&mut ledger, payment(HOUR, "BTC", "-0.0075", "0.01"));
    let later = book(&mut ledger, payment(2 * HOUR, "BTC", "-0.0075", "0.01"));
    assert_eq!(shares(&before), vec![(5, dec("-0.0075"))]);
    assert!(later.shares.is_empty());
    // a pair that left before its first fill arrived owns nothing settled after it left
    let mut ledger = FundingLedger::new(0);
    ledger.release_pair(6, HOUR / 2);
    ledger.on_pair_fill(6, "BTC", dec("0.01"), 1_000);
    let later = book(&mut ledger, payment(HOUR, "BTC", "-0.0075", "0.01"));
    assert!(later.shares.is_empty(), "{later:?}");
}

#[test]
fn partial_unwind_between_two_payments() {
    let mut ledger = FundingLedger::new(0);
    ledger.on_pair_fill(3, "HYPE", dec("-2.5"), 1_000);
    ledger.on_pair_fill(3, "HYPE", dec("1"), HOUR + 30 * 60_000);
    // both payments are read later, in the wrong order: each is split by its own hour's size
    assert_eq!(
        ledger.offer(payment(2 * HOUR, "HYPE", "0.00075", "-1.5")),
        Offer::Accepted
    );
    assert_eq!(
        ledger.offer(payment(HOUR, "HYPE", "0.00125", "-2.5")),
        Offer::Accepted
    );
    let booked = ledger.settle(u64::MAX);
    assert_eq!(booked.len(), 2);
    assert_eq!(booked[0].payment.time, HOUR, "oldest first");
    assert_eq!(booked[0].shares[0].szi, dec("-2.5"));
    assert_eq!(booked[1].shares[0].szi, dec("-1.5"));
    assert_eq!(ledger.leg_at(3, "HYPE", HOUR), dec("-2.5"));
    assert_eq!(ledger.leg_at(3, "HYPE", 2 * HOUR), dec("-1.5"));
    assert_eq!(ledger.leg_at(3, "HYPE", 500), Decimal::ZERO);
}

#[test]
fn spread_pair_is_paid_on_both_legs() {
    let mut ledger = FundingLedger::new(0);
    // long A / short B
    ledger.on_pair_fill(9, "xyz:NVDA", dec("0.7"), 1_000);
    ledger.on_pair_fill(9, "xyz:XYZ100", dec("-0.004"), 1_010);
    let a = book(&mut ledger, payment(HOUR, "xyz:NVDA", "-0.0124", "0.7"));
    let b = book(&mut ledger, payment(HOUR, "xyz:XYZ100", "0.0131", "-0.004"));
    assert_eq!(shares(&a), vec![(9, dec("-0.0124"))]);
    assert_eq!(shares(&b), vec![(9, dec("0.0131"))]);
}

#[test]
fn duplicates_and_old_rows_are_dropped() {
    let mut ledger = FundingLedger::new(5_000);
    let row = payment(HOUR, "BTC", "0.01", "-1");
    assert_eq!(ledger.offer(row.clone()), Offer::Accepted);
    assert_eq!(
        ledger.offer(row.clone()),
        Offer::Duplicate,
        "the push, then its page"
    );
    assert_eq!(ledger.pending(), 1);
    assert_eq!(ledger.settle(u64::MAX).len(), 1);
    assert_eq!(
        ledger.offer(row.clone()),
        Offer::Duplicate,
        "after it was booked too"
    );
    assert!(ledger.settle(u64::MAX).is_empty());
    assert_eq!(
        ledger.offer(payment(4_999, "BTC", "0.01", "-1")),
        Offer::TooOld
    );
    // what an earlier session journaled is never booked again
    ledger.remember(2 * HOUR, "ETH");
    assert_eq!(
        ledger.offer(payment(2 * HOUR, "ETH", "0.02", "-1")),
        Offer::Duplicate
    );
    assert_eq!(
        ledger.offer(payment(2 * HOUR, "BTC", "0.02", "-1")),
        Offer::Accepted
    );
    assert_eq!(ledger.newest_ms(), 2 * HOUR);
}

#[test]
fn payment_waits_for_the_fill_stream() {
    let mut ledger = FundingLedger::new(0);
    ledger.on_pair_fill(1, "HYPE", dec("-2.5"), 1_000);
    ledger.offer(payment(HOUR, "HYPE", "0.001", "-2"));
    assert!(
        ledger.settle(HOUR - 1).is_empty(),
        "a fill before the hour may be on its way"
    );
    assert_eq!(ledger.oldest_pending_ms(), Some(HOUR));
    // the buy-back that happened before the hour arrives after the payment
    ledger.on_pair_fill(1, "HYPE", dec("0.5"), HOUR - 10);
    let booked = ledger.settle(HOUR);
    assert_eq!(shares(&booked[0]), vec![(1, dec("0.001"))]);
    assert_eq!(booked[0].shares[0].szi, dec("-2"));
    assert_eq!(ledger.oldest_pending_ms(), None);
}

#[test]
fn floor_bounds_memory_without_losing_waiting_payments() {
    let mut ledger = FundingLedger::new(0);
    ledger.on_pair_fill(1, "HYPE", dec("-1"), 1_000);
    ledger.on_pair_fill(1, "HYPE", dec("-1"), HOUR + 1);
    ledger.on_pair_fill(2, "HYPE", dec("-4"), 2_000);
    ledger.release_pair(2, HOUR / 2);
    for hour in 1..=4 {
        ledger.offer(payment(hour * HOUR, "HYPE", "0.001", "-2"));
    }
    assert_eq!(ledger.settle(2 * HOUR).len(), 2);
    // two payments still wait: the floor stops at the older of them
    ledger.raise_floor(10 * HOUR);
    assert_eq!(ledger.floor_ms(), 3 * HOUR);
    assert_eq!(
        ledger.offer(payment(HOUR, "HYPE", "0.001", "-2")),
        Offer::TooOld
    );
    assert_eq!(
        ledger.offer(payment(3 * HOUR, "HYPE", "0.001", "-2")),
        Offer::Duplicate
    );
    // the leg's size survives the folding of its old fills; the released pair is gone
    assert_eq!(ledger.leg_at(1, "HYPE", 3 * HOUR), dec("-2"));
    assert_eq!(ledger.leg_at(2, "HYPE", 3 * HOUR), Decimal::ZERO);
    let booked = ledger.settle(u64::MAX);
    assert_eq!(booked.len(), 2);
    assert!(booked.iter().all(|b| shares(b) == vec![(1, dec("0.001"))]));
    ledger.raise_floor(10 * HOUR);
    assert_eq!(ledger.floor_ms(), 10 * HOUR);
    ledger.raise_floor(HOUR);
    assert_eq!(ledger.floor_ms(), 10 * HOUR, "it never steps back");
}

#[test]
fn zero_payment_and_zero_position_have_no_shares() {
    let claims = [(1, dec("-2"))];
    assert!(attribute(&payment(HOUR, "BTC", "0", "-2"), &claims).is_empty());
    assert!(attribute(&payment(HOUR, "BTC", "0.01", "0"), &claims).is_empty());
    assert!(attribute(&payment(HOUR, "BTC", "0.01", "-2"), &[(1, Decimal::ZERO)]).is_empty());
}

#[test]
fn cross_check_follows_cum_funding() {
    let mut ledger = FundingLedger::new(0);
    let now = 10_000_000;
    // first sight of the position: the comparison starts from the exchange's number
    assert_eq!(
        ledger.cross_check("HYPE", dec("4.10"), HOUR - 5_000, now),
        CrossCheck::Agrees
    );
    ledger.offer(payment(HOUR, "HYPE", "0.25", "-2.5"));
    // a state from before the payment does not hold it yet
    assert_eq!(
        ledger.cross_check("HYPE", dec("4.10"), HOUR - 1, now),
        CrossCheck::Agrees
    );
    assert_eq!(
        ledger.cross_check("HYPE", dec("4.35"), HOUR + 4_000, now),
        CrossCheck::Agrees
    );
    // half a cent of rounding on the exchange's side is no difference
    ledger.offer(payment(2 * HOUR, "HYPE", "0.25", "-2.5"));
    assert_eq!(
        ledger.cross_check("HYPE", dec("4.604"), 2 * HOUR + 4_000, now),
        CrossCheck::Agrees
    );
    // an answer overtaken by a newer one is not compared
    assert_eq!(
        ledger.cross_check("HYPE", dec("0"), HOUR, now),
        CrossCheck::Agrees
    );
}

#[test]
fn cross_check_asks_for_a_reread_then_reports() {
    let mut ledger = FundingLedger::new(0);
    let t0 = 50_000_000;
    assert_eq!(
        ledger.cross_check("HYPE", dec("1.00"), HOUR - 5_000, t0),
        CrossCheck::Agrees
    );
    // the exchange paid 0.25 at the hour and the desk never saw it
    let state = HOUR + 4_000;
    assert_eq!(
        ledger.cross_check("HYPE", dec("1.25"), state, t0),
        CrossCheck::Waiting
    );
    assert_eq!(
        ledger.cross_check(
            "HYPE",
            dec("1.25"),
            state + 5_000,
            t0 + CROSS_CHECK_GRACE_MS - 1
        ),
        CrossCheck::Waiting
    );
    assert_eq!(
        ledger.cross_check(
            "HYPE",
            dec("1.25"),
            state + 10_000,
            t0 + CROSS_CHECK_GRACE_MS
        ),
        CrossCheck::Reread {
            from_ms: HOUR - 5_000
        }
    );
    assert_eq!(
        ledger.cross_check("HYPE", dec("1.25"), state + 15_000, t0 + 60_000),
        CrossCheck::Waiting,
        "one re-read at a time"
    );
    // the read failed: asked again
    ledger.reread_done(false);
    assert!(matches!(
        ledger.cross_check("HYPE", dec("1.25"), state + 20_000, t0 + 65_000),
        CrossCheck::Reread { .. }
    ));
    // the read brought the payment: both sides agree again
    ledger.offer(payment(HOUR, "HYPE", "0.25", "-2.5"));
    ledger.reread_done(true);
    assert_eq!(
        ledger.cross_check("HYPE", dec("1.25"), state + 25_000, t0 + 70_000),
        CrossCheck::Agrees
    );

    // a difference a complete re-read does not explain is reported once, then counted from there
    let state = 2 * HOUR + 4_000;
    assert_eq!(
        ledger.cross_check("HYPE", dec("1.75"), state, t0),
        CrossCheck::Waiting
    );
    assert!(matches!(
        ledger.cross_check("HYPE", dec("1.75"), state, t0 + CROSS_CHECK_GRACE_MS),
        CrossCheck::Reread { .. }
    ));
    ledger.position_changed("HYPE");
    ledger.reread_done(true);
    assert_eq!(
        ledger.cross_check(
            "HYPE",
            dec("1.75"),
            state + 5_000,
            t0 + 2 * CROSS_CHECK_GRACE_MS
        ),
        CrossCheck::Differs {
            booked: Decimal::ZERO,
            exchange: dec("0.50"),
            position_changed: true
        }
    );
    assert_eq!(
        ledger.cross_check(
            "HYPE",
            dec("1.75"),
            state + 10_000,
            t0 + 3 * CROSS_CHECK_GRACE_MS
        ),
        CrossCheck::Agrees
    );
    // a closed position is no longer compared; a new one starts over
    ledger.retain_tracks(|coin| coin != "HYPE");
    assert_eq!(
        ledger.cross_check("HYPE", dec("0"), state + 20_000, t0),
        CrossCheck::Agrees
    );
}

/// A re-read is judged against the state it was asked for: a payment settled and lost after it
/// starts a round of its own instead of being reported as unexplained.
#[test]
fn loss_after_a_reread_starts_a_new_round() {
    let mut ledger = FundingLedger::new(0);
    let (t0, grace) = (50_000_000, CROSS_CHECK_GRACE_MS);
    ledger.cross_check("BTC", dec("0"), HOUR - 5_000, t0);
    assert_eq!(
        ledger.cross_check("BTC", dec("0.30"), HOUR + 4_000, t0),
        CrossCheck::Waiting
    );
    assert!(matches!(
        ledger.cross_check("BTC", dec("0.30"), HOUR + 9_000, t0 + grace),
        CrossCheck::Reread { .. }
    ));
    ledger.offer(payment(HOUR, "BTC", "0.30", "-1"));
    ledger.reread_done(true);
    // the next hour is settled before the next comparison, and its push is lost as well
    assert_eq!(
        ledger.cross_check("BTC", dec("0.55"), 2 * HOUR + 4_000, t0 + 2 * grace),
        CrossCheck::Waiting
    );
    assert_eq!(
        ledger.cross_check("BTC", dec("0.55"), 2 * HOUR + 9_000, t0 + 3 * grace),
        CrossCheck::Reread {
            from_ms: HOUR + 4_000
        }
    );
    ledger.offer(payment(2 * HOUR, "BTC", "0.25", "-1"));
    ledger.reread_done(true);
    assert_eq!(
        ledger.cross_check("BTC", dec("0.55"), 2 * HOUR + 14_000, t0 + 4 * grace),
        CrossCheck::Agrees
    );
}

fn spec(coin: &str, spot: bool) -> MarketSpec {
    MarketSpec {
        coin: coin.into(),
        asset_id: 1,
        sz_decimals: 2,
        taker_fee: 0.00045,
        maker_fee: 0.00015,
        spot,
    }
}

/// The pair's own books: a payment lands on its perp leg, next to price PnL and fees, and stays
/// after the pair is done.
#[test]
fn pair_books_funding_apart_from_price_pnl() {
    let cfg = PairConfig {
        kind: PairKind::Carry,
        entry: crate::pairs_engine::PairEntry::Passive,
        leg_a: "@107".into(),
        leg_b: "HYPE".into(),
        long_spread: true,
        usd_per_leg: 100.0,
        beta: 1.0,
        tp_pct: None,
        sl_pct: None,
        trigger_confirm_ms: 0,
        hedge_slippage_bps: 10.0,
        offset_ticks: 0,
        max_chase_bps: 50.0,
        slice_usd: None,
        fee_a: FeeStamp::published(FeeTier::Standard),
        fee_b: FeeStamp::published(FeeTier::Standard),
        reprice_mode: RepriceMode::Modify,
        close_mode: CloseMode::Taker,
        maker_close_timeout_ms: 60_000,
        shield_enabled: false,
        funding_guard: None,
    };
    let mut pair = PairsEngine::new(
        3,
        cfg,
        spec("@107", true),
        spec("HYPE", false),
        40.0,
        40.02,
        1_000,
    )
    .expect("a carry");
    let before = pair.snapshot();
    assert_eq!((before.funding_usd, before.funding_payments), (0.0, 0));
    assert_eq!((before.held_since_ms, before.last_funding_ms), (None, None));
    pair.book_funding("HYPE", 0.00125, HOUR + 24);
    pair.book_funding("HYPE", -0.0004, 2 * HOUR + 31);
    // the spot leg is never paid funding, and a coin the pair does not trade is not its
    pair.book_funding("@107", 5.0, 2 * HOUR + 31);
    pair.book_funding("BTC", 5.0, 2 * HOUR + 31);
    pair.book_funding("HYPE", f64::NAN, 3 * HOUR);
    let after = pair.snapshot();
    assert!((after.funding_usd - 0.00085).abs() < 1e-12);
    assert!((after.leg_b.funding_usd - 0.00085).abs() < 1e-12);
    assert_eq!(after.leg_a.funding_usd, 0.0);
    assert_eq!(
        (after.funding_payments, after.last_funding_ms),
        (2, Some(2 * HOUR + 31))
    );
    assert_eq!(after.pnl_usd, before.pnl_usd, "funding is not price PnL");
    // the first fill starts the clock of the time held; its builder fee is told apart
    let fill = Fill {
        coin: "HYPE".into(),
        oid: 1,
        cloid: Some(make_cloid(3, crate::pairs_engine::LEG_B_HEDGE, 1)),
        tid: 9,
        px: dec("40"),
        sz: dec("2.5"),
        is_buy: false,
        fee: Some(0.05),
        builder_fee: Some(0.005),
        fee_base: None,
        crossed: true,
        time_ms: 5_000,
    };
    pair.on_fill(&fill, 6_000);
    let held = pair.snapshot();
    assert_eq!(held.held_since_ms, Some(5_000));
    assert!((held.leg_b.fees_usd - 0.05).abs() < 1e-12);
    assert!((held.leg_b.builder_fees_usd - 0.005).abs() < 1e-12);
    assert_eq!(held.leg_a.builder_fees_usd, 0.0);
}

/// A spread is paid on both legs at one settlement: one payment of the pair's, the amounts on
/// their legs, also when the second leg's share is read later.
#[test]
fn spread_counts_a_settlement_once() {
    let cfg = PairConfig {
        kind: PairKind::Spread,
        entry: crate::pairs_engine::PairEntry::Passive,
        leg_a: "xyz:NVDA".into(),
        leg_b: "xyz:XYZ100".into(),
        long_spread: true,
        usd_per_leg: 100.0,
        beta: 1.0,
        tp_pct: None,
        sl_pct: None,
        trigger_confirm_ms: 0,
        hedge_slippage_bps: 10.0,
        offset_ticks: 0,
        max_chase_bps: 50.0,
        slice_usd: None,
        fee_a: FeeStamp::published(FeeTier::Standard),
        fee_b: FeeStamp::published(FeeTier::Standard),
        reprice_mode: RepriceMode::Modify,
        close_mode: CloseMode::Taker,
        maker_close_timeout_ms: 60_000,
        shield_enabled: false,
        funding_guard: None,
    };
    let mut pair = PairsEngine::new(
        9,
        cfg,
        spec("xyz:NVDA", false),
        spec("xyz:XYZ100", false),
        140.0,
        25.0,
        1_000,
    )
    .expect("a spread");
    pair.book_funding("xyz:NVDA", -0.0124, HOUR + 31);
    pair.book_funding("xyz:XYZ100", 0.0131, 2 * HOUR + 40);
    // the first hour's second leg, read on a later page
    pair.book_funding("xyz:XYZ100", 0.0129, HOUR + 31);
    let snapshot = pair.snapshot();
    assert_eq!(snapshot.funding_payments, 2);
    assert!((snapshot.leg_a.funding_usd + 0.0124).abs() < 1e-12);
    assert!((snapshot.leg_b.funding_usd - 0.026).abs() < 1e-12);
    assert!((snapshot.funding_usd - 0.0136).abs() < 1e-12);
    assert_eq!(snapshot.last_funding_ms, Some(2 * HOUR + 40));
}
