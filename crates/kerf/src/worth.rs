// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What an order is worth on the market: the one count every dollar limit reads.
//!
//! A buy with a price of its own never pays more than that price, so it is worth its size at that price: a grid of
//! buys under the market is as large as a person reads it. For everything else a written price says how far the order
//! may go, not what it trades at: a sell priced far under the market is filled at the market, and so is a stop with a
//! price of 0.5 behind its trigger. Those are worth their size at the highest of what is written on them and what the
//! market asks now. A limit that cannot tell (no price of the market yet) refuses; it never counts an order as nothing.

/// What is written on an order: its side, its own price and the trigger it waits for.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Written {
    pub is_buy: bool,
    /// None: it trades at the market
    pub px: Option<f64>,
    pub trigger: Option<f64>,
}

impl Written {
    /// A limit order: `px` is as far as it goes.
    pub fn limit(is_buy: bool, px: f64) -> Written {
        Written {
            is_buy,
            px: Some(px),
            trigger: None,
        }
    }

    /// An order with no price of its own. A sell is read at the middle of the book when that is more than the mark.
    pub fn market(is_buy: bool, mid: Option<f64>) -> Written {
        Written {
            is_buy,
            px: mid.filter(|_| !is_buy),
            trigger: None,
        }
    }
}

/// What `size` coins of this order are worth in dollars. None: the market has no price yet, or a number is no number.
pub fn order_usd(size: f64, market: Option<f64>, order: Written) -> Option<f64> {
    let number = |px: Option<f64>| px.filter(|px| px.is_finite() && *px > 0.0);
    let market = number(market)?;
    let px = match number(order.px) {
        Some(px) if order.is_buy && order.trigger.is_none() => px,
        px => [px, number(order.trigger)]
            .into_iter()
            .flatten()
            .fold(market, f64::max),
    };
    Some(size.abs() * px).filter(|usd| usd.is_finite())
}

/// Words for a limit that cannot tell what an order is worth.
pub const NO_PRICE: &str =
    "the desk has no price of this market yet, so it cannot tell what the order is worth";

#[cfg(test)]
mod tests {
    use super::*;

    const MARKET: Option<f64> = Some(10.0);

    fn stop(is_buy: bool, px: f64, trigger: f64) -> Written {
        Written {
            is_buy,
            px: Some(px),
            trigger: Some(trigger),
        }
    }

    #[test]
    fn a_buy_with_a_price_is_worth_that_price() {
        for (px, usd) in [(2.0, 100.0), (9.9, 495.0), (10.0, 500.0), (12.0, 600.0)] {
            assert_eq!(order_usd(50.0, MARKET, Written::limit(true, px)), Some(usd));
        }
    }

    #[test]
    fn a_sell_and_a_trigger_are_worth_the_market_or_what_is_written_whichever_is_more() {
        // a sell priced far under the market is filled at the market
        assert_eq!(
            order_usd(50.0, MARKET, Written::limit(false, 2.0)),
            Some(500.0)
        );
        assert_eq!(
            order_usd(50.0, MARKET, Written::limit(false, 12.0)),
            Some(600.0)
        );
        // a stop with a tiny price behind its trigger, one whose trigger is above the market, a buy that waits
        for (order, usd) in [
            (stop(false, 0.5, 9.95), 500.0),
            (stop(false, 0.5, 11.0), 550.0),
            (stop(true, 0.5, 9.0), 500.0),
            (stop(true, 0.5, 11.0), 550.0),
            (stop(true, 12.0, 11.0), 600.0),
            // a trigger that is no number is still a trigger
            (stop(true, 2.0, 0.0), 500.0),
        ] {
            assert_eq!(order_usd(50.0, MARKET, order), Some(usd), "{order:?}");
        }
    }

    #[test]
    fn an_order_with_no_price_is_worth_the_market() {
        assert_eq!(
            order_usd(-2.0, MARKET, Written::market(true, Some(11.0))),
            Some(20.0)
        );
        assert_eq!(
            order_usd(2.0, MARKET, Written::market(false, Some(11.0))),
            Some(22.0)
        );
        assert_eq!(
            order_usd(2.0, MARKET, Written::market(false, None)),
            Some(20.0)
        );
    }

    #[test]
    fn without_a_price_of_the_market_nobody_can_tell() {
        for market in [None, Some(0.0), Some(-1.0), Some(f64::NAN)] {
            for is_buy in [true, false] {
                assert_eq!(order_usd(1.0, market, Written::limit(is_buy, 100.0)), None);
            }
        }
        for size in [f64::NAN, f64::INFINITY] {
            assert_eq!(order_usd(size, MARKET, Written::market(true, None)), None);
        }
        // a price that is no price is not read: the order counts at the market, never as nothing
        for px in [f64::NAN, 0.0, -1.0] {
            assert_eq!(order_usd(1.0, MARKET, Written::limit(true, px)), Some(10.0));
        }
    }
}
