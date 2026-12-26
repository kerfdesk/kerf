// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What the ticket says of a HIP-3 market before an order: whether its base market looks closed,
//! and how wide the spread is against what is usual for it.
//!
//! No trading calendar is built in, and Hyperliquid publishes no hours (a deployer's note on a
//! market names the contract, not its sessions). The oracle tells: with the base market open its
//! price is another one at almost every reading; with it closed the deployer's oracle rarely
//! moves, and the mark drifts away from it. Holidays need no table for the same reason.
//!
//! - [`OracleWatch`]: a reading every 5 s, the last five minutes kept. Moved in fewer than a
//!   third of them, and the mark 10 bps or more away: the base market looks closed. Not moved
//!   once in five minutes: the same, wherever the mark is.
//! - [`SpreadHistory`]: the median spread of each hour the desk watched the market, for seven
//!   days. "Usual" is the median of those hours, and says how many there are.

use serde::Serialize;
use std::collections::{BTreeMap, HashMap, VecDeque};

/// A reading is taken this often.
pub const SAMPLE_EVERY_MS: u64 = 5_000;
/// Steps between readings kept: five minutes.
const STEPS_KEPT: usize = 60;
/// Nothing is said on fewer steps than this: two minutes.
const STEPS_MIN: usize = 24;
/// With the base market open an oracle moves in more than this share of the steps.
const MOVING_SHARE: f64 = 1.0 / 3.0;
/// How far the mark is from a quiet oracle when the base market looks closed, bps.
const CLOSED_GAP_BPS: f64 = 10.0;

const HOUR_MS: u64 = 3_600_000;
/// The hours "usual" is taken over: seven days.
const HOURS_KEPT: u64 = 7 * 24;
/// The current hour counts from this many readings on: five minutes.
const HOUR_MIN_SAMPLES: usize = 60;
/// A spread this many times the usual one is called wide.
pub const WIDE_SPREAD: f64 = 3.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BaseMarket {
    /// too few readings yet
    Reading,
    /// the oracle moves as it does with the base market open
    Open,
    /// the oracle rarely moves, the mark stays by it: thin, or just closed
    Quiet,
    /// the oracle rarely moves and the mark left it, or it does not move at all
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct OracleView {
    pub base: BaseMarket,
    /// steps in which the oracle moved, of how many
    pub moved: usize,
    pub steps: usize,
    /// the mark against the oracle, bps
    pub gap_bps: Option<f64>,
}

/// How often the oracle of one market moves.
#[derive(Debug, Clone, Default)]
pub struct OracleWatch {
    last: Option<(u64, f64)>,
    moves: VecDeque<bool>,
}

impl OracleWatch {
    /// The oracle as it is now; called on every tick, read every 5 s. After a gap in the data
    /// (the market was not followed, the stream was down) the count starts over.
    pub fn on_oracle(&mut self, now: u64, oracle: f64) {
        if !(oracle > 0.0 && oracle.is_finite()) {
            return;
        }
        let Some((at, before)) = self.last else {
            self.last = Some((now, oracle));
            return;
        };
        let passed = now.saturating_sub(at);
        if passed < SAMPLE_EVERY_MS {
            return;
        }
        if passed > 4 * SAMPLE_EVERY_MS {
            self.moves.clear();
        } else {
            if self.moves.len() >= STEPS_KEPT {
                self.moves.pop_front();
            }
            self.moves.push_back(before != oracle);
        }
        self.last = Some((now, oracle));
    }

    pub fn view(&self, mark: Option<f64>) -> OracleView {
        let steps = self.moves.len();
        let moved = self.moves.iter().filter(|m| **m).count();
        let gap_bps = match (mark, self.last) {
            (Some(mark), Some((_, oracle))) if mark > 0.0 && mark.is_finite() => {
                Some((mark / oracle - 1.0) * 10_000.0)
            }
            _ => None,
        };
        let base = if steps < STEPS_MIN {
            BaseMarket::Reading
        } else if moved as f64 >= steps as f64 * MOVING_SHARE {
            BaseMarket::Open
        } else if gap_bps.is_some_and(|gap| gap.abs() >= CLOSED_GAP_BPS)
            || (moved == 0 && steps >= STEPS_KEPT)
        {
            BaseMarket::Closed
        } else {
            BaseMarket::Quiet
        };
        OracleView {
            base,
            moved,
            steps,
            gap_bps,
        }
    }
}

/// What the spread of a market usually is, bps, and how many hours that is taken from.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct UsualSpread {
    pub bps: f64,
    pub hours: usize,
}

#[derive(Debug, Clone, Default)]
struct Hour {
    hour: u64,
    last_ms: u64,
    samples: Vec<f64>,
}

/// The median spread by the hour: `coin -> hour since 1970 -> bps`.
pub type SpreadHours = HashMap<String, BTreeMap<u64, f64>>;

/// The spreads of the markets the desk watched, for seven days.
#[derive(Debug, Clone, Default)]
pub struct SpreadHistory {
    hours: SpreadHours,
    current: HashMap<String, Hour>,
    dirty: bool,
}

fn median(mut values: Vec<f64>) -> Option<f64> {
    values.sort_by(f64::total_cmp);
    values.get(values.len() / 2).copied()
}

fn usable(bps: f64) -> bool {
    bps.is_finite() && bps >= 0.0
}

impl SpreadHistory {
    pub fn new(mut hours: SpreadHours) -> Self {
        for kept in hours.values_mut() {
            kept.retain(|_, bps| usable(*bps));
        }
        SpreadHistory {
            hours,
            ..SpreadHistory::default()
        }
    }

    pub fn hours(&self) -> &SpreadHours {
        &self.hours
    }

    /// Whether an hour was closed since the last call: the file is due.
    pub fn take_dirty(&mut self) -> bool {
        std::mem::take(&mut self.dirty)
    }

    /// The spread as it is now; called on every tick, read every 5 s.
    pub fn on_spread(&mut self, coin: &str, now: u64, bps: f64) {
        if !usable(bps) {
            return;
        }
        let hour = now / HOUR_MS;
        let current = self.current.entry(coin.to_string()).or_default();
        if current.hour != hour {
            let done = std::mem::take(current);
            current.hour = hour;
            if done.samples.len() >= HOUR_MIN_SAMPLES {
                if let Some(bps) = median(done.samples) {
                    let kept = self.hours.entry(coin.to_string()).or_default();
                    kept.insert(done.hour, bps);
                    self.dirty = true;
                }
            }
            self.forget_old(hour);
            return self.on_spread(coin, now, bps);
        }
        if now < current.last_ms + SAMPLE_EVERY_MS {
            return;
        }
        current.last_ms = now;
        current.samples.push(bps);
    }

    fn forget_old(&mut self, hour: u64) {
        for kept in self.hours.values_mut() {
            kept.retain(|h, _| *h + HOURS_KEPT > hour && *h <= hour);
        }
        self.hours.retain(|_, kept| !kept.is_empty());
        self.current.retain(|_, c| c.hour + 1 >= hour);
    }

    /// `None` until the desk has watched the market for five minutes.
    pub fn usual(&self, coin: &str, now: u64) -> Option<UsualSpread> {
        let hour = now / HOUR_MS;
        let mut values: Vec<f64> = self
            .hours
            .get(coin)
            .into_iter()
            .flatten()
            .filter(|(h, _)| **h + HOURS_KEPT > hour && **h < hour)
            .map(|(_, bps)| *bps)
            .collect();
        if let Some(current) = self.current.get(coin) {
            if current.hour == hour && current.samples.len() >= HOUR_MIN_SAMPLES {
                values.extend(median(current.samples.clone()));
            }
        }
        let hours = values.len();
        median(values).map(|bps| UsualSpread { bps, hours })
    }
}

/// How many times the usual spread this one is, when it is wide enough to say so.
pub fn wide_by(now_bps: f64, usual: UsualSpread) -> Option<f64> {
    let times = now_bps / usual.bps;
    (usual.bps > 0.0 && times.is_finite() && times >= WIDE_SPREAD).then_some(times)
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: u64 = 1_800_000_000_000;

    fn watch(steps: u64, moves_every: u64) -> OracleWatch {
        let mut watch = OracleWatch::default();
        for i in 0..=steps {
            watch.on_oracle(T0 + i * 5_000, 100.0 + (i / moves_every) as f64 * 0.01);
            // the ticks between two readings are not readings
            watch.on_oracle(T0 + i * 5_000 + 250, 1.0);
        }
        watch
    }

    #[test]
    fn an_oracle_that_moves_is_an_open_base_market_and_a_still_one_with_a_gap_is_a_closed_one() {
        assert_eq!(watch(10, 1).view(Some(100.0)).base, BaseMarket::Reading);
        let open = watch(29, 1).view(Some(100.5));
        assert_eq!(
            (open.base, open.moved, open.steps),
            (BaseMarket::Open, 29, 29)
        );
        // a Korean share at night, as read on 2026-12-17: 3 moves in 29, the mark 19 bps away
        let night = watch(29, 10);
        let oracle = 100.02;
        assert_eq!(night.view(Some(oracle * 1.0019)).base, BaseMarket::Closed);
        assert_eq!(night.view(Some(oracle)).base, BaseMarket::Quiet);
        // not one move in five minutes
        assert_eq!(watch(59, 1_000).view(Some(100.0)).base, BaseMarket::Quiet);
        assert_eq!(watch(60, 1_000).view(Some(100.0)).base, BaseMarket::Closed);
    }

    #[test]
    fn a_gap_in_the_data_is_not_a_still_oracle() {
        let mut watch = watch(60, 1_000);
        watch.on_oracle(T0 + 3_600_000, 100.0);
        assert_eq!(watch.view(Some(100.0)).base, BaseMarket::Reading);
        watch.on_oracle(T0 + 3_605_000, f64::NAN);
        assert_eq!(watch.view(None).gap_bps, None);
    }

    #[test]
    fn the_usual_spread_is_the_median_hour_of_seven_days_and_says_how_many_there_are() {
        let mut history = SpreadHistory::default();
        let start = T0 / HOUR_MS * HOUR_MS;
        let fill = |history: &mut SpreadHistory, hour: u64, minutes: u64, bps: f64| {
            for i in 0..minutes * 12 {
                history.on_spread("xyz:A", start + hour * HOUR_MS + i * 5_000, bps);
            }
        };
        fill(&mut history, 0, 4, 2.0);
        assert_eq!(
            history.usual("xyz:A", start + 240_000),
            None,
            "four minutes"
        );
        fill(&mut history, 0, 60, 2.0);
        fill(&mut history, 1, 60, 3.0);
        assert!(history.take_dirty());
        fill(&mut history, 2, 10, 12.0);
        let now = start + 2 * HOUR_MS + 600_000;
        let usual = history.usual("xyz:A", now).unwrap();
        assert_eq!((usual.bps, usual.hours), (3.0, 3));
        assert_eq!(wide_by(12.0, usual), Some(4.0));
        assert_eq!(wide_by(8.9, usual), None);
        // kept over a restart, and gone after seven days
        let again = SpreadHistory::new(history.hours().clone());
        assert_eq!(again.usual("xyz:A", now).unwrap().hours, 2);
        assert_eq!(again.usual("xyz:A", now + 8 * 24 * HOUR_MS), None);
        assert_eq!(wide_by(1.0, UsualSpread { bps: 0.0, hours: 1 }), None);
    }
}
