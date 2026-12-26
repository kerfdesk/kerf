// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Statistics of two markets traded as a pair, from their candle closes: the price ratio, the
//! hedge ratio (beta), the correlation of their returns, the spread the pair holds, its z-score,
//! and how fast that spread has gone back to its mean.
//!
//! A pair holding $1 of leg A against $h of leg B moves, to first order, with
//! `ln(a) - h ln(b)`: that is its spread, and its z-score says how far the pair stands from its
//! mean in units of its own spread. `h` is 1 for a dollar-neutral pair and beta for a
//! beta-hedged one. Beta is the least-squares slope of leg A's log returns on leg B's,
//! `cov(ra, rb) / var(rb)`: the dollars of leg B that offset the moves of $1 of leg A. The
//! half-life fits the spread's deviation from its mean as an AR(1), `x(t) = phi x(t-1) + e`, and
//! is `ln(0.5) / ln(phi)` bars when `0 < phi < 1`; a spread that does not revert has none.

use serde::{Deserialize, Serialize};
use std::cmp::Ordering;

/// How leg B is sized against leg A.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PairHedge {
    /// leg B = beta x leg A
    #[default]
    Beta,
    /// equal notionals
    DollarNeutral,
}

/// Fewer common closes than this say nothing about a spread.
pub const MIN_POINTS: usize = 30;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PairStats {
    /// closes both legs have
    pub points: usize,
    pub from_ms: u64,
    pub to_ms: u64,
    /// last close of A over last close of B
    pub ratio: f64,
    /// geometric mean of the ratio over the window
    pub ratio_mean: f64,
    pub beta: f64,
    pub correlation: f64,
    /// the hedge the spread is built with: 1 (dollar-neutral), the beta given, or the estimate
    pub hedge: f64,
    pub spread_mean: f64,
    pub spread_std: f64,
    /// z-score of the last common close
    pub z: f64,
    /// bars for half of a gap to the mean to close, when the spread reverts
    pub half_life_bars: Option<f64>,
}

/// The closes both legs have at the same time, as `(t, a, b)`. Both inputs are in time order;
/// a close that is not a positive finite price is left out.
fn align(a: &[(u64, f64)], b: &[(u64, f64)]) -> Vec<(u64, f64, f64)> {
    let good = |px: f64| px.is_finite() && px > 0.0;
    let mut out = Vec::with_capacity(a.len().min(b.len()));
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        match a[i].0.cmp(&b[j].0) {
            Ordering::Less => i += 1,
            Ordering::Greater => j += 1,
            Ordering::Equal => {
                if good(a[i].1) && good(b[j].1) {
                    out.push((a[i].0, a[i].1, b[j].1));
                }
                i += 1;
                j += 1;
            }
        }
    }
    out
}

fn mean(values: &[f64]) -> f64 {
    values.iter().sum::<f64>() / values.len() as f64
}

/// Statistics of the pair from the closes of both legs (`(open time, close)`, time order).
/// `hedge`: the `h` of the spread; `None` builds it with the estimated beta.
pub fn pair_stats(
    a: &[(u64, f64)],
    b: &[(u64, f64)],
    hedge: Option<f64>,
) -> Result<PairStats, String> {
    let points = align(a, b);
    let n = points.len();
    if n < MIN_POINTS {
        return Err(format!(
            "{n} candles of the two markets line up, at least {MIN_POINTS} are needed"
        ));
    }
    let la: Vec<f64> = points.iter().map(|p| p.1.ln()).collect();
    let lb: Vec<f64> = points.iter().map(|p| p.2.ln()).collect();
    let ra: Vec<f64> = la.windows(2).map(|w| w[1] - w[0]).collect();
    let rb: Vec<f64> = lb.windows(2).map(|w| w[1] - w[0]).collect();
    let (ma, mb) = (mean(&ra), mean(&rb));
    let dof = (ra.len() - 1) as f64;
    let cov = ra
        .iter()
        .zip(&rb)
        .map(|(x, y)| (x - ma) * (y - mb))
        .sum::<f64>()
        / dof;
    let var_a = ra.iter().map(|x| (x - ma).powi(2)).sum::<f64>() / dof;
    let var_b = rb.iter().map(|y| (y - mb).powi(2)).sum::<f64>() / dof;
    if !(var_b > 0.0) || !(var_a > 0.0) {
        return Err("one of the markets did not move over the window: no hedge ratio".into());
    }
    let beta = cov / var_b;
    let correlation = (cov / (var_a * var_b).sqrt()).clamp(-1.0, 1.0);
    let h = hedge.unwrap_or(beta);
    if !h.is_finite() {
        return Err("the hedge ratio is not a number".into());
    }
    let spread: Vec<f64> = la.iter().zip(&lb).map(|(x, y)| x - h * y).collect();
    let spread_mean = mean(&spread);
    let spread_std = (spread
        .iter()
        .map(|s| (s - spread_mean).powi(2))
        .sum::<f64>()
        / (n - 1) as f64)
        .sqrt();
    if !(spread_std > 0.0) {
        return Err("the spread did not move over the window".into());
    }
    let last = spread[n - 1];
    let deviation: Vec<f64> = spread.iter().map(|s| s - spread_mean).collect();
    let lagged = deviation[..n - 1].iter().map(|x| x * x).sum::<f64>();
    let phi = deviation.windows(2).map(|w| w[0] * w[1]).sum::<f64>() / lagged;
    let half_life_bars = (phi > 0.0 && phi < 1.0).then(|| 0.5f64.ln() / phi.ln());
    let ratio_log_mean = mean(&la.iter().zip(&lb).map(|(x, y)| x - y).collect::<Vec<f64>>());
    Ok(PairStats {
        points: n,
        from_ms: points[0].0,
        to_ms: points[n - 1].0,
        ratio: points[n - 1].1 / points[n - 1].2,
        ratio_mean: ratio_log_mean.exp(),
        beta,
        correlation,
        hedge: h,
        spread_mean,
        spread_std,
        z: (last - spread_mean) / spread_std,
        half_life_bars,
    })
}

impl PairStats {
    /// The z-score of the spread at these prices, against the window's mean and spread.
    pub fn z_at(&self, mid_a: f64, mid_b: f64) -> Option<f64> {
        (mid_a > 0.0 && mid_b > 0.0 && mid_a.is_finite() && mid_b.is_finite())
            .then(|| (mid_a.ln() - self.hedge * mid_b.ln() - self.spread_mean) / self.spread_std)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A deterministic stream of numbers in (-0.5, 0.5).
    struct Noise(u64);

    impl Noise {
        fn next(&mut self) -> f64 {
            self.0 = self
                .0
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1);
            ((self.0 >> 11) as f64 / (1u64 << 53) as f64) - 0.5
        }
    }

    const HOUR: u64 = 3_600_000;

    /// `(open time, close)` of one market.
    type Closes = Vec<(u64, f64)>;

    /// Leg B a random walk; leg A moves `beta` times B's log returns plus a spread that reverts
    /// with `phi` per bar.
    fn series(n: usize, beta: f64, phi: f64, seed: u64) -> (Closes, Closes) {
        let mut noise = Noise(seed);
        let (mut lb, mut x) = (100f64.ln(), 0.0);
        let mut a = Vec::new();
        let mut b = Vec::new();
        for i in 0..n {
            lb += noise.next() * 0.02;
            x = phi * x + noise.next() * 0.004;
            let la = 3.0 + beta * lb + x;
            let t = i as u64 * HOUR;
            a.push((t, la.exp()));
            b.push((t, lb.exp()));
        }
        (a, b)
    }

    #[test]
    fn beta_and_correlation_from_the_returns() {
        let (a, b) = series(360, 1.5, 0.9, 7);
        let stats = pair_stats(&a, &b, None).unwrap();
        assert_eq!(stats.points, 360);
        assert!((stats.beta - 1.5).abs() < 0.08, "{stats:?}");
        assert!(stats.correlation > 0.9, "{stats:?}");
        assert_eq!(stats.hedge, stats.beta);
        assert_eq!((stats.from_ms, stats.to_ms), (0, 359 * HOUR));
        let last_a = a.last().unwrap().1;
        let last_b = b.last().unwrap().1;
        assert!((stats.ratio - last_a / last_b).abs() < 1e-12);
        assert!(stats.ratio_mean > 0.0);
    }

    #[test]
    fn z_score_measures_the_last_close_against_the_window() {
        let (a, b) = series(200, 1.0, 0.8, 11);
        let stats = pair_stats(&a, &b, Some(1.0)).unwrap();
        let (last_a, last_b) = (a.last().unwrap().1, b.last().unwrap().1);
        assert!((stats.z_at(last_a, last_b).unwrap() - stats.z).abs() < 1e-9);
        // leg A two spreads higher than the mean at B's last price
        let up = (stats.spread_mean + 2.0 * stats.spread_std + last_b.ln()).exp();
        assert!((stats.z_at(up, last_b).unwrap() - 2.0).abs() < 1e-9);
        assert_eq!(stats.z_at(0.0, last_b), None);
        // by hand: the mean and the sample spread of ln(a) - ln(b)
        let s: Vec<f64> = a.iter().zip(&b).map(|(x, y)| x.1.ln() - y.1.ln()).collect();
        let m = s.iter().sum::<f64>() / s.len() as f64;
        let sd = (s.iter().map(|v| (v - m).powi(2)).sum::<f64>() / (s.len() - 1) as f64).sqrt();
        assert!((stats.spread_mean - m).abs() < 1e-12 && (stats.spread_std - sd).abs() < 1e-12);
        assert!((stats.z - (s[s.len() - 1] - m) / sd).abs() < 1e-9);
    }

    #[test]
    fn half_life_of_a_reverting_spread() {
        // phi 0.9: ln(0.5)/ln(0.9) = 6.58 bars
        let (a, b) = series(360, 1.0, 0.9, 3);
        let stats = pair_stats(&a, &b, Some(1.0)).unwrap();
        let hl = stats.half_life_bars.expect("it reverts");
        assert!((4.0..10.0).contains(&hl), "{hl}");
        // a spread that wanders off has no half-life
        let (a, b) = series(360, 1.0, 1.0, 3);
        let stats = pair_stats(&a, &b, Some(1.0)).unwrap();
        assert!(
            stats.half_life_bars.is_none_or(|hl| hl > 30.0),
            "{:?}",
            stats.half_life_bars
        );
    }

    #[test]
    fn only_common_closes_count() {
        let (a, b) = series(60, 1.0, 0.8, 5);
        // B misses every third close, A has a bad price at one of them
        let b_gappy: Vec<(u64, f64)> = b
            .iter()
            .enumerate()
            .filter(|(i, _)| i % 3 != 0)
            .map(|(_, p)| *p)
            .collect();
        let mut a_bad = a.clone();
        a_bad[1].1 = f64::NAN;
        let stats = pair_stats(&a_bad, &b_gappy, None).unwrap();
        assert_eq!(stats.points, 39);
        let error = pair_stats(&a[..20], &b[..20], None).unwrap_err();
        assert!(error.contains("at least 30"), "{error}");
        let flat: Vec<(u64, f64)> = b.iter().map(|(t, _)| (*t, 5.0)).collect();
        assert!(pair_stats(&a, &flat, None).is_err());
    }
}
