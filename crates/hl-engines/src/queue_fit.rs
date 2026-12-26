// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The queue model, fitted again on the desk's own orders.
//!
//! The numbers of [`Model::FITTED`] come from recorded tapes: a few markets, a few days, orders
//! of the lab's size on the lab's line. A desk has its own markets, sizes and latency, and a
//! market does not stay what it was. So every Smart Maker order of the desk leaves a [`Sample`]
//! in the journal - what the model read when the order came to rest, and how the order went -
//! and the model the desk works with is the tapes' one, corrected by those samples ([`refit`]).
//!
//! What is fitted is a shift and a scale of the tapes' own curve:
//! `logit(p) = shift + scale * logit(p_tapes)`. Two numbers, not four: a desk's orders almost all
//! rest at the best price, which says nothing of how the chance falls behind it, and a few dozen
//! orders cannot carry four numbers. The shape stays the tapes'; whether the desk's orders fill
//! more or less often than the curve says, and whether the curve is too sure of itself, is the
//! desk's own. The corrected curve is a [`Model`] again (`a' = shift + scale * a`, the slopes
//! times `scale`), so everything that reads a model reads this one unchanged.
//!
//! The tapes keep a say, as [`TAPES_WORTH_ORDERS`] orders that went exactly as the tapes' curve
//! says: with no orders of its own the desk has the tapes' model to the digit, with thirty it is
//! half-way, with hundreds it is its own. There is no threshold to cross and no number to set by
//! hand; samples older than [`SAMPLE_AGE_MS`] are dropped, so the fit follows the market.
//!
//! An order counts for a horizon when its fate within it is known ([`Sample::outcome`]): it was
//! filled in full as a maker by then, or it was still working as a maker when the horizon passed.
//! An order canceled or sent to take before that says nothing of what would have been.

use crate::queue_model::{no_trade_cap, Model, HORIZONS_S};
use serde::{Deserialize, Serialize};

/// The tapes' curve counts for this many orders of the desk.
pub const TAPES_WORTH_ORDERS: f64 = 30.0;
/// The most samples a fit reads: the newest.
pub const SAMPLES_MAX: usize = 2_000;
/// A sample older than this is not read: thirty days.
pub const SAMPLE_AGE_MS: u64 = 30 * 86_400_000;
/// The correction stays within these, whatever the samples say.
const SHIFT_MAX: f64 = 4.0;
const SCALE_RANGE: (f64, f64) = (0.2, 5.0);

/// One Smart Maker order as the queue model saw it when its first order came to rest, and how
/// it went.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Sample {
    /// the expected time through the queue then, in seconds
    pub expected_s: f64,
    /// how far behind the best price of its side it rested, bps
    #[serde(default)]
    pub behind_bps: f64,
    /// how much the mid moved in a second then, bps
    #[serde(default)]
    pub vol_bps: Option<f64>,
    /// moments a second at which anything traded against its side
    #[serde(default)]
    pub event_rate: Option<f64>,
    /// the chances of a complete fill the desk showed then, for [`HORIZONS_S`]
    pub said: [f64; 3],
    /// seconds from the forecast to the complete fill as a maker (`None`: not filled that way)
    #[serde(default)]
    pub filled_s: Option<f64>,
    /// seconds from the forecast the order worked as a maker: to its fill, to the moment it
    /// began to take, to its cancel or its end
    pub worked_s: f64,
}

impl Sample {
    /// Whether the order was filled in full as a maker within `horizon_s`; `None` when it was
    /// taken off before the horizon passed, which leaves the question open.
    pub fn outcome(&self, horizon_s: f64) -> Option<bool> {
        if self.filled_s.is_some_and(|t| t <= horizon_s) {
            Some(true)
        } else if self.worked_s >= horizon_s {
            Some(false)
        } else {
            None
        }
    }

    fn sound(&self) -> bool {
        self.expected_s.is_finite()
            && self.expected_s >= 0.0
            && self.worked_s.is_finite()
            && self.said.iter().all(|p| p.is_finite())
    }
}

/// The forecasts of one horizon against what happened, in ten buckets of the forecast.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Calibration {
    pub horizon_s: u32,
    /// orders with a forecast
    pub forecasts: u32,
    pub buckets: Vec<CalibrationBucket>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct CalibrationBucket {
    /// the bucket holds forecasts from `from` up to `to`
    pub from: f64,
    pub to: f64,
    pub orders: u32,
    /// the mean forecast of the bucket's orders
    pub forecast: Option<f64>,
    /// the share of them that was filled in full, as a maker, within the horizon
    pub filled: Option<f64>,
}

/// The calibration of one horizon from (the chance said, whether it came true), order by order.
pub fn calibration(horizon_s: u32, points: impl IntoIterator<Item = (f64, bool)>) -> Calibration {
    let mut buckets: Vec<(u32, f64, u32)> = vec![(0, 0.0, 0); 10];
    let mut forecasts = 0;
    for (chance, hit) in points {
        if !chance.is_finite() {
            continue;
        }
        forecasts += 1;
        let bucket = ((chance.clamp(0.0, 1.0) * 10.0).floor() as usize).min(9);
        buckets[bucket].0 += 1;
        buckets[bucket].1 += chance;
        buckets[bucket].2 += u32::from(hit);
    }
    Calibration {
        horizon_s,
        forecasts,
        buckets: buckets
            .into_iter()
            .enumerate()
            .map(|(i, (n, sum, hits))| CalibrationBucket {
                from: i as f64 / 10.0,
                to: (i + 1) as f64 / 10.0,
                orders: n,
                forecast: (n > 0).then(|| sum / f64::from(n)),
                filled: (n > 0).then(|| f64::from(hits) / f64::from(n)),
            })
            .collect(),
    }
}

/// What the desk said of its own orders against what happened, for each of [`HORIZONS_S`]: the
/// chart of the Review page. Orders whose fate within a horizon is not known are left out of it.
pub fn said_against_done(samples: &[Sample]) -> Vec<Calibration> {
    HORIZONS_S
        .iter()
        .enumerate()
        .map(|(i, horizon)| {
            calibration(
                *horizon,
                samples
                    .iter()
                    .filter(|s| s.sound())
                    .filter_map(|s| s.outcome(f64::from(*horizon)).map(|hit| (s.said[i], hit))),
            )
        })
        .collect()
}

/// The model a desk works with, and what it was fitted on.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Fit {
    pub model: Model,
    /// orders of the desk the fit read
    pub orders: u32,
    /// outcomes it read: an order gives one for every horizon it lived through
    pub outcomes: u32,
    /// `logit(p) = shift + scale * logit(p of the tapes' model)`; 0 and 1 are the tapes' model
    pub shift: f64,
    pub scale: f64,
    /// how much of the say the desk's own orders have, 0 to 1
    pub own_share: f64,
}

impl Fit {
    /// The tapes' model, untouched.
    pub fn tapes(base: &Model) -> Fit {
        Fit {
            model: *base,
            orders: 0,
            outcomes: 0,
            shift: 0.0,
            scale: 1.0,
            own_share: 0.0,
        }
    }
}

fn sigmoid(z: f64) -> f64 {
    1.0 / (1.0 + (-z).exp())
}

/// `base`, corrected by the desk's own orders (the module's head has the method). The newest
/// [`SAMPLES_MAX`] samples are read; with none, or when the samples cannot be fitted, the answer
/// is `base` itself.
pub fn refit(base: &Model, samples: &[Sample]) -> Fit {
    let from = samples.len().saturating_sub(SAMPLES_MAX);
    // (the tapes' logit, the tapes' chance, whether the order was filled)
    let mut rows: Vec<(f64, f64, f64)> = Vec::new();
    let mut orders = 0u32;
    for sample in samples[from..].iter().filter(|s| s.sound()) {
        let before = rows.len();
        for horizon in HORIZONS_S {
            let horizon = f64::from(horizon);
            let Some(hit) = sample.outcome(horizon) else {
                continue;
            };
            let Some(z) = base.logit(
                horizon,
                sample.expected_s,
                sample.behind_bps,
                sample.vol_bps,
            ) else {
                continue;
            };
            let chance = sigmoid(z);
            // where a minute can pass without a trade the chance shown is the cap, not the
            // curve: such an outcome says nothing of the curve
            if no_trade_cap(sample.event_rate, horizon) < chance {
                continue;
            }
            rows.push((z, chance, f64::from(u8::from(hit))));
        }
        orders += u32::from(rows.len() > before);
    }
    if orders == 0 {
        return Fit::tapes(base);
    }
    // the tapes' say: every row once more with the tapes' own chance as its outcome, all of
    // them together worth TAPES_WORTH_ORDERS orders
    let prior = TAPES_WORTH_ORDERS / f64::from(orders);
    let loss = |shift: f64, scale: f64| -> f64 {
        rows.iter()
            .map(|(z, chance, hit)| {
                let p = sigmoid(shift + scale * z).clamp(1e-12, 1.0 - 1e-12);
                let cross = |target: f64| -(target * p.ln() + (1.0 - target) * (1.0 - p).ln());
                cross(*hit) + prior * cross(*chance)
            })
            .sum()
    };
    let (mut shift, mut scale) = (0.0f64, 1.0f64);
    let mut at = loss(shift, scale);
    for _ in 0..60 {
        // Newton's step on a convex loss of two numbers
        let (mut g0, mut g1, mut h00, mut h01, mut h11) = (0.0, 0.0, 0.0, 0.0, 0.0);
        for (z, chance, hit) in &rows {
            let p = sigmoid(shift + scale * z);
            let pull = (p - hit) + prior * (p - chance);
            let weight = (1.0 + prior) * p * (1.0 - p);
            g0 += pull;
            g1 += pull * z;
            h00 += weight;
            h01 += weight * z;
            h11 += weight * z * z;
        }
        let det = h00 * h11 - h01 * h01;
        if !(det.is_finite() && det > 1e-12) {
            break;
        }
        let (d0, d1) = ((h11 * g0 - h01 * g1) / det, (h00 * g1 - h01 * g0) / det);
        // halve the step until the loss falls (it does at once near the minimum)
        let mut step = 1.0;
        let mut moved = false;
        while step > 1e-4 {
            let next = (
                (shift - step * d0).clamp(-SHIFT_MAX, SHIFT_MAX),
                (scale - step * d1).clamp(SCALE_RANGE.0, SCALE_RANGE.1),
            );
            let there = loss(next.0, next.1);
            if there.is_finite() && there < at {
                let gain = at - there;
                (shift, scale, at) = (next.0, next.1, there);
                moved = gain > 1e-10;
                break;
            }
            step /= 2.0;
        }
        if !moved {
            break;
        }
    }
    if !(shift.is_finite() && scale.is_finite()) {
        return Fit::tapes(base);
    }
    Fit {
        model: Model {
            a: shift + scale * base.a,
            bh: scale * base.bh,
            be: scale * base.be,
            bd: scale * base.bd,
        },
        orders,
        outcomes: rows.len() as u32,
        shift,
        scale,
        own_share: f64::from(orders) / (f64::from(orders) + TAPES_WORTH_ORDERS),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queue_model::capped_chance;

    /// A generator of numbers between 0 and 1 that gives the same row at every run.
    struct Dice(u64);
    impl Dice {
        fn roll(&mut self) -> f64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            (self.0 >> 11) as f64 / (1u64 << 53) as f64
        }
    }

    /// Orders of a desk whose fills really follow `truth`, forecast by `said`: each rests for
    /// two minutes unless it fills, on a busy market (the cap does not bind).
    fn orders(truth: &Model, said: &Model, n: usize, seed: u64) -> Vec<Sample> {
        let mut dice = Dice(seed);
        (0..n)
            .map(|_| {
                let expected_s = (dice.roll() * 6.0 - 2.0).exp(); // 0.14 s to 55 s
                let u = dice.roll();
                // the time of the fill, drawn from the truth's own curve
                let filled_s = (1..=120)
                    .map(f64::from)
                    .find(|t| truth.chance(*t, expected_s, 0.0, Some(0.7)) >= u);
                Sample {
                    expected_s,
                    behind_bps: 0.0,
                    vol_bps: Some(0.7),
                    event_rate: Some(5.0),
                    said: HORIZONS_S.map(|h| {
                        capped_chance(said, f64::from(h), expected_s, 0.0, Some(0.7), Some(5.0))
                    }),
                    filled_s,
                    worked_s: filled_s.unwrap_or(120.0),
                }
            })
            .collect()
    }

    /// How far the forecasts of `model` stand from what happened, over the buckets of the 30 s
    /// horizon, weighted by their orders.
    fn miss(model: &Model, samples: &[Sample]) -> f64 {
        let cal = calibration(
            30,
            samples.iter().filter_map(|s| {
                s.outcome(30.0)
                    .map(|hit| (model.chance(30.0, s.expected_s, 0.0, s.vol_bps), hit))
            }),
        );
        cal.buckets
            .iter()
            .filter_map(|b| Some((b.forecast? - b.filled?).abs() * f64::from(b.orders)))
            .sum::<f64>()
            / f64::from(cal.forecasts)
    }

    #[test]
    fn an_order_counts_for_the_horizons_its_fate_is_known_within() {
        let sample = |filled_s: Option<f64>, worked_s: f64| Sample {
            expected_s: 3.0,
            behind_bps: 0.0,
            vol_bps: None,
            event_rate: None,
            said: [0.4, 0.7, 0.85],
            filled_s,
            worked_s,
        };
        // filled after 12 s: not within 10, within 30 and 60
        let filled = sample(Some(12.0), 12.0);
        assert_eq!(
            HORIZONS_S.map(|h| filled.outcome(f64::from(h))),
            [Some(false), Some(true), Some(true)]
        );
        // canceled (or sent to take) after 15 s with nothing filled: 10 s is known, the rest is not
        let pulled = sample(None, 15.0);
        assert_eq!(
            HORIZONS_S.map(|h| pulled.outcome(f64::from(h))),
            [Some(false), None, None]
        );
        // it rested a minute and a half for nothing
        let stood = sample(None, 90.0);
        assert_eq!(
            HORIZONS_S.map(|h| stood.outcome(f64::from(h))),
            [Some(false); 3]
        );
        // the chart leaves the open questions out
        let chart = said_against_done(&[filled, pulled, stood]);
        assert_eq!(
            chart.iter().map(|c| c.forecasts).collect::<Vec<_>>(),
            [3, 2, 2]
        );
        assert_eq!(chart[1].buckets[7].orders, 2);
        assert_eq!(chart[1].buckets[7].filled, Some(0.5));
    }

    /// How far the chances of two models stand apart, at most, over the orders a desk meets:
    /// expected times from a fifth of a second to a minute, the three horizons.
    fn apart(one: &Model, other: &Model) -> f64 {
        let mut most = 0.0f64;
        for step in 0..=24 {
            let expected_s = (f64::from(step) / 24.0 * 5.7 - 1.6).exp();
            for horizon in HORIZONS_S {
                let at = |m: &Model| m.chance(f64::from(horizon), expected_s, 0.0, Some(0.7));
                most = most.max((at(one) - at(other)).abs());
            }
        }
        most
    }

    #[test]
    fn without_orders_of_its_own_a_desk_has_the_tapes_model_to_the_digit() {
        let base = Model::FITTED;
        assert_eq!(refit(&base, &[]), Fit::tapes(&base));
        // orders that went as the tapes say leave its chances where they were (the two numbers
        // of the correction lean against each other, so it is the chances that are compared)
        let same = orders(&base, &base, 1_500, 7);
        let fit = refit(&base, &same);
        assert!(apart(&fit.model, &base) < 0.04, "{fit:?}");
        // orders whose fate is never known are no orders
        let open: Vec<Sample> = same
            .iter()
            .map(|s| Sample {
                filled_s: None,
                worked_s: 2.0,
                ..*s
            })
            .collect();
        assert_eq!(refit(&base, &open), Fit::tapes(&base));
        // nor does a sample that is not a number break the fit
        let broken = Sample {
            expected_s: f64::NAN,
            ..same[0]
        };
        assert_eq!(refit(&base, &[broken]), Fit::tapes(&base));
    }

    #[test]
    fn the_fit_moves_to_the_desks_own_orders_as_they_come() {
        let base = Model::FITTED;
        // this desk's orders fill far less often than the tapes say, and the curve is steeper
        let (shift, scale) = (-2.5, 1.2);
        let truth = Model {
            a: shift + scale * base.a,
            bh: scale * base.bh,
            be: scale * base.be,
            bd: scale * base.bd,
        };
        let whole = apart(&base, &truth);
        assert!(whole > 0.15, "{whole}");
        let fresh = orders(&truth, &base, 3_000, 99);
        for (n, share) in [(10, 0.25), (30, 0.5), (300, 0.909), (2_000, 0.985)] {
            let fit = refit(&base, &orders(&truth, &base, n, 3));
            assert!((fit.own_share - share).abs() < 0.001, "{n}: {fit:?}");
            assert_eq!(fit.orders, n as u32);
            let (from_tapes, to_truth) = (apart(&fit.model, &base), apart(&fit.model, &truth));
            if n == 10 {
                // ten orders against the tapes' thirty: the model has moved little
                assert!(from_tapes < whole * 0.6, "{from_tapes} of {whole}: {fit:?}");
            }
            if n == 300 {
                assert!(to_truth < whole * 0.5, "{to_truth} of {whole}: {fit:?}");
            }
            if n == 2_000 {
                assert!(to_truth < 0.05, "{to_truth}: {fit:?}");
                // and on orders it has not seen its forecasts stand nearer what happens
                let (before, after) = (miss(&base, &fresh), miss(&fit.model, &fresh));
                assert!(after < before / 2.0, "{before} -> {after}");
                assert!(after < 0.04, "{after}");
            }
        }
    }

    #[test]
    fn the_fit_reads_the_newest_orders_and_stays_within_its_bounds() {
        let base = Model::FITTED;
        // every order filled at once, thousands of them: the correction stops at its bounds
        let always: Vec<Sample> = orders(&base, &base, 3_000, 5)
            .into_iter()
            .map(|s| Sample {
                filled_s: Some(0.5),
                worked_s: 0.5,
                ..s
            })
            .collect();
        let fit = refit(&base, &always);
        assert_eq!(fit.orders as usize, SAMPLES_MAX);
        assert!(fit.shift <= SHIFT_MAX && fit.scale >= SCALE_RANGE.0 && fit.scale <= SCALE_RANGE.1);
        assert!(fit.model.chance(30.0, 5.0, 0.0, Some(0.7)) > 0.9);
        // an outcome under the no-trade cap says nothing of the curve
        let quiet: Vec<Sample> = always
            .iter()
            .map(|s| Sample {
                event_rate: Some(0.0001),
                ..*s
            })
            .collect();
        assert_eq!(refit(&base, &quiet), Fit::tapes(&base));
    }
}
