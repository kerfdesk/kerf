// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The one calculation of what an execution cost.
//!
//! Every number the desk shows about the cost of trading comes from the functions here: the
//! ticket's estimate before an order, the Execution Journal, the Execution Scorecard, the Leak
//! Audit, Analytics, Tilt Guard's day, the MCP tools `estimate_cost` / `explain_fill`, `kerf cost
//! reconcile` and the address check of the website (through the TypeScript port in
//! `ui/src/cost.ts`, held to this file by `src/testdata/cost-vectors.json`).
//!
//! ```text
//! cost of a fill   =  exchange fee + builder fee + priority fee
//!                   + (fill price - mid when the order was sent) x side x size        slippage
//!                   + funding paid while the position was held
//!
//! cost of an order =  the cost of its fills
//!                   + (mid at the cancel - mid when sent) x side x unfilled size       a maker
//!                                                                                      order only
//!
//! markout(d)       =  (mid d seconds after the fill - fill price) x side               d = 1, 5, 30
//! ```
//!
//! `side` is +1 for a buy and -1 for a sell. Sign convention: a [`Cost`] is money LOST when it is
//! positive (a rebate, a fill better than the mid, funding received make it negative). A
//! [`Markout`] is positive when the price moved the fill's way; its cost is its negative.
//!
//! Two mids are kept for an order, when they are known: the mid when the ticket was opened
//! (`mid_at_open`) and the mid when the order was sent (`mid_at_send`). The cost is counted from
//! the second; the move between the two (`delay_usd`) is shown beside it and is not part of the
//! total - it is what waiting to decide cost, not what the execution cost.
//!
//! Fees are the exchange's own numbers when a fill reports them. The exchange reports ONE fee per
//! fill with the builder's share inside it (`fee`, `builderFee`); [`Fees::reported`] is the only
//! place that splits it, so the builder fee can never be counted twice. When a fee is not known
//! yet (an estimate, a fill whose fee has not arrived), it is `notional x rate`, cut to the
//! exchange's six decimals the way the exchange cuts it ([`fee_at_rate`]).

use rust_decimal::prelude::ToPrimitive;
use rust_decimal::{Decimal, RoundingStrategy};
use serde::{Deserialize, Serialize};

/// The horizons of the markout, in seconds after the fill.
pub const MARKOUT_HORIZONS_S: [u32; 3] = [1, 5, 30];
/// Funding settles once an hour, on the hour (UTC).
pub const FUNDING_INTERVAL_MS: u64 = 3_600_000;
/// Decimals of a USDC amount on Hyperliquid: a fee is cut (not rounded) to them.
pub const USDC_DECIMALS: u32 = 6;

/// +1 for a buy, -1 for a sell.
pub fn side_sign(is_buy: bool) -> f64 {
    if is_buy {
        1.0
    } else {
        -1.0
    }
}

/// Basis points of `usd` against `notional_usd`; `None` without a notional.
pub fn bps_of(usd: f64, notional_usd: f64) -> Option<f64> {
    (notional_usd > 0.0 && usd.is_finite()).then(|| usd / notional_usd * 10_000.0)
}

/// What the exchange charges for `px x sz` at `rate` (a fraction: 0.00045 is 4.5 bps), exactly as
/// it books it: the product cut to six decimals toward zero (a fee of 0.07743096 is charged as
/// 0.077430; checked against public mainnet fills, see `kerf cost reconcile`). A rebate is a
/// negative rate and is cut toward zero as well.
pub fn fee_at_rate(px: Decimal, sz: Decimal, rate: Decimal) -> Decimal {
    (px * sz * rate).round_dp_with_strategy(USDC_DECIMALS, RoundingStrategy::ToZero)
}

/// A rate worked out in floating point (`0.00045 * 0.1 * 2.0`) as the exact decimal it stands
/// for: twelve decimals keep every rate of the schedule and drop the binary noise. No rate takes
/// more than the whole trade.
pub fn rate_decimal(rate: f64) -> Decimal {
    Decimal::from_f64_retain(rate.clamp(-1.0, 1.0))
        .unwrap_or_default()
        .round_dp(12)
}

/// The fees of one fill, in USD. A negative `exchange_usd` is a maker rebate.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Fees {
    /// what Hyperliquid (and a HIP-3 deployer) took
    pub exchange_usd: f64,
    /// what the builder code took: KERF's fee
    pub builder_usd: f64,
    /// what a priority fee cost (kept for the day the order path pays one; zero until then)
    pub priority_usd: f64,
}

impl Fees {
    /// The fees of a fill as the exchange reports them: `total_usd` is its `fee` (the builder's
    /// share INSIDE it), `builder_usd` its `builderFee` (absent when zero). This is the one place
    /// the reported fee is split.
    pub fn reported(total_usd: f64, builder_usd: Option<f64>) -> Fees {
        let builder = builder_usd.filter(|b| b.is_finite()).unwrap_or(0.0);
        Fees {
            exchange_usd: total_usd - builder,
            builder_usd: builder,
            priority_usd: 0.0,
        }
    }

    /// The fees of `notional_usd` at these rates (fractions of notional), for an estimate.
    pub fn at_rates(notional_usd: f64, exchange_rate: f64, builder_rate: f64) -> Fees {
        Fees {
            exchange_usd: notional_usd * exchange_rate,
            builder_usd: notional_usd * builder_rate,
            priority_usd: 0.0,
        }
    }

    pub fn with_priority(mut self, priority_usd: f64) -> Fees {
        self.priority_usd = priority_usd;
        self
    }

    /// Everything paid in fees: what the exchange's `fee` says, plus a priority fee.
    pub fn total_usd(&self) -> f64 {
        self.exchange_usd + self.builder_usd + self.priority_usd
    }
}

/// What is known of one fill.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FillFacts {
    pub is_buy: bool,
    pub px: f64,
    pub sz: f64,
    /// `None` while the fee is not known: it is then left out, and the cost says so
    pub fees: Option<Fees>,
    /// the mid when the order that made this fill was sent
    pub mid_at_send: Option<f64>,
    /// the mid when the ticket of that order was opened
    pub mid_at_open: Option<f64>,
    /// the funding the size of this fill paid while it was held, as a cost (positive: paid)
    pub funding_usd: f64,
}

impl FillFacts {
    pub fn new(is_buy: bool, px: f64, sz: f64) -> Self {
        FillFacts {
            is_buy,
            px,
            sz,
            fees: None,
            mid_at_send: None,
            mid_at_open: None,
            funding_usd: 0.0,
        }
    }

    pub fn fees(mut self, fees: Option<Fees>) -> Self {
        self.fees = fees;
        self
    }

    pub fn sent_at(mut self, mid: Option<f64>) -> Self {
        self.mid_at_send = usable(mid);
        self
    }

    pub fn opened_at(mut self, mid: Option<f64>) -> Self {
        self.mid_at_open = usable(mid);
        self
    }

    pub fn funding(mut self, cost_usd: f64) -> Self {
        self.funding_usd = cost_usd;
        self
    }
}

fn usable(px: Option<f64>) -> Option<f64> {
    px.filter(|px| px.is_finite() && *px > 0.0)
}

/// What a fill, an order or a set of them cost. Every `*_usd` is a cost: positive is money lost.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Cost {
    /// the notional of the fills in it
    pub notional_usd: f64,
    pub exchange_fee_usd: f64,
    pub builder_fee_usd: f64,
    pub priority_fee_usd: f64,
    /// fills whose fee is not known (their fee is missing from the three lines above)
    pub unpriced_fees: u32,
    /// fill price against the mid when the order was sent
    pub slippage_usd: f64,
    /// the notional of the fills `slippage_usd` covers (the others had no mid at the send)
    pub slippage_notional_usd: f64,
    /// the move of the mid between opening the ticket and sending: shown, not in the total
    pub delay_usd: f64,
    pub delay_notional_usd: f64,
    /// what the unfilled part of a maker order missed: the move of the mid from the send to the
    /// cancel on the size left
    pub missed_usd: f64,
    /// funding paid while the size was held
    pub funding_usd: f64,
    pub fills: u32,
}

impl Cost {
    /// Exchange + builder + priority.
    pub fn fees_usd(&self) -> f64 {
        self.exchange_fee_usd + self.builder_fee_usd + self.priority_fee_usd
    }

    /// The cost: fees + slippage + what the unfilled part missed + funding.
    pub fn total_usd(&self) -> f64 {
        self.fees_usd() + self.slippage_usd + self.missed_usd + self.funding_usd
    }

    /// The cost in basis points of the notional filled.
    pub fn total_bps(&self) -> Option<f64> {
        bps_of(self.total_usd(), self.notional_usd)
    }

    pub fn fees_bps(&self) -> Option<f64> {
        bps_of(self.fees_usd(), self.notional_usd)
    }

    /// Slippage in basis points of the fills it was measured on.
    pub fn slippage_bps(&self) -> Option<f64> {
        bps_of(self.slippage_usd, self.slippage_notional_usd)
    }

    pub fn delay_bps(&self) -> Option<f64> {
        bps_of(self.delay_usd, self.delay_notional_usd)
    }

    /// Dollars per million dollars traded: the unit the release's targets are written in.
    pub fn usd_per_million(&self) -> Option<f64> {
        self.total_bps().map(|bps| bps * 100.0)
    }

    pub fn add(&mut self, other: &Cost) {
        self.notional_usd += other.notional_usd;
        self.exchange_fee_usd += other.exchange_fee_usd;
        self.builder_fee_usd += other.builder_fee_usd;
        self.priority_fee_usd += other.priority_fee_usd;
        self.unpriced_fees += other.unpriced_fees;
        self.slippage_usd += other.slippage_usd;
        self.slippage_notional_usd += other.slippage_notional_usd;
        self.delay_usd += other.delay_usd;
        self.delay_notional_usd += other.delay_notional_usd;
        self.missed_usd += other.missed_usd;
        self.funding_usd += other.funding_usd;
        self.fills += other.fills;
    }
}

/// `(price - reference) x side x size`: what a price worse than the reference cost.
pub fn price_cost(is_buy: bool, px: f64, reference: f64, sz: f64) -> f64 {
    (px - reference) * side_sign(is_buy) * sz
}

/// The cost of one fill.
pub fn fill_cost(fill: &FillFacts) -> Cost {
    let notional = fill.px * fill.sz;
    let mut cost = Cost {
        notional_usd: notional,
        funding_usd: fill.funding_usd,
        fills: 1,
        ..Cost::default()
    };
    match fill.fees {
        Some(fees) => {
            cost.exchange_fee_usd = fees.exchange_usd;
            cost.builder_fee_usd = fees.builder_usd;
            cost.priority_fee_usd = fees.priority_usd;
        }
        None => cost.unpriced_fees = 1,
    }
    if let Some(mid) = usable(fill.mid_at_send) {
        cost.slippage_usd = price_cost(fill.is_buy, fill.px, mid, fill.sz);
        cost.slippage_notional_usd = notional;
        if let Some(open) = usable(fill.mid_at_open) {
            cost.delay_usd = price_cost(fill.is_buy, mid, open, fill.sz);
            cost.delay_notional_usd = notional;
        }
    }
    cost
}

/// What is known of one order.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct OrderFacts {
    pub is_buy: bool,
    /// the size asked for
    pub sz: f64,
    /// a resting (post-only) order: only such an order has a missed part
    pub maker: bool,
    pub mid_at_send: Option<f64>,
    /// the mid when what was left of it was cancelled (or it ended unfilled)
    pub mid_at_cancel: Option<f64>,
}

/// The cost of an order and how much of it filled.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct OrderCost {
    pub cost: Cost,
    pub filled_sz: f64,
    pub unfilled_sz: f64,
    /// 0..100
    pub filled_pct: f64,
    pub vwap: Option<f64>,
}

/// The cost of an order: its fills, and for a maker order what its unfilled part missed.
pub fn order_cost(order: &OrderFacts, fills: &[FillFacts]) -> OrderCost {
    let mut cost = Cost::default();
    let mut filled = 0.0;
    for fill in fills {
        cost.add(&fill_cost(fill));
        filled += fill.sz;
    }
    // sizes are exact decimals carried in floats: a dust-sized difference is no remainder
    let unfilled = (order.sz - filled).max(0.0);
    let unfilled = if unfilled < order.sz.abs() * 1e-9 {
        0.0
    } else {
        unfilled
    };
    if order.maker && unfilled > 0.0 {
        if let (Some(sent), Some(cancel)) = (usable(order.mid_at_send), usable(order.mid_at_cancel))
        {
            cost.missed_usd = price_cost(order.is_buy, cancel, sent, unfilled);
        }
    }
    OrderCost {
        cost,
        filled_sz: filled,
        unfilled_sz: unfilled,
        filled_pct: if order.sz > 0.0 {
            (filled / order.sz * 100.0).min(100.0)
        } else {
            0.0
        },
        vwap: (filled > 0.0).then(|| cost.notional_usd / filled),
    }
}

/// How the market moved after a fill. Positive: the fill's way.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Markout {
    pub usd: f64,
    pub bps: f64,
}

/// The markout of a fill against the mid `mid_after` some seconds later; `None` for prices that
/// are no prices.
pub fn markout(is_buy: bool, fill_px: f64, mid_after: f64, sz: f64) -> Option<Markout> {
    let positive = |px: f64| px.is_finite() && px > 0.0;
    if !positive(fill_px) || !positive(mid_after) {
        return None;
    }
    let per_unit = (mid_after - fill_px) * side_sign(is_buy);
    Some(Markout {
        usd: per_unit * sz,
        bps: per_unit / fill_px * 10_000.0,
    })
}

/// The rates an estimate is made at, as fractions of notional.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Rates {
    /// the exchange's taker rate on the market for this account
    pub taker: f64,
    /// its maker rate (negative: a rebate)
    pub maker: f64,
    /// KERF's builder rate on the market for this account; charged only where the builder rule
    /// puts the code on the order ([`crate::builder::carries_builder`])
    pub builder: f64,
}

/// How an order gets filled, for an estimate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Method {
    /// crosses the spread now
    Taker,
    /// a resting order of the person's own, a plain limit or their Smart Maker: no builder code
    Limit,
    /// a post-only order of one of KERF's algorithms (Passive TWAP, Ladder, Iceberg, ..., a bot's
    /// Smart Maker): the builder code rides on it
    Algo,
}

/// The estimate of an order of `sz` filled at `fill_px` against the `mid` now: fees at the rates
/// and the price against the mid. `fill_px` is the sweep's average price for a taker and the
/// resting price for a maker.
pub fn estimate(
    is_buy: bool,
    sz: f64,
    mid: f64,
    fill_px: f64,
    method: Method,
    rates: &Rates,
) -> Cost {
    let notional = fill_px * sz;
    let fees = match method {
        Method::Taker => Fees::at_rates(notional, rates.taker, 0.0),
        Method::Limit => Fees::at_rates(notional, rates.maker, 0.0),
        Method::Algo => Fees::at_rates(notional, rates.maker, rates.builder),
    };
    fill_cost(
        &FillFacts::new(is_buy, fill_px, sz)
            .fees(Some(fees))
            .sent_at(Some(mid)),
    )
}

/// What was saved against a taker: in fees, in price, and together.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Saving {
    /// the taker's fees minus the fees paid (KERF's fee included in what was paid)
    pub fee_usd: f64,
    /// the taker's slippage minus the slippage paid
    pub price_usd: f64,
    pub net_usd: f64,
}

/// What `actual` saved against `taker` (the same size taken at once). Fees and price apart, and
/// their sum: the one number that may be called "saved".
pub fn saved_vs_taker(actual: &Cost, taker: &Cost) -> Saving {
    let fee = taker.fees_usd() - actual.fees_usd();
    let price = (taker.slippage_usd + taker.missed_usd) - (actual.slippage_usd + actual.missed_usd);
    Saving {
        fee_usd: fee,
        price_usd: price,
        net_usd: fee + price,
    }
}

/// What one fill saved in fees by resting instead of taking.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum FillSaving {
    /// a taker fill: it saved nothing and is not part of the figure
    NotMaker,
    Saved(f64),
    /// a maker fill whose saving cannot be worked out (a market the desk does not know, a fee the
    /// exchange did not report): never counted as zero
    Unpriced,
}

/// The fee a maker fill saved: what the same notional would have paid as a taker (the exchange's
/// taker rate, and no builder code - a taker order carries none) minus everything the fill paid,
/// KERF's fee included. It can be negative on a market where maker + KERF is above the taker rate.
pub fn maker_fee_saving(
    maker: bool,
    notional_usd: f64,
    taker_rate: Option<f64>,
    fees: Option<Fees>,
) -> FillSaving {
    if !maker {
        return FillSaving::NotMaker;
    }
    let (Some(rate), Some(fees)) = (taker_rate, fees) else {
        return FillSaving::Unpriced;
    };
    let saved = notional_usd * rate - fees.total_usd();
    if saved.is_finite() {
        FillSaving::Saved(saved)
    } else {
        FillSaving::Unpriced
    }
}

/// Hour marks (funding settlements) in `(from_ms, to_ms]`.
pub fn funding_settlements(from_ms: u64, to_ms: u64) -> u64 {
    if to_ms <= from_ms {
        return 0;
    }
    to_ms / FUNDING_INTERVAL_MS - from_ms / FUNDING_INTERVAL_MS
}

/// The funding a position of `notional_usd` is expected to pay from `from_ms` to `to_ms` at
/// `hourly_rate` (positive: longs pay shorts), as a cost: one payment per hour mark crossed. A
/// position opened and closed inside one hour pays none.
pub fn funding_estimate(
    is_long: bool,
    notional_usd: f64,
    hourly_rate: f64,
    from_ms: u64,
    to_ms: u64,
) -> f64 {
    funding_settlements(from_ms, to_ms) as f64 * notional_usd * hourly_rate * side_sign(is_long)
}

/// One funding payment of a market's position, as the exchange settled it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FundingPayment {
    pub t_ms: u64,
    /// the account's cash flow: positive received, negative paid
    pub usdc: f64,
    /// the whole signed position it was settled on
    pub szi: f64,
}

/// The funding a size of `sz` paid while it was held from `from_ms` (exclusive) to `to_ms`
/// (inclusive), as a cost: each payment in that time, pro rata to the size against the whole
/// position it was settled on.
pub fn funding_cost(payments: &[FundingPayment], sz: f64, from_ms: u64, to_ms: u64) -> f64 {
    payments
        .iter()
        .filter(|p| p.t_ms > from_ms && p.t_ms <= to_ms && p.szi.abs() > 0.0)
        .map(|p| -p.usdc * (sz / p.szi.abs()).min(1.0))
        .sum()
}

/// The fees of a fill at rates, cut as the exchange cuts them, for a comparison with what the
/// exchange booked (`kerf cost reconcile`).
pub fn expected_fees(px: Decimal, sz: Decimal, exchange_rate: f64, builder_rate: f64) -> Fees {
    let part = |rate: f64| {
        fee_at_rate(px, sz, rate_decimal(rate))
            .to_f64()
            .unwrap_or(0.0)
    };
    Fees {
        exchange_usd: part(exchange_rate),
        builder_usd: part(builder_rate),
        priority_usd: 0.0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    fn near(a: f64, b: f64) {
        assert!((a - b).abs() < 1e-9, "{a} vs {b}");
    }

    /// Fees as the exchange books them: cut to six decimals, never rounded up. The three cases
    /// are public mainnet fills (2026-12): a growth-mode HIP-3 taker at 0.9 bps, a maker at
    /// 0.068 bps under a 15% staking discount, and a builder fee of 5 bps.
    #[test]
    fn a_fee_is_cut_to_six_decimals_as_the_exchange_cuts_it() {
        // 440.75 x 1.952 x 0.00009 = 0.07743096 -> "0.07743"
        assert_eq!(
            fee_at_rate(d("440.75"), d("1.952"), d("0.00009")),
            d("0.07743")
        );
        // 686.06 x 0.829 x 0.0000068 = 0.0038674... -> "0.003867"
        assert_eq!(
            fee_at_rate(d("686.06"), d("0.829"), d("0.0000068")),
            d("0.003867")
        );
        // 127.88 x 899.388 x 0.0005 = 57.5068687... -> "57.506868"
        assert_eq!(
            fee_at_rate(d("127.88"), d("899.388"), d("0.0005")),
            d("57.506868")
        );
        // a rebate is cut toward zero too: never a larger rebate than the product
        assert_eq!(
            fee_at_rate(d("100"), d("1.23456789"), d("-0.00001")),
            d("-0.001234")
        );
        // a float rate with binary noise is the rate it stands for
        assert_eq!(rate_decimal(0.00045 * 0.1 * 2.0), d("0.00009"));
        assert_eq!(rate_decimal(0.0003 * 0.85), d("0.000255"));
        let fees = expected_fees(d("440.75"), d("1.952"), 0.00045 * 0.1 * 2.0, 0.0);
        near(fees.exchange_usd, 0.07743);
        near(fees.builder_usd, 0.0);
    }

    /// The exchange reports one fee with the builder's share inside: it is split once, and the
    /// total is the reported fee again - never fee + builder fee.
    #[test]
    fn the_builder_fee_is_inside_the_reported_fee_and_counted_once() {
        let fees = Fees::reported(0.50, Some(0.05));
        near(fees.exchange_usd, 0.45);
        near(fees.builder_usd, 0.05);
        near(fees.total_usd(), 0.50);
        // absent when zero
        let bare = Fees::reported(0.45, None);
        near(bare.builder_usd, 0.0);
        near(bare.total_usd(), 0.45);
        // a rebate with a builder fee: the exchange paid 0.10, the builder took 0.05
        let rebate = Fees::reported(-0.05, Some(0.05));
        near(rebate.exchange_usd, -0.10);
        near(rebate.total_usd(), -0.05);
        // a priority fee is on top of what the exchange reported
        near(fees.with_priority(0.02).total_usd(), 0.52);
        let cost = fill_cost(&FillFacts::new(true, 100.0, 10.0).fees(Some(fees)));
        near(cost.fees_usd(), 0.50);
        near(cost.builder_fee_usd, 0.05);
    }

    #[test]
    fn a_fill_costs_its_fees_its_slippage_and_its_funding() {
        // buy 2 at 100.05, sent at a mid of 100.00, ticket opened at 99.90
        let buy = FillFacts::new(true, 100.05, 2.0)
            .fees(Some(Fees::reported(0.10, Some(0.01))))
            .sent_at(Some(100.0))
            .opened_at(Some(99.9))
            .funding(0.03);
        let cost = fill_cost(&buy);
        near(cost.notional_usd, 200.10);
        near(cost.slippage_usd, 0.10);
        near(cost.delay_usd, 0.20);
        near(cost.fees_usd(), 0.10);
        near(cost.funding_usd, 0.03);
        // the delay is shown and is not in the total
        near(cost.total_usd(), 0.10 + 0.10 + 0.03);
        near(cost.total_bps().unwrap(), 0.23 / 200.10 * 10_000.0);
        near(cost.usd_per_million().unwrap(), 0.23 / 200.10 * 1_000_000.0);

        // the sell mirrors: sold at 99.95 against a mid of 100.00 lost the same 0.10
        let sell = FillFacts::new(false, 99.95, 2.0).sent_at(Some(100.0));
        let cost = fill_cost(&sell);
        near(cost.slippage_usd, 0.10);
        assert_eq!(cost.unpriced_fees, 1, "no fee known: said, not made up");
        near(cost.fees_usd(), 0.0);

        // a maker fill at the bid is better than the mid: a negative slippage
        let maker = FillFacts::new(true, 99.99, 1.0).sent_at(Some(100.0));
        near(fill_cost(&maker).slippage_usd, -0.01);

        // no mid at the send: no slippage and no notional under it; a mid that is no price is none
        let blind = FillFacts::new(true, 100.0, 1.0).sent_at(Some(f64::NAN));
        let cost = fill_cost(&blind);
        near(cost.slippage_usd, 0.0);
        near(cost.slippage_notional_usd, 0.0);
        assert_eq!(cost.slippage_bps(), None);
    }

    #[test]
    fn partial_fills_add_up_and_the_unfilled_part_of_a_maker_order_counts_what_it_missed() {
        let order = OrderFacts {
            is_buy: true,
            sz: 10.0,
            maker: true,
            mid_at_send: Some(100.0),
            mid_at_cancel: Some(100.5),
        };
        let fills = [
            FillFacts::new(true, 99.99, 3.0)
                .fees(Some(Fees::reported(0.06, Some(0.015))))
                .sent_at(Some(100.0)),
            FillFacts::new(true, 99.98, 1.0)
                .fees(Some(Fees::reported(0.02, Some(0.005))))
                .sent_at(Some(100.0)),
        ];
        let result = order_cost(&order, &fills);
        near(result.filled_sz, 4.0);
        near(result.unfilled_sz, 6.0);
        near(result.filled_pct, 40.0);
        near(result.vwap.unwrap(), (99.99 * 3.0 + 99.98) / 4.0);
        near(result.cost.fees_usd(), 0.08);
        near(result.cost.builder_fee_usd, 0.02);
        near(result.cost.slippage_usd, -0.03 - 0.02);
        // the market ran 0.5 away on the 6 left
        near(result.cost.missed_usd, 3.0);
        near(result.cost.total_usd(), 0.08 - 0.05 + 3.0);
        assert_eq!(result.cost.fills, 2);

        // a taker order (IOC) has no missed part: what did not fill was never waited for
        let ioc = OrderFacts {
            maker: false,
            ..order
        };
        near(order_cost(&ioc, &fills).cost.missed_usd, 0.0);
        // a sell whose market fell away missed as well
        let sell = OrderFacts {
            is_buy: false,
            sz: 5.0,
            maker: true,
            mid_at_send: Some(100.0),
            mid_at_cancel: Some(99.0),
        };
        near(order_cost(&sell, &[]).cost.missed_usd, 5.0);
        near(order_cost(&sell, &[]).filled_pct, 0.0);
        assert_eq!(order_cost(&sell, &[]).vwap, None);
        // filled whole: nothing missed, whatever the mid did (and float dust is no remainder)
        let whole = [
            FillFacts::new(true, 100.0, 0.1),
            FillFacts::new(true, 100.0, 0.2),
            FillFacts::new(true, 100.0, 9.7),
        ];
        let result = order_cost(&order, &whole);
        near(result.unfilled_sz, 0.0);
        near(result.cost.missed_usd, 0.0);
        near(result.filled_pct, 100.0);
        // without the mid at the cancel the missed part is not made up
        let open = OrderFacts {
            mid_at_cancel: None,
            ..order
        };
        near(order_cost(&open, &fills).cost.missed_usd, 0.0);
    }

    #[test]
    fn a_markout_is_the_move_after_the_fill_in_the_fills_direction() {
        let m = markout(true, 100.0, 100.2, 5.0).unwrap();
        near(m.usd, 1.0);
        near(m.bps, 20.0);
        let m = markout(false, 100.0, 100.2, 5.0).unwrap();
        near(m.usd, -1.0);
        near(m.bps, -20.0);
        assert_eq!(markout(true, 0.0, 100.0, 1.0), None);
        assert_eq!(markout(true, 100.0, f64::NAN, 1.0), None);
        assert_eq!(MARKOUT_HORIZONS_S, [1, 5, 30]);
    }

    /// The estimate before an order: a taker pays the taker rate and no builder fee, a plain limit
    /// the maker rate and no builder fee, an algorithm's post-only order maker + KERF.
    #[test]
    fn an_estimate_charges_the_builder_fee_only_on_an_algorithms_post_only_order() {
        let rates = Rates {
            taker: 0.00045,
            maker: 0.00015,
            builder: 0.00005,
        };
        // $10,000 of BTC: mid 100, the sweep averages 100.02, the bid is 99.99
        let taker = estimate(true, 100.0, 100.0, 100.02, Method::Taker, &rates);
        near(taker.exchange_fee_usd, 10_002.0 * 0.00045);
        near(taker.builder_fee_usd, 0.0);
        near(taker.slippage_usd, 2.0);
        let limit = estimate(true, 100.0, 100.0, 99.99, Method::Limit, &rates);
        near(limit.exchange_fee_usd, 9_999.0 * 0.00015);
        near(limit.builder_fee_usd, 0.0);
        near(limit.slippage_usd, -1.0);
        let algo = estimate(true, 100.0, 100.0, 99.99, Method::Algo, &rates);
        near(algo.builder_fee_usd, 9_999.0 * 0.00005);
        near(algo.fees_usd(), 9_999.0 * 0.00020);

        let saved = saved_vs_taker(&algo, &taker);
        near(saved.fee_usd, 10_002.0 * 0.00045 - 9_999.0 * 0.00020);
        near(saved.price_usd, 3.0);
        near(saved.net_usd, saved.fee_usd + saved.price_usd);
    }

    /// HIP-3 in growth mode: taker 0.9 bps, maker 0.3 bps, KERF 0.2 bps - the fee edge of an
    /// algorithm's maker fill is 0.4 bps, and on a market where maker + KERF is above the taker
    /// rate the saving is negative and said so.
    #[test]
    fn hip3_growth_rates_and_a_negative_fee_edge() {
        let user = crate::hip3::UserFeeRates::default();
        let growth = crate::hip3::fee_rates(&user, true, 1.0, true, false);
        near(growth.taker, 0.00009);
        near(growth.maker, 0.00003);
        let builder = crate::builder::FeeStamp::published(crate::builder::FeeTier::Growth).rate();
        near(builder, 0.00002);
        let fees = Fees::at_rates(10_000.0, growth.maker, builder);
        match maker_fee_saving(true, 10_000.0, Some(growth.taker), Some(fees)) {
            FillSaving::Saved(usd) => near(usd, 0.9 - 0.5),
            other => panic!("{other:?}"),
        }
        // a taker fill saves nothing; an unknown market or fee is unpriced, not zero
        assert_eq!(
            maker_fee_saving(false, 10_000.0, Some(growth.taker), Some(fees)),
            FillSaving::NotMaker
        );
        assert_eq!(
            maker_fee_saving(true, 10_000.0, None, Some(fees)),
            FillSaving::Unpriced
        );
        assert_eq!(
            maker_fee_saving(true, 10_000.0, Some(growth.taker), None),
            FillSaving::Unpriced
        );
        // a Desk-tier taker rate below maker + KERF: resting costs more in fees
        let dear = Fees::at_rates(10_000.0, 0.00003, 0.00005);
        match maker_fee_saving(true, 10_000.0, Some(0.00006), Some(dear)) {
            FillSaving::Saved(usd) => near(usd, -0.2),
            other => panic!("{other:?}"),
        }
    }

    /// Funding settles on the hour: a position held across one hour mark pays once, one opened and
    /// closed inside an hour pays nothing, and a payment is shared pro rata to the size held.
    #[test]
    fn funding_is_paid_at_the_hour_marks_crossed() {
        let hour = FUNDING_INTERVAL_MS;
        // 23:30 -> 00:30 crosses 00:00
        assert_eq!(
            funding_settlements(hour * 24 - hour / 2, hour * 24 + hour / 2),
            1
        );
        // 00:10 -> 00:50: none
        assert_eq!(
            funding_settlements(hour * 24 + 600_000, hour * 24 + 3_000_000),
            0
        );
        // exactly at the mark counts for a position that was open before it
        assert_eq!(funding_settlements(hour * 24 - 1, hour * 24), 1);
        assert_eq!(funding_settlements(hour * 24, hour * 24 + 1), 0);
        assert_eq!(funding_settlements(hour * 24, hour * 27), 3);
        assert_eq!(funding_settlements(10, 5), 0);
        // a long of $10,000 at +0.0013%/h across two marks pays 0.26; the short receives it
        near(
            funding_estimate(true, 10_000.0, 0.000013, hour - 1, hour * 2 + 1),
            0.26,
        );
        near(
            funding_estimate(false, 10_000.0, 0.000013, hour - 1, hour * 2 + 1),
            -0.26,
        );
        near(
            funding_estimate(true, 10_000.0, 0.000013, hour + 1, hour + 2),
            0.0,
        );

        // settled payments: -0.30 on a position of 3 at the first mark, +0.10 on 2 at the second
        let payments = [
            FundingPayment {
                t_ms: hour,
                usdc: -0.30,
                szi: 3.0,
            },
            FundingPayment {
                t_ms: hour * 2,
                usdc: 0.10,
                szi: -2.0,
            },
        ];
        // a lot of 1 held across the first mark only carries a third of that payment
        near(funding_cost(&payments, 1.0, hour - 5, hour + 5), 0.10);
        // held across both: 0.10 paid, then half of 0.10 received
        near(
            funding_cost(&payments, 1.0, hour - 5, hour * 2),
            0.10 - 0.05,
        );
        // opened exactly at a mark: that payment was settled before it
        near(funding_cost(&payments, 1.0, hour, hour + 5), 0.0);
        // never more than the whole payment
        near(funding_cost(&payments, 9.0, hour - 5, hour + 5), 0.30);
    }

    #[test]
    fn costs_add_up_field_by_field() {
        let a = fill_cost(
            &FillFacts::new(true, 100.0, 1.0)
                .fees(Some(Fees::reported(0.05, Some(0.005))))
                .sent_at(Some(99.9))
                .opened_at(Some(99.8)),
        );
        let b = fill_cost(&FillFacts::new(false, 50.0, 2.0).funding(0.01));
        let mut sum = Cost::default();
        sum.add(&a);
        sum.add(&b);
        near(sum.notional_usd, 200.0);
        near(sum.fees_usd(), 0.05);
        assert_eq!((sum.fills, sum.unpriced_fees), (2, 1));
        near(sum.slippage_usd, 0.1);
        near(sum.slippage_notional_usd, 100.0);
        near(sum.slippage_bps().unwrap(), 10.0);
        near(sum.delay_bps().unwrap(), 10.0);
        near(sum.total_usd(), 0.05 + 0.1 + 0.01);
        assert_eq!(Cost::default().total_bps(), None);
    }

    /// The vectors the TypeScript port (`ui/src/cost.ts`) is held to. Run with
    /// `KERF_WRITE_COST_VECTORS=1` to write the file after a change of the formulas.
    #[test]
    fn the_vectors_of_the_typescript_port_are_current() {
        let rates = Rates {
            taker: 0.00045,
            maker: 0.00015,
            builder: 0.00005,
        };
        let growth = Rates {
            taker: 0.00009,
            maker: 0.00003,
            builder: 0.00002,
        };
        let mut estimates = Vec::new();
        for (name, r) in [("standard", rates), ("growth", growth)] {
            for method in [Method::Taker, Method::Limit, Method::Algo] {
                for (is_buy, sz, mid, px) in [
                    (true, 0.01, 100_000.0, 100_000.5),
                    (false, 0.01, 100_000.0, 99_999.5),
                    (true, 7.3, 140.0, 139.99),
                    (false, 250.0, 39.5, 39.52),
                ] {
                    let cost = estimate(is_buy, sz, mid, px, method, &r);
                    estimates.push(serde_json::json!({
                        "rates": name, "method": method, "is_buy": is_buy, "sz": sz, "mid": mid,
                        "px": px, "cost": cost, "total_usd": cost.total_usd(),
                        "total_bps": cost.total_bps(),
                    }));
                }
            }
        }
        let fill = FillFacts::new(true, 100.05, 2.0)
            .fees(Some(Fees::reported(0.10, Some(0.01))))
            .sent_at(Some(100.0))
            .opened_at(Some(99.9))
            .funding(0.03);
        let order = OrderFacts {
            is_buy: true,
            sz: 10.0,
            maker: true,
            mid_at_send: Some(100.0),
            mid_at_cancel: Some(100.5),
        };
        let order_fills = [
            FillFacts::new(true, 99.99, 3.0)
                .fees(Some(Fees::reported(0.06, Some(0.015))))
                .sent_at(Some(100.0)),
            FillFacts::new(true, 99.98, 1.0)
                .fees(Some(Fees::reported(0.02, Some(0.005))))
                .sent_at(Some(100.0)),
        ];
        let algo = estimate(true, 100.0, 100.0, 99.99, Method::Algo, &rates);
        let taker = estimate(true, 100.0, 100.0, 100.02, Method::Taker, &rates);
        let fees: Vec<_> = [
            ("440.75", "1.952", 0.00009),
            ("686.06", "0.829", 0.0000068),
            ("127.88", "899.388", 0.0005),
            ("100", "1.23456789", -0.00001),
            ("94321.5", "0.00011", 0.00045),
        ]
        .iter()
        .map(|(px, sz, rate)| {
            serde_json::json!({
                "px": px, "sz": sz, "rate": rate,
                "fee": fee_at_rate(d(px), d(sz), rate_decimal(*rate)).to_string(),
            })
        })
        .collect();
        let hour = FUNDING_INTERVAL_MS;
        let vectors = serde_json::json!({
            "note": "written by crates/hl-core/src/cost.rs (the_vectors_of_the_typescript_port_are_current); do not edit by hand",
            "markout_horizons_s": MARKOUT_HORIZONS_S,
            "estimates": estimates,
            "fill": { "cost": fill_cost(&fill), "total_usd": fill_cost(&fill).total_usd() },
            "order": order_cost(&order, &order_fills),
            "order_total_usd": order_cost(&order, &order_fills).cost.total_usd(),
            "saved": saved_vs_taker(&algo, &taker),
            "markouts": [
                markout(true, 100.0, 100.2, 5.0),
                markout(false, 100.0, 100.2, 5.0),
                markout(true, 0.0, 100.0, 1.0),
            ],
            "fees": fees,
            "funding": [
                { "from": hour * 24 - hour / 2, "to": hour * 24 + hour / 2, "n": funding_settlements(hour * 24 - hour / 2, hour * 24 + hour / 2) },
                { "from": hour * 24 + 600_000, "to": hour * 24 + 3_000_000, "n": funding_settlements(hour * 24 + 600_000, hour * 24 + 3_000_000) },
                { "from": hour * 24, "to": hour * 27, "n": funding_settlements(hour * 24, hour * 27) },
            ],
            "funding_estimate": funding_estimate(true, 10_000.0, 0.000013, hour - 1, hour * 2 + 1),
        });
        let text = serde_json::to_string_pretty(&vectors).unwrap() + "\n";
        let path =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/testdata/cost-vectors.json");
        if std::env::var_os("KERF_WRITE_COST_VECTORS").is_some() {
            std::fs::write(&path, &text).unwrap();
        }
        let on_disk = std::fs::read_to_string(&path)
            .unwrap_or_default()
            .replace("\r\n", "\n");
        assert_eq!(
            on_disk, text,
            "src/testdata/cost-vectors.json is stale: run this test once with KERF_WRITE_COST_VECTORS=1 and run the UI test of cost.ts"
        );
    }
}
