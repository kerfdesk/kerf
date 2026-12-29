// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! L2 order book snapshots and the few queries the engines need: BBO, depth, sweep cost.

use crate::px::to_f64;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Level {
    #[serde(deserialize_with = "crate::px::bounded")]
    pub px: Decimal,
    #[serde(deserialize_with = "crate::px::bounded")]
    pub sz: Decimal,
    /// number of orders at this level
    #[serde(default)]
    pub n: u32,
}

/// A snapshot of the top of the book (Hyperliquid streams up to 20 levels per side).
#[derive(Debug, PartialEq, Serialize, Default)]
pub struct L2Book {
    pub coin: String,
    pub time_ms: u64,
    /// best (highest) first
    pub bids: Vec<Level>,
    /// best (lowest) first
    pub asks: Vec<Level>,
}

impl Clone for L2Book {
    fn clone(&self) -> Self {
        L2Book {
            coin: self.coin.clone(),
            time_ms: self.time_ms,
            bids: self.bids.clone(),
            asks: self.asks.clone(),
        }
    }

    /// Keeps the buffers: the desk refreshes its copy of each market's book many times a second.
    fn clone_from(&mut self, source: &Self) {
        self.coin.clone_from(&source.coin);
        self.time_ms = source.time_ms;
        self.bids.clone_from(&source.bids);
        self.asks.clone_from(&source.asks);
    }
}

#[derive(Deserialize)]
struct WireBook {
    coin: String,
    time: u64,
    levels: (Vec<Level>, Vec<Level>),
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Sweep {
    pub filled: Decimal,
    pub notional: Decimal,
    /// price of the last level touched
    pub worst_px: Decimal,
    /// whether the visible book was deep enough for the whole size
    pub complete: bool,
}

impl Sweep {
    pub fn vwap(&self) -> Option<Decimal> {
        if self.filled > Decimal::ZERO {
            Some(self.notional / self.filled)
        } else {
            None
        }
    }
}

impl L2Book {
    /// Parses the `l2Book` payload (same shape over REST and WebSocket).
    pub fn from_wire(value: serde_json::Value) -> Option<Self> {
        let wire: WireBook = serde_json::from_value(value).ok()?;
        Some(L2Book {
            coin: wire.coin,
            time_ms: wire.time,
            bids: wire.levels.0,
            asks: wire.levels.1,
        })
    }

    pub fn best_bid(&self) -> Option<&Level> {
        self.bids.first()
    }

    pub fn best_ask(&self) -> Option<&Level> {
        self.asks.first()
    }

    pub fn mid(&self) -> Option<f64> {
        Some((to_f64(self.best_bid()?.px) + to_f64(self.best_ask()?.px)) / 2.0)
    }

    pub fn spread_bps(&self) -> Option<f64> {
        let bid = to_f64(self.best_bid()?.px);
        let ask = to_f64(self.best_ask()?.px);
        let mid = (bid + ask) / 2.0;
        if mid <= 0.0 {
            return None;
        }
        Some((ask - bid) / mid * 10_000.0)
    }

    /// USD notional resting within `pct` percent of the mid, as `(bids, asks)`.
    pub fn depth_usd_within(&self, pct: f64) -> Option<(f64, f64)> {
        let mid = self.mid()?;
        let lo = mid * (1.0 - pct / 100.0);
        let hi = mid * (1.0 + pct / 100.0);
        let bids = self
            .bids
            .iter()
            .map(|l| (to_f64(l.px), to_f64(l.sz)))
            .take_while(|(px, _)| *px >= lo)
            .map(|(px, sz)| px * sz)
            .sum::<f64>()
            + 0.0;
        let asks = self
            .asks
            .iter()
            .map(|l| (to_f64(l.px), to_f64(l.sz)))
            .take_while(|(px, _)| *px <= hi)
            .map(|(px, sz)| px * sz)
            .sum::<f64>()
            + 0.0;
        Some((bids, asks))
    }

    /// Walks the book with a marketable order of `sz` (a buy lifts asks, a sell hits bids),
    /// optionally bounded by a limit price.
    pub fn sweep(&self, is_buy: bool, sz: Decimal, limit_px: Option<Decimal>) -> Sweep {
        let levels = if is_buy { &self.asks } else { &self.bids };
        let mut remaining = sz.max(Decimal::ZERO);
        let mut notional = Decimal::ZERO;
        let mut worst_px = Decimal::ZERO;
        for level in levels {
            if remaining <= Decimal::ZERO {
                break;
            }
            if let Some(limit) = limit_px {
                if (is_buy && level.px > limit) || (!is_buy && level.px < limit) {
                    break;
                }
            }
            // A level that cannot be traded (no size, no price) is skipped, never "filled".
            if level.sz <= Decimal::ZERO || level.px <= Decimal::ZERO {
                continue;
            }
            let take = remaining.min(level.sz);
            // Checked: a level beyond the decimal range ends the sweep instead of a panic.
            let Some(total) = take
                .checked_mul(level.px)
                .and_then(|cost| notional.checked_add(cost))
            else {
                break;
            };
            notional = total;
            remaining -= take;
            worst_px = level.px;
        }
        Sweep {
            filled: sz.max(Decimal::ZERO) - remaining,
            notional,
            worst_px,
            complete: remaining <= Decimal::ZERO,
        }
    }

    /// Incremental update from the `l2` stream: first remove the levels at the given indexes
    /// (positions in the book before this update), then add or replace levels by price.
    pub fn apply_diff(
        &mut self,
        time_ms: u64,
        removed_bids: &[usize],
        removed_asks: &[usize],
        bids: &[(Decimal, Decimal)],
        asks: &[(Decimal, Decimal)],
    ) {
        fn remove(levels: &mut Vec<Level>, indexes: &[usize]) {
            let mut sorted: Vec<usize> = indexes.to_vec();
            sorted.sort_unstable_by(|a, b| b.cmp(a));
            sorted.dedup();
            for index in sorted {
                if index < levels.len() {
                    levels.remove(index);
                }
            }
        }
        fn upsert(levels: &mut Vec<Level>, px: Decimal, sz: Decimal, descending: bool) {
            let before = |existing: Decimal| {
                if descending {
                    existing > px
                } else {
                    existing < px
                }
            };
            let position = levels
                .iter()
                .position(|l| !before(l.px))
                .unwrap_or(levels.len());
            match levels.get_mut(position) {
                Some(level) if level.px == px => level.sz = sz,
                _ => levels.insert(position, Level { px, sz, n: 0 }),
            }
        }
        remove(&mut self.bids, removed_bids);
        remove(&mut self.asks, removed_asks);
        for (px, sz) in bids {
            upsert(&mut self.bids, *px, *sz, true);
        }
        for (px, sz) in asks {
            upsert(&mut self.asks, *px, *sz, false);
        }
        self.time_ms = time_ms;
    }

    /// Overlays a `bbo` stream update. That stream fires on every block where the top of book
    /// changes, several times faster than the full book, so the top levels are replaced and
    /// anything the new BBO has traded through is dropped. Deeper levels stay as they were until
    /// the next book update.
    pub fn apply_bbo(&mut self, time_ms: u64, bid: Option<Level>, ask: Option<Level>) {
        match &bid {
            Some(best) => {
                self.bids.retain(|l| l.px < best.px);
                self.bids.insert(0, best.clone());
                self.asks.retain(|l| l.px > best.px);
            }
            None => self.bids.clear(),
        }
        match &ask {
            Some(best) => {
                self.asks.retain(|l| l.px > best.px);
                self.asks.insert(0, best.clone());
                self.bids.retain(|l| l.px < best.px);
            }
            None => self.asks.clear(),
        }
        self.time_ms = self.time_ms.max(time_ms);
    }

    pub fn size_at(&self, is_bid: bool, px: Decimal) -> Decimal {
        let levels = if is_bid { &self.bids } else { &self.asks };
        levels
            .iter()
            .find(|l| l.px == px)
            .map(|l| l.sz)
            .unwrap_or(Decimal::ZERO)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::str::FromStr;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    pub fn sample() -> L2Book {
        L2Book::from_wire(json!({
            "coin": "xyz:NVDA", "time": 1,
            "levels": [
                [{"px":"141.64","sz":"100","n":2},{"px":"141.63","sz":"200","n":3},{"px":"140.00","sz":"1000","n":1}],
                [{"px":"141.65","sz":"50","n":2},{"px":"141.67","sz":"300","n":2},{"px":"143.00","sz":"1000","n":1}]
            ]
        }))
        .unwrap()
    }

    #[test]
    fn parses_wire_and_computes_bbo() {
        let book = sample();
        assert_eq!(book.best_bid().unwrap().px, d("141.64"));
        assert_eq!(book.best_ask().unwrap().px, d("141.65"));
        assert!((book.mid().unwrap() - 141.645).abs() < 1e-9);
        assert!((book.spread_bps().unwrap() - 0.706).abs() < 0.01);
    }

    #[test]
    fn sweep_walks_levels() {
        let book = sample();
        let s = book.sweep(true, d("150"), None);
        assert!(s.complete);
        assert_eq!(s.notional, d("50") * d("141.65") + d("100") * d("141.67"));
        assert_eq!(s.worst_px, d("141.67"));
        let s = book.sweep(false, d("5000"), None);
        assert!(!s.complete);
        assert_eq!(s.filled, d("1300"));
        let s = book.sweep(true, d("150"), Some(d("141.65")));
        assert_eq!(s.filled, d("50"));
        assert!(!s.complete);
    }

    #[test]
    fn applies_l2_diffs() {
        let mut book = sample();
        // Remove the second bid (141.63), change the best bid size, add a new bid in between,
        // and replace the far ask with a closer one.
        book.apply_diff(
            2,
            &[1],
            &[2],
            &[(d("141.64"), d("75")), (d("141.00"), d("9"))],
            &[(d("141.66"), d("11"))],
        );
        let bids: Vec<String> = book
            .bids
            .iter()
            .map(|l| format!("{}x{}", l.px, l.sz))
            .collect();
        let asks: Vec<String> = book
            .asks
            .iter()
            .map(|l| format!("{}x{}", l.px, l.sz))
            .collect();
        assert_eq!(bids, ["141.64x75", "141.00x9", "140.00x1000"]);
        assert_eq!(asks, ["141.65x50", "141.66x11", "141.67x300"]);
        assert_eq!(book.time_ms, 2);
        // Out-of-range indexes are ignored rather than panicking.
        book.apply_diff(3, &[99], &[], &[], &[]);
        assert_eq!(book.bids.len(), 3);
    }

    #[test]
    fn overlays_bbo_on_the_book() {
        let lvl = |px: &str, sz: &str| {
            Some(Level {
                px: d(px),
                sz: d(sz),
                n: 1,
            })
        };
        // The market ticks up: the new best bid sits above the old one and has traded through
        // the old best ask.
        let mut book = sample();
        book.apply_bbo(5, lvl("141.66", "7"), lvl("141.67", "250"));
        assert_eq!(book.best_bid().unwrap().px, d("141.66"));
        assert_eq!(book.best_ask().unwrap().sz, d("250"));
        assert_eq!(book.bids.len(), 4, "old bids stay below the new best");
        assert_eq!(book.asks.len(), 2, "the 141.65 ask is gone");
        // The market ticks down through the bids.
        let mut book = sample();
        book.apply_bbo(6, lvl("141.62", "5"), lvl("141.63", "9"));
        let bids: Vec<String> = book.bids.iter().map(|l| l.px.to_string()).collect();
        assert_eq!(bids, ["141.62", "140.00"]);
        assert_eq!(book.best_ask().unwrap().px, d("141.63"));
        // Same price, new size.
        let mut book = sample();
        book.apply_bbo(7, lvl("141.64", "1"), lvl("141.65", "2"));
        assert_eq!((book.bids.len(), book.asks.len()), (3, 3));
        assert_eq!(book.best_bid().unwrap().sz, d("1"));
        // A side disappears entirely.
        book.apply_bbo(8, None, lvl("141.65", "2"));
        assert!(book.best_bid().is_none());
    }

    #[test]
    fn depth_window() {
        let book = sample();
        let (bids, asks) = book.depth_usd_within(0.5).unwrap();
        assert!((bids - (100.0 * 141.64 + 200.0 * 141.63)).abs() < 1e-6);
        assert!((asks - (50.0 * 141.65 + 300.0 * 141.67)).abs() < 1e-6);
        assert_eq!(book.size_at(true, d("141.63")), d("200"));
        assert_eq!(book.size_at(false, d("999")), d("0"));
    }
}
