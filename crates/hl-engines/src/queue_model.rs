// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Where a resting order stands in the queue at its price, and how likely it is to be filled
//! within 10, 30 and 60 seconds.
//!
//! Pure: no clock, no network, no randomness. The same events give the same numbers.
//!
//! Three parts:
//!
//! * [`FlowMeter`] reads a market's tape - public prints and the best level of each side - and
//!   keeps two speeds for each side: how fast takers trade against it (size per second), and
//!   what share of its best level is canceled per second. The cancels are read from the level:
//!   size that left it between two snapshots without a print at its price.
//! * [`QueuePos`] follows one resting order: the size ahead of it when it was posted, less the
//!   prints at its price, less the share of the cancels that stood ahead of it (in proportion to
//!   the size ahead and behind, the estimate an L2 book allows).
//! * [`forecast`] turns the size ahead and the two speeds into a time to the front of the queue
//!   and the chance of a complete fill within each horizon. The shape of that chance is
//!   [`Model`]: four numbers fitted on recorded tapes in the L2 Replay Lab - how the chance
//!   grows with the horizon, falls with the expected time, and falls with the distance of an
//!   order that rests behind the best price, measured in the moves the mid makes in a second.
//!
//! What it does not claim: an L2 book holds no order-by-order data, so the place in the queue is
//! an estimate, and a forecast is a frequency over many orders, never a promise for one.

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

/// The horizons of a forecast, in seconds.
pub const HORIZONS_S: [u32; 3] = [10, 30, 60];
/// The speeds are measured over this much of the tape (less while the meter is young).
pub const FLOW_WINDOW_MS: u64 = 60_000;
/// A meter younger than this has seen too little to forecast from.
pub const FLOW_WARMUP_MS: u64 = 5_000;
/// The stretch a burst of trades is read over.
pub const BURST_MS: u64 = 1_000;
/// Prints and cancel readings are kept as sums over stretches of this length: a meter holds at
/// most a window of them per side whatever the market does (a tape of thousands of prints a
/// minute costs it no more memory than a quiet one).
const SLOT_MS: u64 = 100;
/// The mid is sampled this often for the drift.
const MID_STEP_MS: u64 = 250;
/// The drift is measured over this much of the tape.
pub const DRIFT_WINDOW_MS: u64 = 30_000;

/// An expected time shorter than this counts as this: the tape is not read finer.
const EXPECTED_MIN_S: f64 = 0.05;
/// The distance of an order behind the best price counts for at most this many moves of the mid
/// (and for this many when the mid has not been seen to move at all).
const REACH_MAX: f64 = 50.0;
/// The median time to a fill is looked for up to here.
const MEDIAN_MAX_S: f64 = 3_600.0;

/// The shape of the chance of a fill:
/// `p = 1 / (1 + exp(-(a + bh * ln(horizon) - be * ln(expected) - bd * ln(1 + reach))))`, where
/// `reach` is how far behind the best price the order rests, in the moves the mid makes in a
/// second (`behind_bps / vol_bps`; 0 for an order at the best price or in front of it). Of the
/// shapes tried on the tapes this one held best on a market it was not fitted on (see
/// `docs/features.md`, "Queue model").
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Model {
    pub a: f64,
    /// how fast the chance grows with the horizon
    pub bh: f64,
    /// how fast it falls with the expected time through the queue
    pub be: f64,
    /// how fast it falls with the distance behind the best price
    pub bd: f64,
}

impl Model {
    /// The fit on the tapes of 2026-12-14/15 (BTC, ETH, HYPE, xyz:SP500).
    pub const FITTED: Model = Model {
        a: -0.08,
        bh: 1.22,
        be: 0.22,
        bd: 3.78,
    };

    /// The chance of a complete fill within `horizon_s` for an order with `expected_s` through
    /// the queue that rests `behind_bps` behind the best price of its side, on a market whose
    /// mid moves `vol_bps` in a second.
    pub fn chance(
        &self,
        horizon_s: f64,
        expected_s: f64,
        behind_bps: f64,
        vol_bps: Option<f64>,
    ) -> f64 {
        match self.logit(horizon_s, expected_s, behind_bps, vol_bps) {
            Some(z) => 1.0 / (1.0 + (-z).exp()),
            None => 0.0, // nobody trades
        }
    }

    /// The curve before its last step: `chance = 1 / (1 + exp(-logit))`. `None` where there is
    /// no chance to speak of (no horizon, nobody trades).
    pub fn logit(
        &self,
        horizon_s: f64,
        expected_s: f64,
        behind_bps: f64,
        vol_bps: Option<f64>,
    ) -> Option<f64> {
        if !(horizon_s > 0.0) || !expected_s.is_finite() {
            return None;
        }
        let expected = expected_s.max(EXPECTED_MIN_S);
        let reach = if behind_bps > 0.0 {
            match vol_bps {
                Some(vol) if vol > 0.0 => (behind_bps / vol).min(REACH_MAX),
                _ => REACH_MAX,
            }
        } else {
            0.0
        };
        Some(self.a + self.bh * horizon_s.ln() - self.be * expected.ln() - self.bd * reach.ln_1p())
    }

    /// The time within which half of such orders are filled (`None`: more than an hour, or
    /// nobody trades).
    pub fn median_s(&self, expected_s: f64, behind_bps: f64, vol_bps: Option<f64>) -> Option<f64> {
        let at = |t: f64| self.chance(t, expected_s, behind_bps, vol_bps);
        if !expected_s.is_finite() || at(MEDIAN_MAX_S) < 0.5 {
            return None;
        }
        let (mut low, mut high) = (0.1, MEDIAN_MAX_S);
        if at(low) >= 0.5 {
            return Some(low);
        }
        for _ in 0..40 {
            let mid = (low * high).sqrt();
            if at(mid) >= 0.5 {
                high = mid;
            } else {
                low = mid;
            }
        }
        Some(high)
    }
}

impl Default for Model {
    fn default() -> Self {
        Model::FITTED
    }
}

/// What the queue model says of one order at one moment.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Forecast {
    /// size that must go before the order trades (at its price and at better prices of its side)
    pub ahead: f64,
    /// size traded against the order's side per second, over the last minute
    pub trade_rate: f64,
    /// share of the best level of that side canceled per second
    pub cancel_rate: f64,
    /// the expected time to a complete fill at those speeds, in seconds
    pub expected_s: Option<f64>,
    /// the time within which half of such orders are filled
    pub median_s: Option<f64>,
    /// how far behind the best price of its side the order rests, in bps (0 at it or in front)
    pub behind_bps: f64,
    /// how much the mid moves in a second, in bps, over the last minute
    pub vol_bps: Option<f64>,
    /// moments a second at which anything trades against the order's side (`None`: not counted)
    pub event_rate: Option<f64>,
    /// the chance of a complete fill within 10, 30 and 60 seconds
    pub p10: f64,
    pub p30: f64,
    pub p60: f64,
}

impl Forecast {
    /// The chance at one of [`HORIZONS_S`] (`None` for another horizon).
    pub fn chance(&self, horizon_s: u32) -> Option<f64> {
        match horizon_s {
            10 => Some(self.p10),
            30 => Some(self.p30),
            60 => Some(self.p60),
            _ => None,
        }
    }
}

/// The time until `ahead` is gone when takers trade `trade_rate` a second against the side and a
/// share `cancel_rate` of what stands ahead is canceled every second, then `own` trades at the
/// takers' speed. Infinite when nobody trades.
pub fn expected_fill_s(ahead: f64, own: f64, trade_rate: f64, cancel_rate: f64) -> f64 {
    let ahead = ahead.max(0.0);
    let own = own.max(0.0);
    if !(trade_rate > 0.0) || !trade_rate.is_finite() {
        return f64::INFINITY;
    }
    // d(ahead)/dt = -trade_rate - cancel_rate * ahead
    let front = if cancel_rate > 1e-9 && cancel_rate.is_finite() {
        (1.0 + cancel_rate * ahead / trade_rate).ln() / cancel_rate
    } else {
        ahead / trade_rate
    };
    front + own / trade_rate
}

/// What a forecast is made from, apart from the model.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Inputs {
    /// size that must go before the order trades
    pub ahead: f64,
    /// the order's own size still to fill
    pub own: f64,
    pub trade_rate: f64,
    pub cancel_rate: f64,
    pub behind_bps: f64,
    pub vol_bps: Option<f64>,
    /// moments a second at which anything trades against the order's side ([`no_trade_cap`]);
    /// `None`: not counted
    pub event_rate: Option<f64>,
}

/// An order is not filled before somebody trades against its side. With such trades coming
/// `event_rate` times a second, the chance that one comes within `horizon_s` is at most
/// `1 - exp(-rate * horizon)` (trades come in clusters, which only lowers it), and so is the
/// chance of a fill: the cap that keeps the fitted curve honest on a market where a minute can
/// pass without a trade. 1.0 when the rate is not known.
pub fn no_trade_cap(event_rate: Option<f64>, horizon_s: f64) -> f64 {
    match event_rate {
        Some(rate) if rate.is_finite() && rate >= 0.0 && horizon_s > 0.0 => {
            1.0 - (-rate * horizon_s).exp()
        }
        Some(_) => 0.0,
        None => 1.0,
    }
}

/// The time before which half of the orders cannot have been filled, by [`no_trade_cap`]:
/// `ln 2 / rate` (`None`: no trades at all; 0.0 when the rate is not known).
pub fn no_trade_median_s(event_rate: Option<f64>) -> Option<f64> {
    match event_rate {
        Some(rate) if rate.is_finite() && rate > 0.0 => Some(std::f64::consts::LN_2 / rate),
        Some(_) => None,
        None => Some(0.0),
    }
}

/// The chance of [`Model::chance`] under [`no_trade_cap`].
pub fn capped_chance(
    model: &Model,
    horizon_s: f64,
    expected_s: f64,
    behind_bps: f64,
    vol_bps: Option<f64>,
    event_rate: Option<f64>,
) -> f64 {
    model
        .chance(horizon_s, expected_s, behind_bps, vol_bps)
        .min(no_trade_cap(event_rate, horizon_s))
}

/// The median of [`Model::median_s`], no sooner than [`no_trade_median_s`].
pub fn capped_median_s(
    model: &Model,
    expected_s: f64,
    behind_bps: f64,
    vol_bps: Option<f64>,
    event_rate: Option<f64>,
) -> Option<f64> {
    let median = model.median_s(expected_s, behind_bps, vol_bps)?;
    let soonest = no_trade_median_s(event_rate)?;
    Some(median.max(soonest)).filter(|s| *s <= MEDIAN_MAX_S)
}

/// The forecast for an order of `own` with `ahead` before it, at the speeds given.
pub fn forecast(inputs: Inputs, model: &Model) -> Forecast {
    let Inputs {
        ahead,
        own,
        trade_rate,
        cancel_rate,
        behind_bps,
        vol_bps,
        event_rate,
    } = inputs;
    let behind_bps = if behind_bps.is_finite() {
        behind_bps.max(0.0)
    } else {
        0.0
    };
    let expected = expected_fill_s(ahead, own, trade_rate, cancel_rate);
    let chance = |horizon: u32| {
        capped_chance(
            model,
            f64::from(horizon),
            expected,
            behind_bps,
            vol_bps,
            event_rate,
        )
    };
    Forecast {
        ahead: ahead.max(0.0),
        trade_rate: trade_rate.max(0.0),
        cancel_rate: cancel_rate.max(0.0),
        expected_s: expected.is_finite().then_some(expected),
        median_s: capped_median_s(model, expected, behind_bps, vol_bps, event_rate),
        behind_bps,
        vol_bps,
        event_rate,
        p10: chance(10),
        p30: chance(30),
        p60: chance(60),
    }
}

/// The prints of one side within one [`SLOT_MS`]: when the first came, their size, how many.
#[derive(Debug, Clone, Copy)]
struct Prints {
    t_ms: u64,
    sz: f64,
    count: u32,
}

/// The best level of one side as the last snapshot showed it, and what has traded at its price
/// since.
#[derive(Debug, Clone, Copy, Default)]
struct Touch {
    px: f64,
    sz: f64,
    traded: f64,
    seen: bool,
}

/// The tape of one market, read for the two speeds of each side and the drift of the mid.
#[derive(Debug, Clone, Default)]
pub struct FlowMeter {
    /// 0: the sellers' prints (they trade with the bids), 1: the buyers'
    prints: [VecDeque<Prints>; 2],
    /// `(time, share of the level canceled)`, summed over a slot; 0: bids, 1: asks
    cancels: [VecDeque<(u64, f64)>; 2],
    touch: [Touch; 2],
    mids: VecDeque<(u64, f64)>,
    since_ms: Option<u64>,
}

impl FlowMeter {
    pub fn new() -> FlowMeter {
        FlowMeter::default()
    }

    fn started(&mut self, t_ms: u64) {
        if self.since_ms.is_none() {
            self.since_ms = Some(t_ms);
        }
    }

    /// How long the meter has been reading, in ms.
    pub fn observed_ms(&self, now_ms: u64) -> u64 {
        self.since_ms
            .map_or(0, |since| now_ms.saturating_sub(since))
    }

    /// Whether the meter has read enough of the tape to forecast from.
    pub fn is_warm(&self, now_ms: u64) -> bool {
        self.observed_ms(now_ms) >= FLOW_WARMUP_MS
    }

    /// A public print; `buy`: the buyer took the ask.
    pub fn on_trade(&mut self, t_ms: u64, px: f64, sz: f64, buy: bool) {
        if !(sz > 0.0) || !sz.is_finite() || !px.is_finite() {
            return;
        }
        self.started(t_ms);
        let side = &mut self.prints[usize::from(buy)];
        match side.back_mut() {
            Some(slot) if t_ms.saturating_sub(slot.t_ms) < SLOT_MS => {
                slot.sz += sz;
                slot.count += 1;
            }
            _ => side.push_back(Prints { t_ms, sz, count: 1 }),
        }
        // a buyer trades with the asks, a seller with the bids
        let touch = &mut self.touch[usize::from(buy)];
        if touch.seen && px == touch.px {
            touch.traded += sz;
        }
        self.prune(t_ms);
    }

    /// The best bid and the best ask of a snapshot, as `(price, size)`.
    pub fn on_book(&mut self, t_ms: u64, bid: Option<(f64, f64)>, ask: Option<(f64, f64)>) {
        self.started(t_ms);
        for (side, level) in [(0usize, bid), (1, ask)] {
            let before = self.touch[side];
            match level {
                Some((px, sz)) if px.is_finite() && sz.is_finite() && sz >= 0.0 => {
                    if before.seen && before.px == px && before.sz > 0.0 {
                        // what left the level and no print explains was canceled
                        let canceled = before.sz - sz - before.traded;
                        if canceled > 0.0 {
                            let share = (canceled / before.sz).min(1.0);
                            match self.cancels[side].back_mut() {
                                Some(slot) if t_ms.saturating_sub(slot.0) < SLOT_MS => {
                                    slot.1 += share
                                }
                                _ => self.cancels[side].push_back((t_ms, share)),
                            }
                        }
                    }
                    self.touch[side] = Touch {
                        px,
                        sz,
                        traded: 0.0,
                        seen: true,
                    };
                }
                _ => self.touch[side] = Touch::default(),
            }
        }
        if let (Some((bid, _)), Some((ask, _))) = (bid, ask) {
            let mid = (bid + ask) / 2.0;
            let due = self
                .mids
                .back()
                .is_none_or(|(t, _)| t_ms.saturating_sub(*t) >= MID_STEP_MS);
            if due && mid.is_finite() && mid > 0.0 {
                self.mids.push_back((t_ms, mid));
            }
        }
        self.prune(t_ms);
    }

    /// The market data stopped: what the levels were is not known any more.
    pub fn on_gap(&mut self) {
        self.touch = [Touch::default(); 2];
    }

    fn prune(&mut self, now_ms: u64) {
        let old = |t: u64| now_ms.saturating_sub(t) > FLOW_WINDOW_MS;
        for side in &mut self.prints {
            while side.front().is_some_and(|p| old(p.t_ms)) {
                side.pop_front();
            }
        }
        for side in &mut self.cancels {
            while side.front().is_some_and(|c| old(c.0)) {
                side.pop_front();
            }
        }
        while self.mids.front().is_some_and(|m| old(m.0)) {
            self.mids.pop_front();
        }
    }

    /// The stretch the speeds are averaged over, in seconds: the window, or the meter's age.
    fn span_s(&self, now_ms: u64) -> f64 {
        self.observed_ms(now_ms).clamp(1_000, FLOW_WINDOW_MS) as f64 / 1_000.0
    }

    /// Size traded per second against the side an order rests on (sellers for a buy order).
    pub fn trade_rate(&self, order_is_buy: bool, now_ms: u64) -> f64 {
        let total: f64 = self.prints[usize::from(!order_is_buy)]
            .iter()
            .filter(|p| now_ms.saturating_sub(p.t_ms) <= FLOW_WINDOW_MS)
            .map(|p| p.sz)
            .sum();
        total / self.span_s(now_ms)
    }

    /// Moments a second (slots of [`SLOT_MS`]) at which anything traded against the side an
    /// order rests on: what [`no_trade_cap`] is counted from.
    pub fn event_rate(&self, order_is_buy: bool, now_ms: u64) -> f64 {
        let moments = self.prints[usize::from(!order_is_buy)]
            .iter()
            .filter(|p| now_ms.saturating_sub(p.t_ms) <= FLOW_WINDOW_MS)
            .count();
        moments as f64 / self.span_s(now_ms)
    }

    /// The size traded against an order's side within the last second, in usual seconds of the
    /// window before it. `None` while the meter is young, while that second holds fewer than
    /// three prints (one print is not a burst, however quiet the minute was) or while the window
    /// before it saw no trade.
    pub fn burst(&self, order_is_buy: bool, now_ms: u64) -> Option<f64> {
        if !self.is_warm(now_ms) {
            return None;
        }
        let (mut last, mut prints, mut before) = (0.0, 0u32, 0.0);
        for p in &self.prints[usize::from(!order_is_buy)] {
            let age = now_ms.saturating_sub(p.t_ms);
            if age <= BURST_MS {
                last += p.sz;
                prints += p.count;
            } else if age <= FLOW_WINDOW_MS {
                before += p.sz;
            }
        }
        let span_s = self
            .observed_ms(now_ms)
            .min(FLOW_WINDOW_MS)
            .saturating_sub(BURST_MS) as f64
            / 1_000.0;
        (prints >= 3 && before > 0.0 && span_s >= 4.0).then(|| last / (before / span_s))
    }

    /// The share of the best level of the order's side canceled per second.
    pub fn cancel_rate(&self, order_is_buy: bool, now_ms: u64) -> f64 {
        let side = usize::from(!order_is_buy);
        let total: f64 = self.cancels[side]
            .iter()
            .filter(|c| now_ms.saturating_sub(c.0) <= FLOW_WINDOW_MS)
            .map(|c| c.1)
            .sum();
        total / self.span_s(now_ms)
    }

    /// How the mid moved over the last [`DRIFT_WINDOW_MS`], in bps per second (up is positive).
    /// `None` until the window holds two readings a second apart.
    pub fn drift_bps_per_s(&self, now_ms: u64) -> Option<f64> {
        let (last_t, last) = *self.mids.back()?;
        let (first_t, first) = *self
            .mids
            .iter()
            .find(|(t, _)| now_ms.saturating_sub(*t) <= DRIFT_WINDOW_MS)?;
        let span = last_t.saturating_sub(first_t);
        (span >= 1_000 && first > 0.0)
            .then(|| (last - first) / first * 10_000.0 / (span as f64 / 1_000.0))
    }

    /// How much the mid moves in a second, in bps (the root of its squared moves per second
    /// over the window). `None` until the window holds a few seconds of readings.
    pub fn vol_bps(&self, now_ms: u64) -> Option<f64> {
        let mut squares = 0.0;
        let mut first: Option<u64> = None;
        let mut last: Option<(u64, f64)> = None;
        let mut moves = 0u32;
        for (t, mid) in self.mids.iter().copied() {
            if now_ms.saturating_sub(t) > FLOW_WINDOW_MS {
                continue;
            }
            if let Some((_, before)) = last {
                if before > 0.0 && mid > 0.0 {
                    let step = (mid / before).ln() * 10_000.0;
                    squares += step * step;
                    moves += 1;
                }
            }
            first.get_or_insert(t);
            last = Some((t, mid));
        }
        let span_ms = last?.0.saturating_sub(first?);
        (moves >= 8 && span_ms >= 2_000).then(|| (squares / (span_ms as f64 / 1_000.0)).sqrt())
    }

    /// The forecast for an order of `own` that would rest behind `ahead` on the bids (`is_buy`)
    /// or the asks, `behind_bps` behind the best price of its side. `None` while the meter is
    /// too young.
    pub fn forecast(
        &self,
        is_buy: bool,
        ahead: f64,
        own: f64,
        behind_bps: f64,
        now_ms: u64,
        model: &Model,
    ) -> Option<Forecast> {
        self.is_warm(now_ms).then(|| {
            forecast(
                Inputs {
                    ahead,
                    own,
                    trade_rate: self.trade_rate(is_buy, now_ms),
                    cancel_rate: self.cancel_rate(is_buy, now_ms),
                    behind_bps,
                    vol_bps: self.vol_bps(now_ms),
                    event_rate: Some(self.event_rate(is_buy, now_ms)),
                },
                model,
            )
        })
    }
}

/// One resting order's place in the queue at its price.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct QueuePos {
    pub px: f64,
    pub is_buy: bool,
    /// size that must trade at the price before the order does
    pub ahead: f64,
    /// size that joined the level after the order
    pub behind: f64,
    pub ahead_at_post: f64,
    pub posted_ms: u64,
}

impl QueuePos {
    /// An order arrives at `px` behind the `shown` size that rests there.
    pub fn new(is_buy: bool, px: f64, shown: f64, now_ms: u64) -> QueuePos {
        let ahead = if shown.is_finite() {
            shown.max(0.0)
        } else {
            0.0
        };
        QueuePos {
            px,
            is_buy,
            ahead,
            behind: 0.0,
            ahead_at_post: ahead,
            posted_ms: now_ms,
        }
    }

    /// A public print: at the order's price it goes through the queue ahead first, then (past the
    /// order, which the caller accounts for with its fills) into the size behind.
    pub fn on_trade(&mut self, px: f64, sz: f64, buyer_aggressor: bool, own_left: f64) {
        if buyer_aggressor == self.is_buy || !(sz > 0.0) || px != self.px {
            return;
        }
        let used = sz.min(self.ahead);
        self.ahead -= used;
        let beyond = (sz - used - own_left.max(0.0)).max(0.0);
        self.behind = (self.behind - beyond).max(0.0);
    }

    /// The level at the order's price as a snapshot shows it, the order's own size left out:
    /// size that left without a print was canceled (ahead and behind in proportion), size that
    /// came joined behind.
    pub fn on_level(&mut self, shown: f64) {
        if !shown.is_finite() || shown < 0.0 {
            return;
        }
        let tracked = self.ahead + self.behind;
        if shown < tracked {
            let gone = tracked - shown;
            let wanted = if tracked > 0.0 {
                gone * self.ahead / tracked
            } else {
                0.0
            };
            let from_ahead = wanted
                .max(gone - self.behind)
                .max(0.0)
                .min(self.ahead.min(gone));
            self.ahead -= from_ahead;
            self.behind = (self.behind - (gone - from_ahead)).max(0.0);
        } else {
            self.behind += shown - tracked;
        }
    }
}

#[cfg(test)]
#[path = "queue_model_tests.rs"]
mod tests;
