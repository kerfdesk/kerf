// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.1.4: the two arithmetic disagreements of Post-Trade TCA.
//!
//! 1. SESSION FEE SAVINGS (header) against SAVED BY MAKER FILLS (card): one function says what a
//!    maker fill saved (`maker_fee_saving`), one sum adds it up (`FeeSavings`), and the audit of
//!    the session carries the core's own sum. The core's side of it (the hook that books every
//!    fill, the state's field) is tested in `core_savings.rs`.
//! 2. AVG WIN / AVG LOSS / EXPECTANCY: worked out on closed trades with their share of the entry
//!    fees and the funding, so `closed trades + what is still open == NET P&L`, exactly.

use super::*;
use crate::analytics::{analytics, Analytics};
use crate::journal::{JournalFill, JournalFunding};
use hl_core::cost::{maker_fee_saving, Fees};

// a small deterministic generator (xorshift), so the property loops replay the same sequences

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    /// 0..n
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n.max(1)
    }

    /// a number in [lo, hi]
    fn between(&mut self, lo: f64, hi: f64) -> f64 {
        lo + (self.next() % 1_000_001) as f64 / 1_000_000.0 * (hi - lo)
    }
}

fn near(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-9
}

fn entry(
    t_ms: u64,
    coin: &str,
    is_buy: bool,
    sz: f64,
    fee: Option<f64>,
    realized: Option<f64>,
) -> JournalEntry {
    JournalEntry {
        fill: JournalFill {
            t_ms,
            tid: t_ms,
            coin: coin.into(),
            name: coin.into(),
            owner: "manual".into(),
            is_buy,
            px: 100.0,
            sz,
            notional_usd: 100.0 * sz,
            maker: false,
            fee_usd: fee,
            builder_fee_usd: None,
            realized_pnl_usd: realized,
            decision_px: None,
            trigger_px: None,
            open_px: None,
            spread_bps: None,
            est: None,
            fill_mid: None,
            kerf_free: false,
            tool: String::new(),
        },
        m1: None,
        m5: None,
        m30: None,
    }
}

fn pay(t_ms: u64, coin: &str, usdc: f64) -> JournalFunding {
    JournalFunding {
        t_ms,
        coin: coin.into(),
        name: coin.into(),
        usdc,
        szi: 1.0,
        rate: 0.0001,
        shares: Vec::new(),
    }
}

fn data(fills: Vec<JournalEntry>, funding: Vec<JournalFunding>) -> JournalData {
    JournalData {
        fills,
        funding,
        ..JournalData::default()
    }
}

/// The accounting identity every answer keeps: the closed trades and what is still open are the
/// net P&L; the averages are over the trades.
fn identity(a: &Analytics) {
    let m = &a.metrics;
    assert!(
        (m.closed_net_usd + m.open_costs_usd - m.net_usd).abs() < 1e-9,
        "closed {} + open {} != net {}",
        m.closed_net_usd,
        m.open_costs_usd,
        m.net_usd
    );
    assert_eq!(m.wins + m.losses, m.closing_fills);
    let won = m.avg_win_usd.unwrap_or(0.0) * m.wins as f64;
    let lost = m.avg_loss_usd.unwrap_or(0.0) * m.losses as f64;
    assert!(
        (won + lost - m.closed_net_usd).abs() < 1e-9,
        "avg win x wins {won} + avg loss x losses {lost} != the closed trades' sum {}",
        m.closed_net_usd
    );
    if m.closing_fills > 0 {
        assert!(
            (m.expectancy_usd.unwrap() * m.closing_fills as f64 - m.closed_net_usd).abs() < 1e-9
        );
    } else {
        assert_eq!(m.expectancy_usd, None);
    }
}

// problem 2: closed trades

/// 0 wins, 3 losses, with an entry fee, an exit fee and funding on each: three times the average
/// loss is the net P&L to the cent (the v1.1.3 answer had $8.07 against $8.89).
#[test]
fn three_losses_with_entry_exit_fees_and_funding_add_up_to_the_net() {
    let mut fills = Vec::new();
    let mut funding = Vec::new();
    for t in [1_000u64, 10_000, 20_000] {
        // open (fee 0.05), pay 0.10 of funding while it is open, close at a loss of 2.50 (fee 0.04)
        fills.push(entry(t, "BTC", true, 1.0, Some(0.05), Some(0.0)));
        funding.push(pay(t + 3_000, "BTC", -0.10));
        fills.push(entry(t + 5_000, "BTC", false, 1.0, Some(0.04), Some(-2.50)));
    }
    let a = analytics(&data(fills, funding), 0, u64::MAX);
    let m = &a.metrics;
    assert_eq!((m.wins, m.losses, m.closing_fills), (0, 3, 3));
    assert_eq!((m.win_rate_pct, m.avg_win_usd), (Some(0.0), None));
    // each: -2.50 - 0.04 (exit) - 0.05 (entry) - 0.10 (funding) = -2.69
    assert!((m.avg_loss_usd.unwrap() + 2.69).abs() < 1e-9, "{m:?}");
    assert!((m.net_usd + 8.07).abs() < 1e-9, "{m:?}");
    assert!((3.0 * m.avg_loss_usd.unwrap() - m.net_usd).abs() < 0.005);
    assert!((m.expectancy_usd.unwrap() + 2.69).abs() < 1e-9);
    assert!((m.largest_loss_usd.unwrap() + 2.69).abs() < 1e-9);
    assert!(m.open_costs_usd.abs() < 1e-9, "nothing is open");
    assert_eq!(m.profit_factor, Some(0.0));
    identity(&a);
}

/// Three lots opened, closed one and then two: a partial close takes its share of the open lots'
/// fees and of the funding accrued; a close inside a lot takes a part of that lot's.
#[test]
fn a_partial_close_takes_its_share_of_the_open_lots() {
    let fills = vec![
        // three lots of 1, fees 0.1, 0.2, 0.3
        entry(1_000, "BTC", true, 1.0, Some(0.1), Some(0.0)),
        entry(2_000, "BTC", true, 1.0, Some(0.2), Some(0.0)),
        entry(3_000, "BTC", true, 1.0, Some(0.3), Some(0.0)),
        // close 1 (the oldest lot): realized +1.0, fee 0.05
        entry(10_000, "BTC", false, 1.0, Some(0.05), Some(1.0)),
        // close 2 (the other two): realized +1.5, fee 0.07
        entry(20_000, "BTC", false, 2.0, Some(0.07), Some(1.5)),
    ];
    // funding of 0.30 over the three lots (0.10 each), then of 0.20 over the two left (0.10 each)
    let funding = vec![pay(5_000, "BTC", -0.30), pay(15_000, "BTC", -0.20)];
    let a = analytics(&data(fills, funding), 0, u64::MAX);
    let m = &a.metrics;
    // close 1: 1.0 - 0.05 - (lot A: 0.1 fee + 0.1 funding)            = 0.75
    // close 2: 1.5 - 0.07 - (lot B: 0.2 + 0.1 + 0.1, lot C: 0.3 + 0.1 + 0.1) = 0.53
    assert_eq!((m.wins, m.losses, m.closing_fills), (2, 0, 2));
    assert!((m.largest_win_usd.unwrap() - 0.75).abs() < 1e-9, "{m:?}");
    assert!((m.closed_net_usd - 1.28).abs() < 1e-9, "{m:?}");
    assert!((m.net_usd - 1.28).abs() < 1e-9);
    assert!(m.open_costs_usd.abs() < 1e-9);
    assert!((m.avg_win_usd.unwrap() - 0.64).abs() < 1e-9);
    identity(&a);

    // a close inside one lot: half of it closed, half still open and carrying half of its fee
    let fills = vec![
        entry(1_000, "BTC", true, 2.0, Some(0.4), Some(0.0)),
        entry(2_000, "BTC", false, 1.0, Some(0.1), Some(0.5)),
    ];
    let a = analytics(&data(fills, vec![]), 0, u64::MAX);
    let m = &a.metrics;
    // 0.5 - 0.1 - 0.2 (half of the entry fee)
    assert!((m.largest_win_usd.unwrap() - 0.2).abs() < 1e-9, "{m:?}");
    assert!((m.open_costs_usd + 0.2).abs() < 1e-9, "{m:?}");
    assert!((m.net_usd - 0.0).abs() < 1e-9);
    identity(&a);
}

/// A fill that flips the position closes the old side (with its part of the fee) and opens the new
/// one (with the rest of it).
#[test]
fn a_flip_closes_the_old_side_and_opens_the_new_one() {
    let fills = vec![
        entry(1_000, "ETH", true, 2.0, Some(0.2), Some(0.0)),
        // sells 5: closes the 2 long (realized +1.0) and opens a 3 short; fee 0.5, 2/5 and 3/5
        entry(2_000, "ETH", false, 5.0, Some(0.5), Some(1.0)),
        // buys 3 back: closes the short (realized -0.5), fee 0.3
        entry(3_000, "ETH", true, 3.0, Some(0.3), Some(-0.5)),
    ];
    let a = analytics(&data(fills, vec![]), 0, u64::MAX);
    let m = &a.metrics;
    // trade 1: 1.0 - 0.2 (2/5 of 0.5) - 0.2 (the long's entry fee) = 0.6
    // trade 2: -0.5 - 0.3 - 0.3 (3/5 of 0.5, the short's entry fee) = -1.1
    assert_eq!((m.wins, m.losses), (1, 1));
    assert!((m.largest_win_usd.unwrap() - 0.6).abs() < 1e-9, "{m:?}");
    assert!((m.largest_loss_usd.unwrap() + 1.1).abs() < 1e-9, "{m:?}");
    assert!((m.net_usd + 0.5).abs() < 1e-9);
    assert!((m.closed_net_usd + 0.5).abs() < 1e-9);
    assert!(m.open_costs_usd.abs() < 1e-9);
    identity(&a);
}

/// Two markets with positions open at the same time: every fill and every payment goes to its own
/// market's lots.
#[test]
fn two_markets_interleaved_keep_their_own_books() {
    let fills = vec![
        entry(1_000, "BTC", true, 1.0, Some(0.10), Some(0.0)),
        entry(2_000, "ETH", false, 2.0, Some(0.20), Some(0.0)),
        entry(4_000, "BTC", false, 1.0, Some(0.05), Some(-0.8)),
        entry(6_000, "ETH", true, 2.0, Some(0.30), Some(0.7)),
    ];
    let funding = vec![
        pay(3_000, "BTC", -0.02),
        pay(3_500, "ETH", 0.04),
        pay(5_000, "ETH", -0.01),
    ];
    let a = analytics(&data(fills, funding), 0, u64::MAX);
    let m = &a.metrics;
    // BTC: -0.8 - 0.05 - 0.10 - 0.02 = -0.97 ; ETH: 0.7 - 0.30 - 0.20 + 0.04 - 0.01 = 0.23
    assert_eq!((m.wins, m.losses), (1, 1));
    assert!((m.largest_loss_usd.unwrap() + 0.97).abs() < 1e-9, "{m:?}");
    assert!((m.largest_win_usd.unwrap() - 0.23).abs() < 1e-9, "{m:?}");
    assert!(m.open_costs_usd.abs() < 1e-9);
    identity(&a);
}

/// A position still open at the end, or open before the range began: what no closed trade carries
/// is reported, and closed + that is always the net P&L.
#[test]
fn what_is_still_open_is_reported_not_lost() {
    // open at the end: the entry fee and the funding so far wait
    let fills = vec![
        entry(1_000, "BTC", true, 1.0, Some(0.10), Some(0.0)),
        entry(2_000, "BTC", false, 0.5, Some(0.03), Some(0.4)),
    ];
    let a = analytics(
        &data(fills.clone(), vec![pay(1_500, "BTC", -0.06)]),
        0,
        u64::MAX,
    );
    let m = &a.metrics;
    // half of the lot closed: 0.4 - 0.03 - (0.05 fee + 0.03 funding) = 0.29; the rest keeps 0.08
    assert!((m.closed_net_usd - 0.29).abs() < 1e-9, "{m:?}");
    assert!((m.open_costs_usd + 0.08).abs() < 1e-9, "{m:?}");
    identity(&a);

    // open before the range: no entry fee in the range, the funding of the range goes with the
    // close; the same fills seen from t = 1_800 on
    let a = analytics(
        &data(
            fills,
            vec![pay(1_500, "BTC", -0.06), pay(1_900, "BTC", -0.02)],
        ),
        1_800,
        u64::MAX,
    );
    let m = &a.metrics;
    // the close: 0.4 - 0.03 - (half of the 0.02 paid in the range) = 0.36 ; the rest keeps 0.01
    assert!((m.closed_net_usd - 0.36).abs() < 1e-9, "{m:?}");
    assert!((m.open_costs_usd + 0.01).abs() < 1e-9, "{m:?}");
    assert!((m.net_usd - 0.35).abs() < 1e-9);
    identity(&a);

    // the exchange says a fill closed something the journal never saw opened: a close with no lot
    // behind it still ends in a trade (realized less its fee), and nothing is lost
    let a = analytics(
        &data(
            vec![entry(1_000, "SOL", false, 3.0, Some(0.2), Some(-1.0))],
            vec![pay(500, "SOL", 0.3)],
        ),
        0,
        u64::MAX,
    );
    let m = &a.metrics;
    assert!(
        (m.closed_net_usd - (-1.0 - 0.2 + 0.3)).abs() < 1e-9,
        "{m:?}"
    );
    assert!(m.open_costs_usd.abs() < 1e-9);
    identity(&a);
}

/// Spot: a buy's fee was paid in the token (nothing of it in the net), a sale closes the buys FIFO.
#[test]
fn spot_fills_keep_their_treatment_and_the_identity() {
    let fills = vec![
        entry(1_000, "@107", true, 10.0, Some(0.05), None),
        entry(2_000, "@107", false, 4.0, Some(0.03), Some(0.6)),
        // tokens the journal never saw bought, sold at a loss
        entry(3_000, "@8", false, 2.0, Some(0.02), Some(-0.3)),
    ];
    let a = analytics(&data(fills, vec![]), 0, u64::MAX);
    let m = &a.metrics;
    assert_eq!((m.wins, m.losses, m.closing_fills), (1, 1, 2));
    assert!((m.largest_win_usd.unwrap() - 0.57).abs() < 1e-9, "{m:?}");
    assert!((m.largest_loss_usd.unwrap() + 0.32).abs() < 1e-9, "{m:?}");
    // the buy's own fee is not in the net (it carries no cost); 6 tokens are still held
    assert!(
        (m.net_usd - (0.6 - 0.03 - 0.3 - 0.02)).abs() < 1e-9,
        "{m:?}"
    );
    assert!(m.open_costs_usd.abs() < 1e-9);
    identity(&a);
}

/// A generated journal: positions opened, added to, closed in parts, flipped, on a few perps and a
/// spot market; funding while something is open; some closes at exactly zero; fees that are missing.
/// Returns the fills, the funding and the time of the last record.
fn generated(rng: &mut Rng, flat_at_end: bool) -> (Vec<JournalEntry>, Vec<JournalFunding>, u64) {
    let coins = ["BTC", "ETH", "xyz:NVDA", "@107"];
    let mut pos = [0.0f64; 4];
    let (mut fills, mut funding) = (Vec::new(), Vec::new());
    let mut t = 1_000u64;
    let steps = 8 + rng.below(40);
    for step in 0..steps + 4 {
        let ending = step >= steps;
        if ending && !flat_at_end {
            break;
        }
        t += 1 + rng.below(500);
        // the last four steps close what is still open, one market each
        let c = if ending {
            (step - steps) as usize
        } else {
            rng.below(4) as usize
        };
        let spot = coins[c] == "@107";
        // a funding payment, only while a perp is open
        if !spot && pos[c] != 0.0 && rng.below(3) == 0 {
            funding.push(pay(t, coins[c], rng.between(-0.3, 0.3)));
            t += 1;
        }
        let fee = if rng.below(12) == 0 {
            None
        } else {
            Some(rng.between(0.0, 0.5))
        };
        // what to do: close all (at the end), or add, reduce, flip
        let (is_buy, sz) = if ending {
            if pos[c] == 0.0 {
                continue;
            }
            (pos[c] < 0.0, pos[c].abs())
        } else {
            let is_buy = if spot && pos[c] <= 0.0 {
                true
            } else {
                rng.below(2) == 0
            };
            let mut sz = (1 + rng.below(6)) as f64 * 0.5;
            if spot && !is_buy {
                sz = sz.min(pos[c]).max(0.5);
            }
            (is_buy, sz)
        };
        let signed = if is_buy { sz } else { -sz };
        let closing = (pos[c] > 0.0 && signed < 0.0) || (pos[c] < 0.0 && signed > 0.0);
        let realized = if spot && is_buy {
            None
        } else if closing {
            // a perp can close at exactly zero; the exchange gives a spot sale a realized P&L
            Some(if rng.below(6) == 0 && !spot {
                0.0
            } else {
                rng.between(-3.0, 3.0)
            })
        } else {
            Some(0.0)
        };
        pos[c] += signed;
        if pos[c].abs() < 1e-9 {
            pos[c] = 0.0;
        }
        if spot && pos[c] < 0.0 {
            pos[c] = 0.0;
        }
        fills.push(entry(t, coins[c], is_buy, sz, fee, realized));
    }
    (fills, funding, t + 1)
}

/// Several hundred generated journals: the identity holds in every one, for the whole journal and
/// for a range that begins in the middle of it (positions open before it), and a journal that ends
/// flat leaves nothing in `open_costs_usd`.
#[test]
fn the_identity_holds_over_a_few_hundred_random_journals() {
    let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
    for round in 0..400 {
        let flat = round % 2 == 0;
        let (fills, funding, end) = generated(&mut rng, flat);
        let journal = data(fills, funding);
        let whole = analytics(&journal, 0, u64::MAX);
        identity(&whole);
        let m = &whole.metrics;
        if flat {
            assert!(
                m.open_costs_usd.abs() < 1e-9,
                "round {round}: a journal that ends flat left {} open",
                m.open_costs_usd
            );
            assert!(
                (m.closed_net_usd - m.net_usd).abs() < 0.005,
                "round {round}: {} against {}",
                m.closed_net_usd,
                m.net_usd
            );
        }
        // from the middle, and to the middle: a position open before the range, or after it
        let mid = end / 2;
        identity(&analytics(&journal, mid, u64::MAX));
        identity(&analytics(&journal, 0, mid));
        identity(&analytics(&journal, mid / 2, mid + mid / 2));
    }
}

// problem 1: one figure for the fee savings

/// What each kind of fill saves, by hand: what a taker would have paid for the same notional
/// (the taker rate; a taker order carries no builder code) less every fee the maker fill paid,
/// KERF's included; a taker fill nothing; a maker fill without a fee or a market is unpriced,
/// never zero.
#[test]
fn one_function_says_what_a_maker_fill_saved() {
    let paid = |fee: f64, builder: Option<f64>| Some(Fees::reported(fee, builder));
    // $10,000 at a 4.5 bps taker rate = 4.50; it paid 1.50, KERF's 0.50 inside: 4.50 - 1.50
    assert_eq!(
        maker_fee_saving(true, 10_000.0, Some(0.00045), paid(1.5, Some(0.5))),
        FillSaving::Saved(4.5 - 1.5)
    );
    // no builder fee on it (a spot buy, another app's fill): the same arithmetic
    assert_eq!(
        maker_fee_saving(true, 10_000.0, Some(0.00045), paid(1.5, None)),
        FillSaving::Saved(4.5 - 1.5)
    );
    // a rebate: the exchange paid
    assert_eq!(
        maker_fee_saving(true, 1_000.0, Some(0.00045), paid(-0.1, None)),
        FillSaving::Saved(0.45 + 0.1)
    );
    // it can be negative: a growth market where the maker fill, with KERF's fee, cost more
    match maker_fee_saving(true, 5_000.0, Some(0.00009), paid(1.0, Some(0.1))) {
        FillSaving::Saved(usd) => assert!(near(usd, 0.45 - 1.0), "{usd}"),
        other => panic!("{other:?}"),
    }
    assert_eq!(
        maker_fee_saving(false, 10_000.0, Some(0.00045), paid(4.5, Some(0.5))),
        FillSaving::NotMaker
    );
    for unknown in [
        maker_fee_saving(true, 10_000.0, None, paid(1.5, Some(0.5))),
        maker_fee_saving(true, 10_000.0, Some(0.00045), None),
        maker_fee_saving(true, f64::NAN, Some(0.00045), paid(1.0, None)),
    ] {
        assert_eq!(unknown, FillSaving::Unpriced);
    }
}

fn facts(coin: &str) -> Option<MarketFacts> {
    match coin {
        "BTC" | "ETH" => Some(MarketFacts {
            taker_rate: 0.00045,
            growth: false,
            spot: false,
        }),
        "xyz:NVDA" => Some(MarketFacts {
            taker_rate: 0.00009,
            growth: true,
            spot: false,
        }),
        "@107" => Some(MarketFacts {
            taker_rate: 0.0007,
            growth: false,
            spot: true,
        }),
        _ => None,
    }
}

fn labelled(
    t_ms: u64,
    coin: &str,
    owner: &str,
    maker: bool,
    fee: Option<f64>,
    builder: Option<f64>,
) -> JournalEntry {
    let mut e = entry(t_ms, coin, true, 1.0, fee, None);
    e.fill.owner = owner.into();
    e.fill.maker = maker;
    e.fill.builder_fee_usd = builder;
    e
}

/// Maker fills from every kind of order are in the figure; the figure of the audit of the session,
/// the core's running sum and the sum of the per-fill function are one number; takers add nothing.
#[test]
fn every_maker_fill_counts_whatever_sent_the_order() {
    let owners = [
        "engine#1", // Smart Maker, pairs leg, router, TWAP slice, iceberg, ladder rung
        "engine#2",
        "engine#3",
        "manual",   // a 1-click limit, a plain resting limit
        "stop#4",   // a stop's take-profit that rested
        "external", // another app's order on the account
        "ext:tv-strategy",
    ];
    let mut fills = Vec::new();
    let mut running = FeeSavings::default();
    let mut by_hand = 0.0;
    for (i, owner) in owners.iter().enumerate() {
        let fee = 0.2 + i as f64 * 0.1;
        let builder = if *owner == "external" {
            None
        } else {
            Some(0.05)
        };
        let e = labelled(1_000 + i as u64, "BTC", owner, true, Some(fee), builder);
        let saving = maker_fee_saving(true, e.fill.notional_usd, Some(0.00045), e.fill.fees());
        running.add(saving);
        let _ = builder;
        by_hand += 100.0 * 0.00045 - fee;
        fills.push(e);
    }
    // takers of every owner add nothing
    for (i, owner) in owners.iter().enumerate() {
        let e = labelled(9_000 + i as u64, "BTC", owner, false, Some(0.5), Some(0.05));
        running.add(maker_fee_saving(
            false,
            e.fill.notional_usd,
            Some(0.00045),
            e.fill.fees(),
        ));
        fills.push(e);
    }
    assert_eq!((running.priced, running.unpriced), (owners.len() as u64, 0));
    assert!(near(running.usd, by_hand), "{} {by_hand}", running.usd);
    let report = tca(&data(fills, vec![]), "session", 0, 100_000, &facts);
    assert!(near(report.fees.maker_saved_usd.unwrap(), by_hand));
    let card = report.with_session_fee_savings(&running);
    assert_eq!(card.fees.maker_saved_usd, running.value());
    assert_eq!(card.fees.maker_unpriced_fills, 0);
}

/// Only taker fills: exactly zero, in the running sum and in the audit, never a dash.
#[test]
fn a_taker_only_session_saved_exactly_nothing() {
    let fills: Vec<JournalEntry> = (0..5)
        .map(|i| labelled(1_000 + i, "BTC", "manual", false, Some(0.5), Some(0.05)))
        .collect();
    let mut running = FeeSavings::default();
    for e in &fills {
        running.add(maker_fee_saving(
            e.fill.maker,
            e.fill.notional_usd,
            Some(0.00045),
            e.fill.fees(),
        ));
    }
    assert_eq!(running.value(), Some(0.0));
    assert_eq!(
        running.usd.to_bits(),
        0.0f64.to_bits(),
        "a plain zero, not minus zero"
    );
    let report = tca(&data(fills, vec![]), "session", 0, 100_000, &facts);
    assert_eq!(report.fees.maker_saved_usd, Some(0.0));
    assert_eq!(
        report
            .with_session_fee_savings(&running)
            .fees
            .maker_saved_usd,
        Some(0.0)
    );
}

/// A market the desk does not know: both are unknown the same way. With one that is known beside
/// it, both are the priced sum with the same count of what is missing.
#[test]
fn unknown_market_facts_are_unknown_in_both_places() {
    let only_unknown = vec![
        labelled(1_000, "OLD", "engine#1", true, Some(0.1), Some(0.01)),
        labelled(2_000, "OLD", "manual", true, Some(0.1), None),
    ];
    let mut running = FeeSavings::default();
    for e in &only_unknown {
        running.add(maker_fee_saving(
            true,
            e.fill.notional_usd,
            facts(&e.fill.coin).map(|f| f.taker_rate),
            e.fill.fees(),
        ));
    }
    assert_eq!((running.priced, running.unpriced), (0, 2));
    assert_eq!(running.value(), None);
    let report = tca(&data(only_unknown, vec![]), "session", 0, 100_000, &facts);
    assert_eq!(report.fees.maker_saved_usd, None);
    assert_eq!(report.fees.maker_unpriced_fills, 2);
    let card = report.with_session_fee_savings(&running);
    assert_eq!(card.fees.maker_saved_usd, None);
    assert_eq!(card.fees.maker_unpriced_fills, 2);
    // and null in the JSON the page reads
    let json = serde_json::to_value(&card).unwrap();
    assert!(json["fees"]["maker_saved_usd"].is_null());
    assert_eq!(json["fees"]["maker_unpriced_fills"], 2);

    // one known market among them
    let mixed = vec![
        labelled(1_000, "OLD", "engine#1", true, Some(0.1), None),
        labelled(2_000, "BTC", "engine#1", true, Some(0.1), None),
    ];
    let mut running = FeeSavings::default();
    for e in &mixed {
        running.add(maker_fee_saving(
            true,
            e.fill.notional_usd,
            facts(&e.fill.coin).map(|f| f.taker_rate),
            e.fill.fees(),
        ));
    }
    let report = tca(&data(mixed, vec![]), "session", 0, 100_000, &facts);
    assert_eq!(report.fees.maker_saved_usd, running.value());
    assert!(near(running.value().unwrap(), 100.0 * 0.00045 - 0.1));
    assert_eq!(report.fees.maker_unpriced_fills, running.unpriced);
}

/// Hundreds of random sessions: fills of every owner, maker and taker, known and unknown markets,
/// fees given and missing. The running sum (what the core adds up), the audit over the journal and
/// the sum of the per-fill function by hand are one figure, and the audit of the session wearing
/// the core's figure is exactly the core's, so the header and the card print the same cents.
#[test]
fn header_and_card_agree_over_random_sessions() {
    let mut rng = Rng(0x2545_F491_4F6C_DD1D);
    let owners = [
        "engine#1", "engine#2", "manual", "stop#3", "external", "ext:x",
    ];
    let coins = ["BTC", "ETH", "xyz:NVDA", "@107", "OLD"];
    for round in 0..400 {
        let mut fills = Vec::new();
        let mut running = FeeSavings::default();
        let mut by_hand = 0.0;
        let (mut priced, mut unpriced) = (0u64, 0u64);
        for i in 0..rng.below(40) {
            let coin = coins[rng.below(5) as usize];
            let owner = owners[rng.below(6) as usize];
            let maker = rng.below(2) == 0;
            let fee = (rng.below(15) != 0).then(|| rng.between(-0.05, 1.0));
            let builder = (owner != "external" && rng.below(3) != 0).then(|| rng.between(0.0, 0.1));
            let mut e = labelled(1_000 + i, coin, owner, maker, fee, builder);
            e.fill.sz = 0.5 + rng.below(40) as f64 * 0.5;
            e.fill.notional_usd = e.fill.px * e.fill.sz;
            let rate = facts(coin).map(|f| f.taker_rate);
            running.add(maker_fee_saving(
                maker,
                e.fill.notional_usd,
                rate,
                fee.map(|fee| Fees::reported(fee, builder)),
            ));
            if maker {
                match (rate, fee) {
                    (Some(rate), Some(fee)) => {
                        by_hand += e.fill.notional_usd * rate - fee;
                        priced += 1;
                    }
                    _ => unpriced += 1,
                }
            }
            fills.push(e);
        }
        assert_eq!(
            (running.priced, running.unpriced),
            (priced, unpriced),
            "round {round}"
        );
        assert!(
            near(running.usd, by_hand),
            "round {round}: {} {by_hand}",
            running.usd
        );
        let report = tca(&data(fills, vec![]), "session", 0, 1_000_000, &facts);
        assert_eq!(
            report.fees.maker_saved_usd,
            running.value(),
            "round {round}"
        );
        assert_eq!(report.fees.maker_unpriced_fills, unpriced, "round {round}");
        let card = report.with_session_fee_savings(&running);
        // what the page prints is the same number, so the same cents
        let cents = |v: Option<f64>| v.map(|v| (v * 100.0).round() as i64);
        assert_eq!(
            cents(card.fees.maker_saved_usd),
            cents(running.value()),
            "round {round}"
        );
        assert_eq!(card.fees.maker_saved_usd, running.value());
        // an answer built from a journal that lost fills (rotated away) still carries the core's figure
        let thin = tca(&JournalData::default(), "session", 0, 1_000_000, &facts)
            .with_session_fee_savings(&running);
        assert_eq!(thin.fees.maker_saved_usd, running.value(), "round {round}");
    }
}
