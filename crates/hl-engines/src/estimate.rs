// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What an order is expected to cost, how long it is expected to take and how sure that is, for
//! the three ways the desk can send it: a taker order, a Smart Maker of a given urgency and a
//! Passive TWAP.
//!
//! Pure: the top of the book, the rates, the readings of the market's flow meter and the numbers
//! of the urgency go in; dollars, seconds and chances come out. The page has a port of this file
//! (`ui/src/estimate.ts`); both are checked against `testdata/estimate-vectors.json`.
//!
//! Every figure is an estimate, and the headline of each way is the middle outcome, not the
//! mean: half of such orders are expected to cost less than `usd` and half more, a quarter less
//! than `p25_usd` and a quarter more than `p75_usd`. A cost is fees plus the price against the
//! mid at the send ([`hl_core::cost`]); a gain is negative.
//!
//! * **Taker.** The fees at the taker rate and the average price of walking the book for the
//!   size. Its spread is what the mid moves in the time the order takes to arrive.
//! * **Smart Maker.** The middle outcome is a fill at the best price of its side: the maker fee
//!   and half the spread earned, with KERF's fee only when a bot asked for the order. Where an
//!   urgency rests a tick inside the spread the estimate still counts the queue of the best price:
//!   with a spread of one tick that is where the order is, so the time and the chance err on the
//!   slow side. How long, and how likely
//!   within the urgency's wait, come from the queue model ([`crate::queue_model`]). The price is
//!   not symmetric around that middle: an order is filled soon when the market comes to it and
//!   late, after following the market, when it leaves. On the recorded tapes the lower quartile
//!   was 0.15 and the upper one 1.15 moves of the mid over the order's middle time away
//!   ([`MAKER_P25`], [`MAKER_P75`]). An urgency that takes adds its second outcome: what is left
//!   at the deadline (or once the price has moved away by the urgency's limit) is taken, at the
//!   taker fee and at a price that has moved away.
//! * **Passive TWAP.** The best price of its side, the maker fee and KERF's fee, and what resting
//!   orders pay on average while they wait ([`passive_drift_bps`]): one order can be lucky, the
//!   average of many slices is not. Its spread is that of an average price over its duration.

use crate::queue_model::{capped_chance, capped_median_s, expected_fill_s, Model};
use crate::urgency::UrgencyPlan;
use hl_core::cost::{bps_of, estimate, Method, Rates};
use serde::{Deserialize, Serialize};

/// A taker order reaches the book about this long after it was priced.
pub const TAKER_DELAY_S: f64 = 0.3;
/// A Passive order has no deadline: its chance is the one of a fill within this long.
pub const PASSIVE_WITHIN_S: f64 = 60.0;
/// The lower and the upper quartile of the price a Smart Maker order pays against its middle
/// outcome, in moves of the mid over the order's middle time (fitted on the tapes).
pub const MAKER_P25: f64 = -0.15;
pub const MAKER_P75: f64 = 1.15;
/// How far the price has moved away when an urgency takes at its deadline, in moves of the mid
/// over the wait (the mean size of a move).
pub const TAKE_DRIFT: f64 = 0.8;
/// What a resting order pays on average past the best price it joined at, in moves of the mid a
/// second: it fills late when the price leaves. Fitted on PAPER orders at the touch.
pub const PASSIVE_DRIFT: f64 = 1.2;
/// The move a second assumed where it is not measured yet, bps.
pub const VOL_UNKNOWN_BPS: f64 = 1.0;

/// The average cost, in bps, of waiting for passive fills instead of getting them at the best
/// price of the moment.
pub fn passive_drift_bps(vol_bps: Option<f64>) -> f64 {
    PASSIVE_DRIFT
        * vol_bps
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(VOL_UNKNOWN_BPS)
}

/// The quartile of a normal spread.
const QUARTILE: f64 = 0.6745;

/// The readings of a market's flow meter for the side an order would rest on.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Flow {
    /// size resting at the best price of that side
    pub ahead: f64,
    /// size traded against that side per second
    pub trade_rate: f64,
    /// share of that level canceled per second
    pub cancel_rate: f64,
    /// how much the mid moves in a second, bps (`None`: not measured yet)
    pub vol_bps: Option<f64>,
    /// moments a second at which anything trades against that side: a fill is no likelier
    /// than a trade ([`crate::queue_model::no_trade_cap`]); `None`: not counted
    pub event_rate: Option<f64>,
}

/// What the three ways are worked out from.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Inputs {
    pub is_buy: bool,
    /// the size of the order, in coins
    pub size: f64,
    pub mid: f64,
    /// the best price of the order's own side: where a post-only order joins
    pub maker_px: f64,
    /// the average price a market order of the size pays (the book walked)
    pub sweep_px: f64,
    pub rates: Rates,
    /// `None` while the meter has read too little of the tape
    pub flow: Option<Flow>,
    pub plan: UrgencyPlan,
    /// the Smart Maker is a bot's task: KERF's fee rides on it (a person's carries none)
    #[serde(default)]
    pub bot: bool,
    /// how long the Passive TWAP of the form works, in seconds
    pub twap_s: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WayKind {
    Taker,
    SmartMaker,
    Twap,
}

/// One way of sending the order, as an estimate.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Way {
    pub way: WayKind,
    /// the middle outcome: fees plus the price against the mid at the send
    pub usd: f64,
    pub bps: Option<f64>,
    /// the fees of the middle outcome
    pub fees_usd: f64,
    /// its price against the mid (negative: half the spread earned)
    pub price_usd: f64,
    /// a quarter of such orders cost less than this...
    pub p25_usd: Option<f64>,
    /// ...and a quarter more than this (`None` without a reading of the market's moves)
    pub p75_usd: Option<f64>,
    /// the time within which half of such orders are done, s
    pub median_s: Option<f64>,
    /// the chance of a complete fill the way it was meant (as a maker, for a Smart Maker)
    /// within `within_s`
    pub chance: Option<f64>,
    pub within_s: Option<f64>,
}

/// The three ways, and the cheapest of those that suit the urgency.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Ways {
    pub taker: Way,
    pub smart_maker: Way,
    pub twap: Way,
    /// the cheapest way by its middle outcome among those that keep the urgency's deadline (a
    /// TWAP only when the urgency has none)
    pub cheapest: WayKind,
}

/// The share of a normal spread below `x` (Abramowitz and Stegun 7.1.26: the same arithmetic on
/// the page, to seven digits).
pub fn normal_below(x: f64) -> f64 {
    let t = 1.0 / (1.0 + 0.327_591_1 * (x.abs() / std::f64::consts::SQRT_2));
    let poly = t
        * (0.254_829_592
            + t * (-0.284_496_736
                + t * (1.421_413_741 + t * (-1.453_152_027 + t * 1.061_405_429))));
    let erf = 1.0 - poly * (-(x * x) / 2.0).exp();
    if x >= 0.0 {
        0.5 * (1.0 + erf)
    } else {
        0.5 * (1.0 - erf)
    }
}

/// The chance that a market moving `vol_bps` in a second has been `away_bps` or more against an
/// order at some moment within `seconds` (the reflection of a walk without drift).
pub fn moved_away(away_bps: f64, vol_bps: f64, seconds: f64) -> f64 {
    if !(away_bps > 0.0) || !(seconds > 0.0) || !(vol_bps > 0.0) {
        return 0.0;
    }
    (2.0 * (1.0 - normal_below(away_bps / (vol_bps * seconds.sqrt())))).clamp(0.0, 1.0)
}

fn positive(x: f64) -> bool {
    x.is_finite() && x > 0.0
}

/// The three ways for `inputs`. `None` when a price or the size is not a positive number.
pub fn ways(inputs: &Inputs, model: &Model) -> Option<Ways> {
    let Inputs {
        is_buy,
        size,
        mid,
        maker_px,
        sweep_px,
        rates,
        flow,
        plan,
        bot,
        twap_s,
    } = *inputs;
    if ![size, mid, maker_px, sweep_px].into_iter().all(positive) {
        return None;
    }
    let notional = size * mid;
    let flow = flow.filter(|f| f.ahead.is_finite() && f.trade_rate.is_finite());
    let vol = flow
        .and_then(|f| f.vol_bps)
        .filter(|v| v.is_finite() && *v >= 0.0);
    // what the mid moves over `seconds`, in dollars of this order
    let move_usd = |seconds: f64| vol.map(|v| notional * v / 10_000.0 * seconds.max(0.0).sqrt());
    let way = |kind: WayKind, usd: f64, fees_usd: f64| Way {
        way: kind,
        usd,
        bps: bps_of(usd, notional),
        fees_usd,
        price_usd: usd - fees_usd,
        p25_usd: None,
        p75_usd: None,
        median_s: None,
        chance: None,
        within_s: None,
    };

    // a taker order: now, whole, at the book's price
    let taking = estimate(is_buy, size, mid, sweep_px, Method::Taker, &rates);
    let arrival = move_usd(TAKER_DELAY_S).map(|m| QUARTILE * m);
    let taker = Way {
        p25_usd: arrival.map(|m| taking.total_usd() - m),
        p75_usd: arrival.map(|m| taking.total_usd() + m),
        median_s: Some(0.0),
        chance: Some(1.0),
        within_s: Some(TAKER_DELAY_S),
        ..way(WayKind::Taker, taking.total_usd(), taking.fees_usd())
    };

    // a post-only order at the best price of its side
    let maker = if bot { Method::Algo } else { Method::Limit };
    let resting = estimate(is_buy, size, mid, maker_px, maker, &rates);
    let deadline = plan.take_after_ms.map(|ms| ms as f64 / 1_000.0);
    let smart_maker = if deadline == Some(0.0) {
        // urgency Now takes at once
        Way {
            way: WayKind::SmartMaker,
            ..taker
        }
    } else {
        let within = deadline.unwrap_or(PASSIVE_WITHIN_S);
        let takes = plan.takes();
        // an order that always stands in front of the queue has nothing ahead of it
        let in_front = plan.step_in_below.is_some_and(|p| p >= 1.0);
        let queue = flow.map(|f| {
            let ahead = if in_front { 0.0 } else { f.ahead.max(0.0) };
            expected_fill_s(ahead, size, f.trade_rate, f.cancel_rate)
        });
        let events = flow.and_then(|f| f.event_rate);
        let median = queue.and_then(|expected| capped_median_s(model, expected, 0.0, vol, events));
        let chance = queue.map(|expected| {
            let filled = capped_chance(model, within, expected, 0.0, vol, events);
            // an urgency with a limit on the move against it takes as soon as that is reached
            let stays = match (plan.take_adverse_bps, vol) {
                (Some(away), Some(v)) => {
                    1.0 - moved_away(away, v, median.unwrap_or(within).min(within))
                }
                _ => 1.0,
            };
            (filled * stays).clamp(0.0, 1.0)
        });
        let middle_time = match (median, takes) {
            (Some(t), true) => Some(t.min(within)),
            (Some(t), false) => Some(t),
            (None, true) => Some(within),
            (None, false) => None,
        };
        let spread = middle_time.and_then(move_usd);
        let total = resting.total_usd();
        // the order's own outcomes, from the cheapest (u = 0) to the dearest (u = 1)
        let as_maker = |u: f64| -> Option<f64> {
            let s = spread?;
            let (low, high) = (total + MAKER_P25 * s, total + MAKER_P75 * s);
            Some(if u <= 0.25 {
                low
            } else if u <= 0.5 {
                low + (total - low) * (u - 0.25) / 0.25
            } else {
                total + (high - total) * (u - 0.5) / 0.25
            })
        };
        // what is left is taken: the taker fee, at a price that has moved away
        let taken = takes.then(|| {
            let drift_bps = match (plan.take_adverse_bps, vol) {
                (Some(away), Some(v)) => away.min(TAKE_DRIFT * v * within.sqrt()),
                (Some(away), None) => away,
                (None, Some(v)) => TAKE_DRIFT * v * within.sqrt(),
                (None, None) => 0.0,
            };
            let side = if is_buy { 1.0 } else { -1.0 };
            let px = sweep_px * (1.0 + side * drift_bps / 10_000.0);
            estimate(is_buy, size, mid, px, Method::Taker, &rates)
        });
        // the quantile `v` of all outcomes: the maker fills are the cheaper ones
        let outcome = |v: f64| -> Option<(f64, bool)> {
            match (chance, taken) {
                (Some(c), Some(t)) if c < v => Some((t.total_usd(), true)),
                (Some(c), Some(t)) => as_maker(v / c).map(|usd| (usd.min(t.total_usd()), false)),
                (None, Some(_)) => None,
                (_, None) => as_maker(v).map(|usd| (usd, false)),
            }
        };
        let (usd, by_taking) = outcome(0.5).unwrap_or((total, false));
        let fees = match (by_taking, taken) {
            (true, Some(t)) => t.fees_usd(),
            _ => resting.fees_usd(),
        };
        Way {
            p25_usd: outcome(0.25).map(|(usd, _)| usd),
            p75_usd: outcome(0.75).map(|(usd, _)| usd),
            median_s: if by_taking { Some(within) } else { middle_time },
            chance,
            within_s: Some(within),
            ..way(WayKind::SmartMaker, usd, fees)
        }
    };

    // a Passive TWAP: the average price over its duration
    let duration = if positive(twap_s) { twap_s } else { 0.0 };
    let wander = move_usd(duration / 3.0).map(|m| QUARTILE * m);
    let parts = estimate(is_buy, size, mid, maker_px, Method::Algo, &rates);
    let parts_usd = parts.total_usd() + notional * passive_drift_bps(vol) / 10_000.0;
    let twap = Way {
        p25_usd: wander.map(|m| parts_usd - m),
        p75_usd: wander.map(|m| parts_usd + m),
        median_s: Some(duration),
        ..way(WayKind::Twap, parts_usd, parts.fees_usd())
    };

    let mut cheapest = taker;
    if smart_maker.usd < cheapest.usd {
        cheapest = smart_maker;
    }
    if deadline.is_none() && duration > 0.0 && twap.usd < cheapest.usd {
        cheapest = twap;
    }
    Some(Ways {
        taker,
        smart_maker,
        twap,
        cheapest: cheapest.way,
    })
}

#[cfg(test)]
#[path = "estimate_tests.rs"]
mod tests;
