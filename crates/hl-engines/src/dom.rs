// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! 1-click order book trading: a click on a price level places a post-only limit order there.
//!
//! Off by default, behind a lock in the UI. The host keeps the lock state and passes it in, so
//! nothing is placed while it is off. A bid click buys, an ask click sells, always `Alo`: a
//! mis-click can rest an order but never cross the spread.

use crate::{size_for_usd, Cloid, ExecCmd, MarketSpec, Tif, MIN_ORDER_NOTIONAL};
use hl_core::book::L2Book;
use hl_core::px::{self, to_f64, Round};
use rust_decimal::Decimal;

/// Builds the post-only order for a click at `px` with `usd` of notional.
#[allow(clippy::too_many_arguments)] // flat inputs from one UI click; a struct would only rename them
pub fn one_click_order(
    armed: bool,
    spec: &MarketSpec,
    book: &L2Book,
    is_buy: bool,
    px: f64,
    usd: f64,
    req_id: u64,
    cloid: Cloid,
) -> Result<ExecCmd, String> {
    if !armed {
        return Err("1-click trading is off - unlock it in the order book header first".into());
    }
    if !(px > 0.0) || !px.is_finite() {
        return Err("no price".into());
    }
    if !(usd >= MIN_ORDER_NOTIONAL) {
        return Err("the 1-click size must be at least $10".into());
    }
    // On the grid, never toward the other side.
    let price = px::round_px(
        px::from_f64(px).round_dp(9),
        spec.grid(),
        if is_buy { Round::Down } else { Round::Up },
    );
    if price <= Decimal::ZERO {
        return Err("price below one tick".into());
    }
    if is_buy && book.best_ask().is_some_and(|ask| price >= ask.px) {
        return Err(format!(
            "a post-only buy at {} would cross the best ask - click a bid level",
            px::wire(price)
        ));
    }
    if !is_buy && book.best_bid().is_some_and(|bid| price <= bid.px) {
        return Err(format!(
            "a post-only sell at {} would cross the best bid - click an ask level",
            px::wire(price)
        ));
    }
    // A $10 click is not refused because the lot rounds it down to $9.98 (see `size_for_usd`).
    let sz = size_for_usd(usd, to_f64(price), spec.sz_decimals);
    if sz <= Decimal::ZERO || to_f64(sz) * to_f64(price) < MIN_ORDER_NOTIONAL {
        return Err(format!(
            "the order would be below the $10 minimum at this price (one lot = ${:.2}) - raise the 1-click size",
            to_f64(px::lot(spec.sz_decimals)) * to_f64(price)
        ));
    }
    Ok(ExecCmd::Place {
        req_id,
        coin: spec.coin.clone(),
        asset: spec.asset_id,
        is_buy,
        px: price,
        sz,
        tif: Tif::Alo,
        reduce_only: false,
        cloid,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::make_cloid;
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

    fn book() -> L2Book {
        L2Book::from_wire(json!({
            "coin": "xyz:NVDA", "time": 1,
            "levels": [[{"px":"128.01","sz":"50","n":1},{"px":"128.00","sz":"80","n":2}], [{"px":"128.03","sz":"40","n":1}]]
        }))
        .unwrap()
    }

    #[test]
    fn nothing_placed_while_locked() {
        let error = one_click_order(
            false,
            &spec(),
            &book(),
            true,
            128.00,
            250.0,
            1,
            make_cloid(0, 5, 1),
        )
        .unwrap_err();
        assert!(error.contains("1-click trading is off"), "{error}");
    }

    #[test]
    fn bid_click_rests_a_post_only_buy() {
        let cmd = one_click_order(
            true,
            &spec(),
            &book(),
            true,
            128.00,
            250.0,
            7,
            make_cloid(0, 5, 7),
        )
        .unwrap();
        match cmd {
            ExecCmd::Place {
                req_id,
                coin,
                asset,
                is_buy,
                px,
                sz,
                tif,
                reduce_only,
                ..
            } => {
                assert_eq!((req_id, coin.as_str(), asset), (7, "xyz:NVDA", 110_002));
                assert!(is_buy && !reduce_only);
                assert_eq!(tif, Tif::Alo, "1-click orders are always post-only");
                assert_eq!(px, d("128"));
                assert_eq!(
                    sz,
                    d("1.953"),
                    "$250 at 128.00, rounded down to the 0.001 lot"
                );
            }
            other => panic!("expected a Place, got {other:?}"),
        }
        // An ask-side click sells; an off-grid price is put on the grid away from the market.
        match one_click_order(
            true,
            &spec(),
            &book(),
            false,
            128.0349,
            250.0,
            8,
            make_cloid(0, 5, 8),
        )
        .unwrap()
        {
            ExecCmd::Place {
                is_buy, px, tif, ..
            } => assert!(!is_buy && px == d("128.04") && tif == Tif::Alo),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn crossing_or_tiny_clicks_are_refused() {
        let error = one_click_order(
            true,
            &spec(),
            &book(),
            true,
            128.03,
            250.0,
            1,
            make_cloid(0, 5, 1),
        )
        .unwrap_err();
        assert!(error.contains("cross the best ask"), "{error}");
        let error = one_click_order(
            true,
            &spec(),
            &book(),
            false,
            128.01,
            250.0,
            1,
            make_cloid(0, 5, 1),
        )
        .unwrap_err();
        assert!(error.contains("cross the best bid"), "{error}");
        assert!(one_click_order(
            true,
            &spec(),
            &book(),
            true,
            128.00,
            5.0,
            1,
            make_cloid(0, 5, 1)
        )
        .is_err());
        assert!(one_click_order(
            true,
            &spec(),
            &book(),
            true,
            0.0,
            250.0,
            1,
            make_cloid(0, 5, 1)
        )
        .is_err());
    }

    /// A $10 click (the smallest size allowed) must not be refused just because the size rounded
    /// down to the lot falls below $10.
    #[test]
    fn ten_dollar_click_clears_the_minimum() {
        match one_click_order(
            true,
            &spec(),
            &book(),
            true,
            128.00,
            10.0,
            1,
            make_cloid(0, 5, 1),
        )
        .unwrap()
        {
            ExecCmd::Place { px, sz, .. } => {
                assert_eq!((px, sz), (d("128"), d("0.079")), "0.078 would be $9.98");
                assert!(to_f64(px) * to_f64(sz) >= MIN_ORDER_NOTIONAL);
            }
            other => panic!("{other:?}"),
        }
    }

    /// Clicks right at a power of ten land on the exchange's grid on both sides of it
    /// ($9.999 -> $10.000, $99.99 -> $100.00, $999.9 -> $1000.0) and clear $10.
    #[test]
    fn power_of_ten_clicks_stay_on_grid() {
        let level = |bid: &str, ask: &str| {
            L2Book::from_wire(json!({
                "coin": "xyz:NVDA", "time": 1,
                "levels": [[{"px": bid, "sz": "50", "n": 1}], [{"px": ask, "sz": "50", "n": 1}]]
            }))
            .unwrap()
        };
        // (szDecimals, best bid, best ask, clicked bid, clicked ask)
        for (szd, bid, ask, buy_at, sell_at) in [
            (3, "9.999", "10.001", 9.999, 10.001),
            (2, "99.999", "100.01", 99.999, 100.01),
            (3, "999.99", "1000.1", 999.99, 1000.1),
        ] {
            let market = MarketSpec {
                sz_decimals: szd,
                ..spec()
            };
            let book = level(bid, ask);
            for (is_buy, at) in [(true, buy_at), (false, sell_at)] {
                match one_click_order(
                    true,
                    &market,
                    &book,
                    is_buy,
                    at,
                    10.0,
                    1,
                    make_cloid(0, 5, 1),
                )
                .unwrap()
                {
                    ExecCmd::Place { px: placed, sz, .. } => {
                        assert!(
                            px::is_valid_px(placed, szd),
                            "{placed} is off the grid (szd {szd})"
                        );
                        assert_eq!(to_f64(placed), at, "the clicked level itself");
                        assert!(
                            to_f64(placed) * to_f64(sz) >= MIN_ORDER_NOTIONAL,
                            "{sz} @ {placed}"
                        );
                    }
                    other => panic!("{other:?}"),
                }
            }
        }
        // A coarse lot is refused with the reason, never rounded up into a much larger order:
        // at $1000 a 0.1 lot is $100.
        let coarse = MarketSpec {
            sz_decimals: 1,
            ..spec()
        };
        let error = one_click_order(
            true,
            &coarse,
            &level("999.9", "1000.1"),
            true,
            999.9,
            10.0,
            1,
            make_cloid(0, 5, 1),
        )
        .unwrap_err();
        assert!(error.contains("one lot = $99.99"), "{error}");
    }

    /// On a spot pair the click lands on the spot grid: UPUMP (szDecimals 0) keeps the seventh
    /// decimal a perp of the same szDecimals could not carry.
    #[test]
    fn spot_click_lands_on_the_spot_grid() {
        let upump = MarketSpec {
            coin: "@188".into(),
            asset_id: 10_188,
            sz_decimals: 0,
            taker_fee: 0.0007,
            maker_fee: 0.0004,
            spot: true,
        };
        let book = L2Book::from_wire(json!({
            "coin": "@188", "time": 1,
            "levels": [[{"px":"0.0026371","sz":"90000","n":3}], [{"px":"0.0026376","sz":"80000","n":2}]]
        }))
        .unwrap();
        match one_click_order(
            true,
            &upump,
            &book,
            true,
            0.00263714,
            12.0,
            1,
            make_cloid(0, 5, 1),
        )
        .unwrap()
        {
            ExecCmd::Place {
                px,
                sz,
                tif,
                reduce_only,
                ..
            } => {
                assert_eq!((px, sz), (d("0.0026371"), d("4550")), "$12 in whole tokens");
                assert!(tif == Tif::Alo && !reduce_only);
            }
            other => panic!("{other:?}"),
        }
        let perp = MarketSpec {
            spot: false,
            ..upump
        };
        match one_click_order(
            true,
            &perp,
            &book,
            true,
            0.00263714,
            12.0,
            1,
            make_cloid(0, 5, 1),
        )
        .unwrap()
        {
            ExecCmd::Place { px, .. } => assert_eq!(px, d("0.002637"), "six decimals on a perp"),
            other => panic!("{other:?}"),
        }
    }
}
