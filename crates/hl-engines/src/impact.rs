// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Book impact: what an order of a given size would cost right now as a market order, against
//! what resting passively is expected to cost.
//!
//! The two costs are estimates of the one calculation of execution cost (`hl_core::cost`): a taker
//! at the sweep's average price (taker fee, no builder code), and a post-only order of an algorithm
//! at our side's best price (maker fee + KERF's).
//!
//! Computed from the visible book (up to 20 levels per side). On a thin HIP-3 market, where the
//! touch holds a few hundred dollars, the walk through the levels is the dominant cost.

use hl_core::book::L2Book;
use hl_core::builder::FeeStamp;
use hl_core::cost::{self, Method, Rates};
use hl_core::px::{self, to_f64};
use rust_decimal::Decimal;
use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BookImpact {
    pub coin: String,
    pub is_buy: bool,
    /// contracts / shares after lot rounding
    pub size: f64,
    pub notional_usd: f64,
    pub mid: f64,
    /// price of the best level on the opposite side (what a taker touches first)
    pub touch_px: f64,
    /// USD resting at the touch
    pub touch_usd: f64,
    /// price of the best level on our side (where a post-only order would rest)
    pub maker_px: f64,
    /// average price of sweeping the visible book for the full size
    pub sweep_vwap: f64,
    /// worst level touched by the sweep
    pub sweep_worst_px: f64,
    /// number of levels the sweep walks through
    pub sweep_levels: usize,
    /// false when the visible book cannot absorb the size (the real cost would be higher)
    pub book_complete: bool,
    /// (sweep_vwap - mid) / mid, in bps, signed so that positive = cost
    pub impact_bps: f64,
    /// half the spread, in bps: what even a perfectly liquid taker pays versus the mid
    pub half_spread_bps: f64,
    pub taker_fee_bps: f64,
    pub maker_fee_bps: f64,
    pub builder_fee_bps: f64,
    /// taker: slippage versus mid + taker fee (no builder code on a taker order)
    pub taker_cost_usd: f64,
    pub taker_cost_bps: f64,
    /// maker: filled at our side's best price (half spread *earned*) + maker + builder fees
    pub maker_cost_usd: f64,
    pub maker_cost_bps: f64,
    /// the two estimates in full (`hl_core::cost::Cost`): fees in their parts, slippage
    pub taker: cost::Cost,
    pub maker: cost::Cost,
    /// taker cost - maker cost
    pub est_savings_usd: f64,
    pub est_savings_bps: f64,
}

/// Impact of `size` (in contracts) on `book`; `None` when either side is empty.
pub fn book_impact(
    book: &L2Book,
    is_buy: bool,
    size: Decimal,
    sz_decimals: u32,
    taker_fee: f64,
    maker_fee: f64,
    fee: FeeStamp,
) -> Option<BookImpact> {
    let builder_fee = fee.rate();
    let size = px::round_sz(size, sz_decimals);
    if size <= Decimal::ZERO {
        return None;
    }
    let bid = book.best_bid()?;
    let ask = book.best_ask()?;
    let mid = book.mid()?;
    if mid <= 0.0 {
        return None;
    }
    let (touch, maker_level) = if is_buy { (ask, bid) } else { (bid, ask) };
    let sweep = book.sweep(is_buy, size, None);
    let vwap = to_f64(sweep.vwap()?);
    let size_f = to_f64(size);
    let filled = to_f64(sweep.filled);
    // Price the invisible remainder at the worst visible level: optimistic, flagged below.
    let sweep_vwap = if sweep.complete || size_f <= 0.0 {
        vwap
    } else {
        (vwap * filled + to_f64(sweep.worst_px) * (size_f - filled)) / size_f
    };
    let levels = if is_buy { &book.asks } else { &book.bids };
    let sweep_levels = levels
        .iter()
        .position(|l| l.px == sweep.worst_px)
        .map(|i| i + 1)
        .unwrap_or(levels.len());

    let notional = mid * size_f;
    let direction = if is_buy { 1.0 } else { -1.0 };
    let impact_bps = (sweep_vwap - mid) / mid * direction * 10_000.0;
    let half_spread_bps = (to_f64(ask.px) - to_f64(bid.px)) / mid / 2.0 * 10_000.0;
    let maker_px = to_f64(maker_level.px);
    let rates = Rates {
        taker: taker_fee,
        maker: maker_fee,
        builder: builder_fee,
    };
    let taker = cost::estimate(is_buy, size_f, mid, sweep_vwap, Method::Taker, &rates);
    // A maker fill at our side's best is half a spread better than the mid.
    let maker = cost::estimate(is_buy, size_f, mid, maker_px, Method::Algo, &rates);
    // in basis points of the size at the mid, like the impact above
    let bps = |usd: f64| usd / notional * 10_000.0;
    let (taker_cost_usd, maker_cost_usd) = (taker.total_usd(), maker.total_usd());
    let (taker_cost_bps, maker_cost_bps) = (bps(taker_cost_usd), bps(maker_cost_usd));
    Some(BookImpact {
        coin: book.coin.clone(),
        is_buy,
        size: size_f,
        notional_usd: notional,
        mid,
        touch_px: to_f64(touch.px),
        touch_usd: to_f64(touch.px) * to_f64(touch.sz),
        maker_px,
        sweep_vwap,
        sweep_worst_px: to_f64(sweep.worst_px),
        sweep_levels,
        book_complete: sweep.complete,
        impact_bps,
        half_spread_bps,
        taker_fee_bps: taker_fee * 10_000.0,
        maker_fee_bps: maker_fee * 10_000.0,
        builder_fee_bps: builder_fee * 10_000.0,
        taker_cost_usd,
        taker_cost_bps,
        maker_cost_usd,
        maker_cost_bps,
        taker,
        maker,
        est_savings_usd: taker_cost_usd - maker_cost_usd,
        est_savings_bps: taker_cost_bps - maker_cost_bps,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use hl_core::builder::FeeTier;
    use serde_json::json;
    use std::str::FromStr;

    const GROWTH: FeeStamp = FeeStamp::published(FeeTier::Growth);
    const STANDARD: FeeStamp = FeeStamp::published(FeeTier::Standard);

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    fn close(a: f64, b: f64) {
        assert!((a - b).abs() < 1e-6, "{a} vs {b}");
    }

    /// A thin HIP-3-style book: $700 at the touch, then $7k, then $70k.
    fn thin() -> L2Book {
        L2Book::from_wire(json!({
            "coin": "xyz:NVDA", "time": 1,
            "levels": [
                [{"px":"139.99","sz":"5","n":1},{"px":"139.98","sz":"50","n":2},{"px":"139.90","sz":"500","n":3}],
                [{"px":"140.01","sz":"5","n":1},{"px":"140.02","sz":"50","n":2},{"px":"140.10","sz":"500","n":3}]
            ]
        }))
        .unwrap()
    }

    #[test]
    fn small_order_pays_half_spread_plus_fee() {
        // 2 shares, well inside the 5 at the touch. Growth-mode fees, 0.2 bps builder.
        let i = book_impact(&thin(), true, d("2"), 3, 0.00009, 0.00003, GROWTH).unwrap();
        close(i.mid, 140.0);
        close(i.sweep_vwap, 140.01);
        assert_eq!(i.sweep_levels, 1);
        assert!(i.book_complete);
        close(i.impact_bps, 0.01 / 140.0 * 10_000.0); // = half spread
        close(i.half_spread_bps, i.impact_bps);
        // The fee is charged on what the fill is worth (140.01 a share), not on the mid: the one
        // calculation of cost (`hl_core::cost`) prices it so. No builder code on a taker order.
        close(i.taker_cost_bps, i.impact_bps + 0.9 * 140.01 / 140.0);
        close(i.taker.builder_fee_usd, 0.0);
        // Maker rests at 139.99: earns half a spread, pays 0.3 + 0.2 bps of the fill.
        close(i.maker_cost_bps, -i.half_spread_bps + 0.5 * 139.99 / 140.0);
        close(i.maker.builder_fee_usd, 139.99 * 2.0 * 0.00002);
        close(i.est_savings_bps, i.taker_cost_bps - i.maker_cost_bps);
        close(
            i.est_savings_usd,
            i.notional_usd * i.est_savings_bps / 10_000.0,
        );
        close(i.touch_usd, 140.01 * 5.0);
    }

    #[test]
    fn large_order_walks_the_book() {
        // 400 shares ~ $56k: 5 @ 140.01, 50 @ 140.02, 345 @ 140.10.
        let i = book_impact(&thin(), true, d("400"), 3, 0.00009, 0.00003, GROWTH).unwrap();
        let vwap = (5.0 * 140.01 + 50.0 * 140.02 + 345.0 * 140.10) / 400.0;
        close(i.sweep_vwap, vwap);
        assert_eq!(i.sweep_levels, 3);
        assert!(i.book_complete);
        assert!(i.impact_bps > 5.0, "{}", i.impact_bps);
        assert!(i.est_savings_usd > 25.0, "{}", i.est_savings_usd);
        // The fee part is only 0.4 bps of it; the rest is the book walk + spread.
        assert!(i.est_savings_bps > i.impact_bps);
    }

    #[test]
    fn sell_side_is_mirrored() {
        let i = book_impact(&thin(), false, d("60"), 3, 0.00045, 0.00015, STANDARD).unwrap();
        // 5 @ 139.99 + 50 @ 139.98 + 5 @ 139.90: below the mid, so the impact is a positive cost.
        assert!(i.sweep_vwap < 140.0);
        assert!(i.impact_bps > 0.0);
        close(i.maker_px, 140.01);
        close(i.touch_px, 139.99);
        assert_eq!(i.sweep_levels, 3);
    }

    #[test]
    fn oversized_order_is_flagged_incomplete() {
        let i = book_impact(&thin(), true, d("5000"), 3, 0.00045, 0.00015, STANDARD).unwrap();
        assert!(!i.book_complete);
        // 555 visible shares at a 140.09 average; the other 4445 priced at the worst level.
        let visible_vwap = (5.0 * 140.01 + 50.0 * 140.02 + 500.0 * 140.10) / 555.0;
        assert!(
            i.sweep_vwap > visible_vwap && i.sweep_vwap <= 140.10 + 1e-9,
            "{}",
            i.sweep_vwap
        );
        close(
            i.sweep_vwap,
            (visible_vwap * 555.0 + 140.10 * 4445.0) / 5000.0,
        );
    }

    #[test]
    fn rounds_to_the_lot_and_rejects_empty_books() {
        let i = book_impact(&thin(), true, d("1.23456"), 3, 0.0, 0.0, STANDARD).unwrap();
        close(i.size, 1.234);
        assert!(book_impact(&thin(), true, d("0.0001"), 3, 0.0, 0.0, STANDARD).is_none());
        let mut empty = thin();
        empty.asks.clear();
        assert!(book_impact(&empty, true, d("1"), 3, 0.0, 0.0, STANDARD).is_none());
    }
}
