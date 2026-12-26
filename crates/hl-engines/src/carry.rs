// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Spot-Perp Cash & Carry arithmetic: hold a token on spot, short the same base quantity of its
//! perp, collect the perp's funding. Pure functions, no state, no clock.
//!
//! - Basis: `(perp mid - spot mid) / spot mid`. A carry entered at a positive basis earns it if
//!   the two prices converge and pays if the gap widens.
//! - Funding: the hourly rate annualized like the radar's ([`crate::radar::funding_apr_pct`]). The
//!   short perp receives it while it is positive; the spot leg pays none.
//! - Costs, per dollar of one leg (both legs carry the same notional). Entry: the spot is bought
//!   as a maker (no spread crossed, and builder codes do not apply to a spot buy), the perp is
//!   shorted as a taker (taker fee and half the perp's spread; a taker order carries no builder
//!   code). Exit: the spot is sold as a maker (the post-only sell of the algorithm does pay the
//!   builder fee) and the perp bought back as a taker.
//! - Breakeven: hours of funding at the current rate that pay for the round trip.

use crate::radar::funding_apr_pct;
use serde::Serialize;

/// What a carry quote is computed from. Rates are fractions (0.0004 = 4 bps).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CarryInputs {
    pub spot_bid: f64,
    pub spot_ask: f64,
    pub perp_bid: f64,
    pub perp_ask: f64,
    /// the perp's current hourly funding rate (`assetCtx.funding`)
    pub funding_hourly: f64,
    /// its average hourly rate over a recent window, when known
    pub funding_avg_hourly: Option<f64>,
    /// Fees of both legs, both kinds. The quote prices the plan above: spot as a maker, perp as a
    /// taker; the other two rates are there for a host that shows them.
    pub spot_taker_fee: f64,
    pub spot_maker_fee: f64,
    pub perp_taker_fee: f64,
    pub perp_maker_fee: f64,
    /// KERF's builder fee rate (charged on the post-only spot sell of the exit alone: never on
    /// the spot buy, never on the perp's taker orders)
    pub builder_fee: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct CarryQuote {
    pub spot_mid: f64,
    pub perp_mid: f64,
    /// `(perp mid - spot mid) / spot mid`, in bps
    pub basis_bps: f64,
    pub funding_apr_pct: f64,
    pub funding_avg_apr_pct: Option<f64>,
    /// "Net Entry Cost": fees and spread of both legs on the way in, bps of one leg
    pub entry_cost_bps: f64,
    /// entry plus exit, bps of one leg
    pub round_trip_cost_bps: f64,
    /// hours of funding at the current rate that pay for the round trip; `None` unless that rate
    /// is positive
    pub breakeven_hours: Option<f64>,
}

/// The quote, or `None` when a book is unusable (a price that is not a positive number, a
/// crossed book) or a rate the quote uses is not a number.
pub fn carry_quote(input: &CarryInputs) -> Option<CarryQuote> {
    // `bid > 0.0` and `ask >= bid` are false for NaN as well
    let mid = |bid: f64, ask: f64| {
        (bid > 0.0 && ask >= bid && ask.is_finite()).then(|| (bid + ask) / 2.0)
    };
    let spot_mid = mid(input.spot_bid, input.spot_ask)?;
    let perp_mid = mid(input.perp_bid, input.perp_ask)?;
    if ![
        input.funding_hourly,
        input.spot_maker_fee,
        input.perp_taker_fee,
        input.builder_fee,
    ]
    .iter()
    .all(|rate| rate.is_finite())
    {
        return None;
    }
    let half_spread = (input.perp_ask - input.perp_bid) / 2.0 / perp_mid;
    // each way the perp crosses half its spread and pays the taker fee (no builder code on it)
    let perp_side = input.perp_taker_fee + half_spread;
    let entry = input.spot_maker_fee + perp_side;
    let exit = input.spot_maker_fee + input.builder_fee + perp_side;
    let round_trip_cost_bps = (entry + exit) * 10_000.0;
    Some(CarryQuote {
        spot_mid,
        perp_mid,
        basis_bps: (perp_mid - spot_mid) / spot_mid * 10_000.0,
        funding_apr_pct: funding_apr_pct(input.funding_hourly),
        funding_avg_apr_pct: input
            .funding_avg_hourly
            .filter(|rate| rate.is_finite())
            .map(funding_apr_pct),
        entry_cost_bps: entry * 10_000.0,
        round_trip_cost_bps,
        breakeven_hours: (input.funding_hourly > 0.0)
            .then(|| round_trip_cost_bps / (input.funding_hourly * 10_000.0)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Base tier: spot 7 / 4 bps, perps 4.5 / 1.5 bps, KERF 0.5 bps.
    fn hype() -> CarryInputs {
        CarryInputs {
            spot_bid: 60.50,
            spot_ask: 60.52,
            perp_bid: 60.58,
            perp_ask: 60.62,
            funding_hourly: 0.000_012_5,
            funding_avg_hourly: Some(0.000_01),
            spot_taker_fee: 0.000_7,
            spot_maker_fee: 0.000_4,
            perp_taker_fee: 0.000_45,
            perp_maker_fee: 0.000_15,
            builder_fee: 0.000_05,
        }
    }

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-6
    }

    #[test]
    fn hype_carry_costs_and_breakeven() {
        let q = carry_quote(&hype()).unwrap();
        assert!(close(q.spot_mid, 60.51) && close(q.perp_mid, 60.60));
        // (60.60 - 60.51) / 60.51 = 14.8736 bps
        assert!(
            close(q.basis_bps, 0.09 / 60.51 * 10_000.0),
            "{}",
            q.basis_bps
        );
        assert!(close(q.funding_apr_pct, 10.95) && close(q.funding_avg_apr_pct.unwrap(), 8.76));
        // half the perp spread: 0.02 / 60.60 = 3.30033 bps
        // entry: 4 (spot maker) + 4.5 (perp taker, no builder code) + 3.30033 = 11.80033
        assert!(
            close(q.entry_cost_bps, 11.800_330_03),
            "{}",
            q.entry_cost_bps
        );
        // exit: 4 + 0.5 (spot sell, builder charged) + 4.5 + 3.30033 = 12.30033
        assert!(
            close(q.round_trip_cost_bps, 24.100_660_07),
            "{}",
            q.round_trip_cost_bps
        );
        // 24.10066 bps at 0.125 bps an hour
        assert!(
            close(q.breakeven_hours.unwrap(), 192.805_280_53),
            "{:?}",
            q.breakeven_hours
        );
    }

    #[test]
    fn locked_books_cost_only_fees() {
        let flat = CarryInputs {
            spot_bid: 100.0,
            spot_ask: 100.0,
            perp_bid: 101.0,
            perp_ask: 101.0,
            funding_hourly: 0.000_1,
            ..hype()
        };
        let q = carry_quote(&flat).unwrap();
        assert!(close(q.basis_bps, 100.0));
        assert!(
            close(q.entry_cost_bps, 8.5) && close(q.round_trip_cost_bps, 17.5),
            "{q:?}"
        );
        assert!(close(q.funding_apr_pct, 87.6) && close(q.breakeven_hours.unwrap(), 17.5));
        // The builder fee is charged on one of the four trades: the post-only spot sell.
        let free = carry_quote(&CarryInputs {
            builder_fee: 0.0,
            ..flat
        })
        .unwrap();
        assert!(
            close(q.entry_cost_bps - free.entry_cost_bps, 0.0)
                && close(q.round_trip_cost_bps - free.round_trip_cost_bps, 0.5)
        );
        // Nor do the spot taker and perp maker rates move the plan's cost.
        let other = carry_quote(&CarryInputs {
            spot_taker_fee: 0.01,
            perp_maker_fee: 0.01,
            ..flat
        })
        .unwrap();
        assert_eq!(other, q);
    }

    #[test]
    fn no_breakeven_without_positive_funding() {
        for rate in [0.0, -0.000_02] {
            let q = carry_quote(&CarryInputs {
                funding_hourly: rate,
                ..hype()
            })
            .unwrap();
            assert_eq!(q.breakeven_hours, None, "{rate}");
            assert!(close(q.funding_apr_pct, rate * 876_000.0));
        }
        let q = carry_quote(&CarryInputs {
            funding_avg_hourly: None,
            ..hype()
        })
        .unwrap();
        assert_eq!(q.funding_avg_apr_pct, None);
        let q = carry_quote(&CarryInputs {
            funding_avg_hourly: Some(f64::NAN),
            ..hype()
        })
        .unwrap();
        assert_eq!(
            q.funding_avg_apr_pct, None,
            "an unknown average is no average"
        );
    }

    #[test]
    fn unusable_books_give_no_quote() {
        let base = hype();
        for bad in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert!(
                carry_quote(&CarryInputs {
                    spot_bid: bad,
                    ..base
                })
                .is_none(),
                "spot bid {bad}"
            );
            assert!(
                carry_quote(&CarryInputs {
                    spot_ask: bad,
                    ..base
                })
                .is_none(),
                "spot ask {bad}"
            );
            assert!(
                carry_quote(&CarryInputs {
                    perp_bid: bad,
                    ..base
                })
                .is_none(),
                "perp bid {bad}"
            );
            assert!(
                carry_quote(&CarryInputs {
                    perp_ask: bad,
                    ..base
                })
                .is_none(),
                "perp ask {bad}"
            );
        }
        assert!(
            carry_quote(&CarryInputs {
                perp_bid: 60.63,
                ..base
            })
            .is_none(),
            "a crossed book"
        );
        for bad in [f64::NAN, f64::INFINITY] {
            assert!(carry_quote(&CarryInputs {
                funding_hourly: bad,
                ..base
            })
            .is_none());
            assert!(carry_quote(&CarryInputs {
                perp_taker_fee: bad,
                ..base
            })
            .is_none());
            assert!(carry_quote(&CarryInputs {
                builder_fee: bad,
                ..base
            })
            .is_none());
        }
    }
}
