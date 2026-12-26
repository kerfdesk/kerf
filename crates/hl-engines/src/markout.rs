// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Post-fill markout: how the market moved after each of our fills.
//!
//! Every fill registers a deferred price check at +1 s, +5 s and +30 s. The markout itself is
//! `hl_core::cost::markout` (the one calculation of execution cost); it is directional:
//!
//! ```text
//! BUY : (mid_after - fill_px) / fill_px * 10 000   bps
//! SELL: (fill_px - mid_after) / fill_px * 10 000   bps
//! $   : bps / 10 000 * fill notional
//! ```
//!
//! Positive means the price moved our way after the fill (a good entry, made before the move);
//! negative is adverse selection - we were filled right before the market moved through us (toxic
//! flow). Fees are not part of a markout: it measures the timing of the fill, not its cost.
//!
//! Pending measurements live in a bounded queue; when a burst overflows it, the oldest checks
//! are dropped and counted.

use serde::Serialize;
use std::collections::VecDeque;

/// The horizons, in milliseconds after the fill (`hl_core::cost::MARKOUT_HORIZONS_S`).
pub const HORIZONS_MS: [u64; 3] = [1_000, 5_000, 30_000];
const _: () = {
    let s = hl_core::cost::MARKOUT_HORIZONS_S;
    assert!(
        HORIZONS_MS[0] == s[0] as u64 * 1_000
            && HORIZONS_MS[1] == s[1] as u64 * 1_000
            && HORIZONS_MS[2] == s[2] as u64 * 1_000
    );
};
/// Fills waiting for a measurement at most; beyond this the oldest are dropped (and counted).
pub const MAX_PENDING: usize = 512;
/// A measurement that still has no price this long after its horizon is given up.
pub const GIVE_UP_AFTER_MS: u64 = 15_000;
/// A horizon first looked at later than this after it passed (a fill recovered after an outage,
/// a market without a price for a while) is not measured: the price then is not the price at the
/// horizon. It is counted as late and kept out of the averages.
pub const LATE_AFTER_MS: u64 = 2_000;

/// Directional markout of a fill in bps (positive = the price moved in the fill's favour).
/// `None` for unusable prices.
pub fn markout_bps(is_buy: bool, fill_px: f64, mid_after: f64) -> Option<f64> {
    hl_core::cost::markout(is_buy, fill_px, mid_after, 1.0).map(|m| m.bps)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MarkoutResult {
    /// the fill's trade id
    pub id: u64,
    pub coin: String,
    pub is_buy: bool,
    /// 1, 5 or 30
    pub horizon_s: u32,
    pub fill_px: f64,
    pub mid_after: f64,
    pub bps: f64,
    pub usd: f64,
    pub notional: f64,
}

/// Session totals. Averages are weighted by notional (a $10 fill does not count as much as a
/// $10,000 one).
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct MarkoutStats {
    pub measured_1s: u32,
    pub notional_1s: f64,
    pub usd_1s: f64,
    pub measured_5s: u32,
    pub measured_30s: u32,
    pub notional_5s: f64,
    pub notional_30s: f64,
    /// sum of the dollar markouts
    pub usd_5s: f64,
    pub usd_30s: f64,
    /// measurements dropped because too many were pending at once
    pub dropped: u32,
    /// measurements given up because the market had no price at the horizon
    pub expired: u32,
    /// horizons already past when they could first be measured (see `LATE_AFTER_MS`)
    pub late: u32,
    pub pending: u32,
}

impl MarkoutStats {
    pub fn avg_bps_1s(&self) -> Option<f64> {
        (self.notional_1s > 0.0).then(|| self.usd_1s / self.notional_1s * 10_000.0)
    }

    pub fn avg_bps_5s(&self) -> Option<f64> {
        (self.notional_5s > 0.0).then(|| self.usd_5s / self.notional_5s * 10_000.0)
    }

    pub fn avg_bps_30s(&self) -> Option<f64> {
        (self.notional_30s > 0.0).then(|| self.usd_30s / self.notional_30s * 10_000.0)
    }
}

#[derive(Debug, Clone)]
struct Pending {
    id: u64,
    coin: String,
    is_buy: bool,
    px: f64,
    sz: f64,
    notional: f64,
    t_ms: u64,
    /// the first poll after registration
    first_look_ms: Option<u64>,
    done: [bool; 3],
}

/// Deferred +5 s / +30 s price checks of every fill.
#[derive(Debug, Clone)]
pub struct MarkoutTracker {
    pending: VecDeque<Pending>,
    capacity: usize,
    stats: MarkoutStats,
}

impl Default for MarkoutTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl MarkoutTracker {
    pub fn new() -> Self {
        Self::with_capacity(MAX_PENDING)
    }

    pub fn with_capacity(capacity: usize) -> Self {
        MarkoutTracker {
            pending: VecDeque::new(),
            capacity: capacity.max(1),
            stats: MarkoutStats::default(),
        }
    }

    /// Registers a fill (`t_ms` = when it happened). Returns false for an unusable fill.
    pub fn register(
        &mut self,
        id: u64,
        coin: &str,
        is_buy: bool,
        px: f64,
        sz: f64,
        t_ms: u64,
    ) -> bool {
        if !(px > 0.0) || !(sz > 0.0) || !px.is_finite() || !sz.is_finite() {
            return false;
        }
        while self.pending.len() >= self.capacity {
            if let Some(old) = self.pending.pop_front() {
                self.stats.dropped += old.done.iter().filter(|d| !**d).count() as u32;
            }
        }
        self.pending.push_back(Pending {
            id,
            coin: coin.to_string(),
            is_buy,
            px,
            sz,
            notional: px * sz,
            t_ms,
            first_look_ms: None,
            done: [false; 3],
        });
        true
    }

    /// Takes the measurements that are due. `mid_of` gives the current mid of a market.
    pub fn poll(
        &mut self,
        now_ms: u64,
        mut mid_of: impl FnMut(&str) -> Option<f64>,
    ) -> Vec<MarkoutResult> {
        let mut out = Vec::new();
        for item in self.pending.iter_mut() {
            // when the tracker first saw this fill: a horizon already well past then is late
            let first_look = *item.first_look_ms.get_or_insert(now_ms);
            // Not due yet. Every item is checked (at most `capacity`): a fill registered out of
            // time order is still measured on time, and a nonsensical time far in the future
            // (saturating, never an overflow) is never due without holding up the others.
            if now_ms < item.t_ms.saturating_add(HORIZONS_MS[0]) {
                continue;
            }
            for (slot, horizon) in HORIZONS_MS.iter().enumerate() {
                if item.done[slot] || now_ms < item.t_ms.saturating_add(*horizon) {
                    continue;
                }
                if first_look > item.t_ms.saturating_add(horizon + LATE_AFTER_MS) {
                    item.done[slot] = true;
                    self.stats.late += 1;
                    continue;
                }
                match mid_of(&item.coin).and_then(|mid| {
                    hl_core::cost::markout(item.is_buy, item.px, mid, item.sz).map(|m| (mid, m))
                }) {
                    Some((mid, measured)) => {
                        item.done[slot] = true;
                        let (bps, usd) = (measured.bps, measured.usd);
                        match slot {
                            0 => {
                                self.stats.measured_1s += 1;
                                self.stats.notional_1s += item.notional;
                                self.stats.usd_1s += usd;
                            }
                            1 => {
                                self.stats.measured_5s += 1;
                                self.stats.notional_5s += item.notional;
                                self.stats.usd_5s += usd;
                            }
                            _ => {
                                self.stats.measured_30s += 1;
                                self.stats.notional_30s += item.notional;
                                self.stats.usd_30s += usd;
                            }
                        }
                        out.push(MarkoutResult {
                            id: item.id,
                            coin: item.coin.clone(),
                            is_buy: item.is_buy,
                            horizon_s: (horizon / 1000) as u32,
                            fill_px: item.px,
                            mid_after: mid,
                            bps,
                            usd,
                            notional: item.notional,
                        });
                    }
                    None if now_ms >= item.t_ms.saturating_add(horizon + GIVE_UP_AFTER_MS) => {
                        item.done[slot] = true;
                        self.stats.expired += 1;
                    }
                    None => {}
                }
            }
        }
        self.pending.retain(|p| !p.done.iter().all(|done| *done));
        out
    }

    pub fn stats(&self) -> MarkoutStats {
        MarkoutStats {
            pending: self.pending.len() as u32,
            ..self.stats.clone()
        }
    }

    pub fn pending(&self) -> usize {
        self.pending.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markout_is_directional_for_longs_and_shorts() {
        // A buy at 100 followed by a rise to 100.10: +10 bps, a good entry.
        assert!((markout_bps(true, 100.0, 100.10).unwrap() - 10.0).abs() < 1e-9);
        // The same rise after a sell is adverse selection: -10 bps.
        assert!((markout_bps(false, 100.0, 100.10).unwrap() + 10.0).abs() < 1e-9);
        // A fall after a sell is a good short entry.
        assert!((markout_bps(false, 50.0, 49.95).unwrap() - 10.0).abs() < 1e-9);
        for bad in [
            (0.0, 1.0),
            (1.0, 0.0),
            (f64::NAN, 1.0),
            (1.0, f64::INFINITY),
            (-1.0, 1.0),
        ] {
            assert_eq!(markout_bps(true, bad.0, bad.1), None, "{bad:?}");
        }
    }

    #[test]
    fn markout_at_one_five_and_thirty_seconds() {
        let mut tracker = MarkoutTracker::new();
        assert!(tracker.register(1, "BTC", true, 100.0, 2.0, 1_000)); // long, $200
        assert!(tracker.register(2, "ETH", false, 50.0, 4.0, 1_000)); // short, $200
        let mut mids = std::collections::HashMap::from([("BTC", 100.05), ("ETH", 50.10)]);

        assert!(
            tracker.poll(1_999, |c| mids.get(c).copied()).is_empty(),
            "nothing before +1 s"
        );
        let at1 = tracker.poll(2_000, |c| mids.get(c).copied());
        assert_eq!(at1.len(), 2);
        assert!(at1.iter().all(|r| r.horizon_s == 1));
        assert!((at1.iter().find(|r| r.id == 1).unwrap().bps - 5.0).abs() < 1e-9);
        assert!(
            tracker.poll(5_999, |c| mids.get(c).copied()).is_empty(),
            "nothing more before +5 s"
        );
        let at5 = tracker.poll(6_000, |c| mids.get(c).copied());
        assert_eq!(at5.len(), 2);
        let long = at5.iter().find(|r| r.id == 1).unwrap();
        assert_eq!(long.horizon_s, 5);
        assert!((long.bps - 5.0).abs() < 1e-9, "long +5 bps: {}", long.bps);
        assert!(
            (long.usd - 0.10).abs() < 1e-9,
            "5 bps of $200 = $0.10: {}",
            long.usd
        );
        let short = at5.iter().find(|r| r.id == 2).unwrap();
        assert!(
            (short.bps + 20.0).abs() < 1e-9,
            "short against a rise: -20 bps, {}",
            short.bps
        );
        assert!((short.usd + 0.40).abs() < 1e-9);
        assert_eq!(tracker.pending(), 2, "both still wait for +30 s");
        let stats = tracker.stats();
        assert_eq!(stats.measured_1s, 2);
        assert!((stats.avg_bps_1s().unwrap() + 7.5).abs() < 1e-9);

        mids.insert("BTC", 99.90);
        mids.insert("ETH", 49.90);
        assert!(tracker.poll(30_999, |c| mids.get(c).copied()).is_empty());
        let at30 = tracker.poll(31_000, |c| mids.get(c).copied());
        assert_eq!(at30.len(), 2);
        assert!(at30.iter().all(|r| r.horizon_s == 30));
        assert!((at30.iter().find(|r| r.id == 1).unwrap().bps + 10.0).abs() < 1e-9);
        assert!((at30.iter().find(|r| r.id == 2).unwrap().bps - 20.0).abs() < 1e-9);
        assert_eq!(tracker.pending(), 0, "done after both horizons");

        let stats = tracker.stats();
        assert_eq!((stats.measured_5s, stats.measured_30s), (2, 2));
        // Notional-weighted: (+$0.10 - $0.40) / $400 = -7.5 bps; at 30 s (-$0.20 + $0.40) / $400 = +5 bps.
        assert!((stats.avg_bps_5s().unwrap() + 7.5).abs() < 1e-9);
        assert!((stats.avg_bps_30s().unwrap() - 5.0).abs() < 1e-9);
    }

    #[test]
    fn the_pending_buffer_is_bounded() {
        let mut tracker = MarkoutTracker::with_capacity(16);
        for i in 0..10_000u64 {
            tracker.register(i, "BTC", i % 2 == 0, 100.0, 1.0, i);
        }
        assert_eq!(
            tracker.pending(),
            16,
            "a fill storm keeps only the newest checks"
        );
        let stats = tracker.stats();
        assert_eq!(
            stats.dropped,
            (10_000 - 16) * 3,
            "each dropped fill loses its three horizons, and says so"
        );
        // The default bound holds as well.
        let mut tracker = MarkoutTracker::new();
        for i in 0..5_000u64 {
            tracker.register(i, "ETH", true, 10.0, 1.0, i);
        }
        assert_eq!(tracker.pending(), MAX_PENDING);
        // Everything finishes (or is given up) and the queue drains (looked at once on time, as
        // the desk does every tick).
        assert!(tracker.poll(5_000, |_| Some(10.0)).is_empty());
        let measured = tracker.poll(5_000 + 40_000, |_| Some(10.0));
        // (+1 s was already late for the oldest and is measured for none this late)
        assert_eq!(
            measured.iter().filter(|r| r.horizon_s != 1).count(),
            MAX_PENDING * 2
        );
        assert_eq!(tracker.pending(), 0);
    }

    /// A fill recovered after an outage (registered 40 s after it happened) is not measured at the
    /// price of now: both horizons are late, counted as such and kept out of the averages. A fill
    /// seen on time whose market had no price for a while still waits and expires as before.
    #[test]
    fn late_fill_horizons_are_not_measured() {
        let mut tracker = MarkoutTracker::new();
        assert!(tracker.register(1, "BTC", true, 100.0, 1.0, 1_000));
        let measured = tracker.poll(41_000, |_| Some(110.0));
        assert!(measured.is_empty(), "{measured:?}");
        let stats = tracker.stats();
        assert_eq!(
            (
                stats.late,
                stats.measured_1s + stats.measured_5s,
                stats.measured_30s,
                stats.pending
            ),
            (3, 0, 0, 0)
        );
        assert_eq!((stats.avg_bps_5s(), stats.avg_bps_30s()), (None, None));
        // seen on time, no price at +5 s for a few seconds: measured when the price comes back
        let mut tracker = MarkoutTracker::new();
        tracker.register(2, "ETH", true, 50.0, 1.0, 1_000);
        assert!(tracker.poll(1_100, |_| None).is_empty());
        assert!(tracker.poll(6_000, |_| None).is_empty());
        let back = tracker.poll(9_000, |_| Some(50.5));
        assert_eq!(back.iter().filter(|r| r.horizon_s == 5).count(), 1);
        assert_eq!(tracker.stats().late, 0);
    }

    /// A nonsensical fill time near `u64::MAX` neither overflows (a panic in debug builds) nor
    /// holds up the queue, and a fill registered out of time order is still measured on time.
    #[test]
    fn odd_fill_times_do_not_overflow() {
        let mut tracker = MarkoutTracker::new();
        assert!(tracker.register(1, "BTC", true, 100.0, 1.0, u64::MAX - 1_000));
        assert!(tracker.register(2, "BTC", true, 100.0, 1.0, 10_000));
        assert!(
            tracker.register(3, "BTC", true, 100.0, 1.0, 1_000),
            "older, registered later"
        );
        assert!(tracker.poll(1_500, |_| Some(100.1)).is_empty());
        let ids: Vec<u64> = tracker
            .poll(7_000, |_| Some(100.1))
            .iter()
            .filter(|r| r.horizon_s == 5)
            .map(|r| r.id)
            .collect();
        assert_eq!(ids, [3], "the older one is due at its own +5 s");
        let ids: Vec<u64> = tracker
            .poll(15_000, |_| Some(100.1))
            .iter()
            .filter(|r| r.horizon_s == 5)
            .map(|r| r.id)
            .collect();
        assert_eq!(
            ids,
            [2],
            "the next one at its +5 s, the far-future one never"
        );
        assert_eq!(tracker.pending(), 3);
    }

    #[test]
    fn priceless_market_is_given_up() {
        let mut tracker = MarkoutTracker::new();
        tracker.register(7, "xyz:GONE", true, 10.0, 2.0, 0);
        assert!(tracker.poll(250, |_| None).is_empty());
        assert!(tracker.poll(10_000, |_| None).is_empty());
        assert_eq!(
            tracker.pending(),
            1,
            "still waiting within the grace period"
        );
        assert!(tracker.poll(5_000 + GIVE_UP_AFTER_MS, |_| None).is_empty());
        assert!(tracker.poll(30_000 + GIVE_UP_AFTER_MS, |_| None).is_empty());
        assert_eq!(tracker.pending(), 0);
        assert_eq!(tracker.stats().expired, 3);
    }
}
