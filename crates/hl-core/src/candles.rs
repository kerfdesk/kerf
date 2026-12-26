// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Candles (OHLCV) from Hyperliquid only: the `candleSnapshot` info request for history and the
//! `candle` stream for the candle being built.
//!
//! A [`CandleSeries`] keeps one market and interval and is bounded: it never holds more than
//! [`CandleSeries::cap`] candles, however long a chart stays open.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;

/// Candles kept per chart: about five hours of 1-minute candles, two weeks of 1-hour ones, a year of
/// daily ones.
pub const DEFAULT_CANDLE_CAP: usize = 360;

/// Chart intervals we offer (Hyperliquid serves more).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Interval {
    #[serde(rename = "1m")]
    M1,
    #[serde(rename = "5m")]
    M5,
    #[serde(rename = "15m")]
    M15,
    /// The TPO periods of a market profile.
    #[serde(rename = "30m")]
    M30,
    #[serde(rename = "1h")]
    H1,
    #[serde(rename = "4h")]
    H4,
    /// A day of UTC, as Hyperliquid cuts it.
    #[serde(rename = "1d")]
    D1,
}

impl Interval {
    pub const ALL: [Interval; 7] = [
        Interval::M1,
        Interval::M5,
        Interval::M15,
        Interval::M30,
        Interval::H1,
        Interval::H4,
        Interval::D1,
    ];

    /// The interval as Hyperliquid writes it (`"1m"`, `"5m"`, `"15m"`, `"30m"`, `"1h"`, `"4h"`,
    /// `"1d"`).
    pub fn as_str(self) -> &'static str {
        match self {
            Interval::M1 => "1m",
            Interval::M5 => "5m",
            Interval::M15 => "15m",
            Interval::M30 => "30m",
            Interval::H1 => "1h",
            Interval::H4 => "4h",
            Interval::D1 => "1d",
        }
    }

    pub fn ms(self) -> u64 {
        match self {
            Interval::M1 => 60_000,
            Interval::M5 => 300_000,
            Interval::M15 => 900_000,
            Interval::M30 => 1_800_000,
            Interval::H1 => 3_600_000,
            Interval::H4 => 14_400_000,
            Interval::D1 => 86_400_000,
        }
    }

    pub fn parse(text: &str) -> Option<Interval> {
        Interval::ALL.into_iter().find(|i| i.as_str() == text)
    }
}

impl std::fmt::Display for Interval {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One candle. Serialized for the browser and the automation API as `{t, o, h, l, c, v, n}`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Candle {
    /// open time, epoch ms
    pub t: u64,
    pub o: f64,
    pub h: f64,
    pub l: f64,
    pub c: f64,
    /// volume in base units
    pub v: f64,
    /// number of trades
    pub n: u64,
}

/// A number the exchange may send as a string (`"89012.5"`) or as a JSON number.
fn number(value: &Value) -> Option<f64> {
    let parsed = match value {
        Value::String(text) => text.parse::<f64>().ok()?,
        other => other.as_f64()?,
    };
    parsed.is_finite().then_some(parsed)
}

impl Candle {
    /// One candle in the wire format `{"t", "T", "s", "i", "o", "c", "h", "l", "v", "n"}`, with
    /// its market (`s`) and interval (`i`). Malformed candles (missing field, high below low,
    /// negative volume) are refused.
    pub fn from_wire(value: &Value) -> Option<(String, Option<Interval>, Candle)> {
        let candle = Candle {
            t: value["t"].as_u64()?,
            o: number(&value["o"])?,
            h: number(&value["h"])?,
            l: number(&value["l"])?,
            c: number(&value["c"])?,
            v: number(&value["v"]).unwrap_or(0.0),
            n: value["n"].as_u64().unwrap_or(0),
        };
        let sane = candle.l > 0.0
            && candle.h >= candle.l
            && (candle.l..=candle.h).contains(&candle.o)
            && (candle.l..=candle.h).contains(&candle.c)
            && candle.v >= 0.0;
        if !sane {
            return None;
        }
        let coin = value["s"].as_str().unwrap_or_default().to_string();
        let interval = value["i"].as_str().and_then(Interval::parse);
        Some((coin, interval, candle))
    }
}

/// The `candleSnapshot` request for the `count` candles that end at `end_ms`.
pub fn snapshot_request(coin: &str, interval: Interval, end_ms: u64, count: usize) -> Value {
    let start = end_ms.saturating_sub(interval.ms() * count as u64);
    range_request(coin, interval, start, end_ms)
}

/// `candleSnapshot` of the candles from `start` to `end_ms`.
pub fn range_request(coin: &str, interval: Interval, start: u64, end_ms: u64) -> Value {
    json!({ "type": "candleSnapshot", "req": { "coin": coin, "interval": interval.as_str(), "startTime": start, "endTime": end_ms } })
}

/// The answer of `candleSnapshot`: candles in time order, one per open time, malformed ones
/// dropped.
pub fn parse_snapshot(value: &Value) -> Vec<Candle> {
    let mut candles: Vec<Candle> = value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(Candle::from_wire)
                .map(|(_, _, c)| c)
                .collect()
        })
        .unwrap_or_default();
    candles.sort_by_key(|c| c.t);
    candles.dedup_by_key(|c| c.t);
    candles
}

/// The candles of one market and interval: history first, then the stream updates the candle
/// being built and opens the next one. Never holds more than `cap` candles.
#[derive(Debug, Clone)]
pub struct CandleSeries {
    pub coin: String,
    pub interval: Interval,
    cap: usize,
    candles: VecDeque<Candle>,
}

impl CandleSeries {
    pub fn new(coin: impl Into<String>, interval: Interval, cap: usize) -> Self {
        let cap = cap.max(2);
        CandleSeries {
            coin: coin.into(),
            interval,
            cap,
            candles: VecDeque::with_capacity(cap),
        }
    }

    pub fn cap(&self) -> usize {
        self.cap
    }

    pub fn len(&self) -> usize {
        self.candles.len()
    }

    pub fn is_empty(&self) -> bool {
        self.candles.is_empty()
    }

    pub fn last(&self) -> Option<&Candle> {
        self.candles.back()
    }

    pub fn iter(&self) -> impl Iterator<Item = &Candle> {
        self.candles.iter()
    }

    /// Loads history (time-ordered). Candles the stream delivered while the history was on its
    /// way are newer than it and win.
    pub fn load(&mut self, history: Vec<Candle>) {
        let streamed: Vec<Candle> = self.candles.drain(..).collect();
        for candle in history.into_iter().chain(streamed) {
            self.apply(candle);
        }
    }

    /// Puts in candles read again, which may lie between the ones held. Of two of the same time the one with more trades
    /// in it is the later look at that candle and stays.
    pub fn merge(&mut self, read: Vec<Candle>) {
        let mut all: std::collections::BTreeMap<u64, Candle> =
            self.candles.drain(..).map(|c| (c.t, c)).collect();
        for candle in read {
            let later = all
                .get(&candle.t)
                .is_none_or(|held| (candle.n, candle.v) >= (held.n, held.v));
            if later {
                all.insert(candle.t, candle);
            }
        }
        let over = all.len().saturating_sub(self.cap);
        self.candles.extend(all.into_values().skip(over));
    }

    /// Lets go of the candles before `t`.
    pub fn forget_before(&mut self, t: u64) {
        self.candles.retain(|c| c.t >= t);
    }

    /// One candle from the stream (or history). The candle being built is replaced in place; a
    /// newer one is appended (the oldest drops out beyond `cap`); a late update of an older
    /// candle replaces it if it is still held. Returns whether anything changed.
    pub fn apply(&mut self, candle: Candle) -> bool {
        match self.candles.back() {
            Some(last) if candle.t == last.t => {
                if *last == candle {
                    return false;
                }
                if let Some(slot) = self.candles.back_mut() {
                    *slot = candle;
                }
                true
            }
            Some(last) if candle.t < last.t => {
                match self.candles.iter().position(|c| c.t == candle.t) {
                    Some(index) if self.candles[index] != candle => {
                        self.candles[index] = candle;
                        true
                    }
                    _ => false,
                }
            }
            _ => {
                if self.candles.len() >= self.cap {
                    self.candles.pop_front();
                }
                self.candles.push_back(candle);
                true
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wire(t: u64, o: &str, h: &str, l: &str, c: &str) -> Value {
        json!({ "t": t, "T": t + 59_999, "s": "BTC", "i": "1m", "o": o, "c": c, "h": h, "l": l, "v": "12.5", "n": 42 })
    }

    #[test]
    fn candles_parse_snapshot_and_stream() {
        // `candleSnapshot` answers an array (prices as strings), out of order and with a repeat.
        let snapshot = json!([
            wire(120_000, "101", "103", "100.5", "102"),
            wire(60_000, "100", "101.5", "99", "101"),
            wire(60_000, "100", "101.5", "99", "101"),
            { "t": 180_000, "o": "102", "h": "101", "l": "103", "c": "102" }, // high below low: refused
            { "t": 240_000, "o": "1" }, // incomplete: refused
        ]);
        let candles = parse_snapshot(&snapshot);
        assert_eq!(candles.len(), 2);
        assert_eq!(
            candles[0],
            Candle {
                t: 60_000,
                o: 100.0,
                h: 101.5,
                l: 99.0,
                c: 101.0,
                v: 12.5,
                n: 42
            }
        );
        assert_eq!(candles[1].t, 120_000);

        // The stream sends one candle per message; numbers may come as JSON numbers too.
        let (coin, interval, candle) = Candle::from_wire(&json!({ "t": 180_000, "T": 239_999, "s": "xyz:NVDA", "i": "5m", "o": 130.5, "c": 130.6, "h": 130.9, "l": 130.1, "v": 77, "n": 3 })).unwrap();
        assert_eq!((coin.as_str(), interval), ("xyz:NVDA", Some(Interval::M5)));
        assert_eq!(candle.c, 130.6);

        // The request asks for exactly `count` intervals ending now.
        let request = snapshot_request("BTC", Interval::M15, 10_000_000, 4);
        assert_eq!(
            request,
            json!({ "type": "candleSnapshot", "req": { "coin": "BTC", "interval": "15m", "startTime": 6_400_000, "endTime": 10_000_000 } })
        );
        assert_eq!(Interval::parse("1h"), Some(Interval::H1));
        assert_eq!(Interval::parse("4h"), Some(Interval::H4));
        assert_eq!(Interval::H4.ms(), 4 * Interval::H1.ms());
        assert_eq!(Interval::H4.to_string(), "4h");
        // the daily one: a year of history in one request, and its candle on the stream is known
        assert_eq!(Interval::parse("1d"), Some(Interval::D1));
        assert_eq!(
            serde_json::from_value::<Interval>(json!("1d")).unwrap(),
            Interval::D1
        );
        let day = Interval::D1.ms();
        let ask = snapshot_request("BTC", Interval::D1, 400 * day, DEFAULT_CANDLE_CAP);
        assert_eq!(
            (&ask["req"]["interval"], &ask["req"]["startTime"]),
            (&json!("1d"), &json!(40 * day))
        );
        let (_, interval, open) = Candle::from_wire(&json!({ "t": 400 * day, "T": 401 * day - 1, "s": "BTC", "i": "1d", "o": "100", "c": "104", "h": "110", "l": "95", "v": "9", "n": 7 })).unwrap();
        assert_eq!((interval, open.t % day), (Some(Interval::D1), 0));
        assert_eq!(Interval::parse("2h"), None);
        assert_eq!(serde_json::to_string(&Interval::M15).unwrap(), "\"15m\"");
    }

    #[test]
    fn candles_read_again_go_between_the_ones_held() {
        let candle = |i: u64, n: u64| Candle {
            t: i * 60_000,
            o: 1.0,
            h: 1.0,
            l: 1.0,
            c: 1.0,
            v: n as f64,
            n,
        };
        let mut series = CandleSeries::new("BTC", Interval::M1, 5);
        // 3 was left half built, 4 and 5 were never seen, 6 is being built and is newer than the read
        for held in [candle(1, 60), candle(2, 60), candle(3, 20), candle(6, 9)] {
            series.apply(held);
        }
        series.merge(vec![
            candle(3, 60),
            candle(4, 60),
            candle(5, 60),
            candle(6, 5),
        ]);
        let held: Vec<(u64, u64)> = series.iter().map(|c| (c.t / 60_000, c.n)).collect();
        assert_eq!(held, vec![(2, 60), (3, 60), (4, 60), (5, 60), (6, 9)]);
    }

    #[test]
    fn candles_buffer_is_bounded() {
        let candle = |t: u64, c: f64| Candle {
            t,
            o: 100.0,
            h: 100.0f64.max(c),
            l: 100.0f64.min(c),
            c,
            v: 1.0,
            n: 1,
        };
        let mut series = CandleSeries::new("BTC", Interval::M1, 5);
        // The stream may arrive before the history: the history is merged under it.
        assert!(series.apply(candle(600_000, 105.0)));
        series.load(
            (1..=9)
                .map(|i| candle(i * 60_000, 100.0 + i as f64))
                .collect(),
        );
        assert_eq!(series.len(), 5, "never more than the cap");
        assert_eq!(
            series.iter().map(|c| c.t / 60_000).collect::<Vec<_>>(),
            vec![6, 7, 8, 9, 10]
        );
        assert_eq!(
            series.last().unwrap().c,
            105.0,
            "the streamed candle (newer than the history) survives"
        );

        // The candle being built is replaced in place; an unchanged repeat changes nothing.
        assert!(series.apply(candle(600_000, 106.0)));
        assert!(!series.apply(candle(600_000, 106.0)));
        assert_eq!(series.len(), 5);
        // The next candle opens, the oldest drops out.
        assert!(series.apply(candle(660_000, 107.0)));
        assert_eq!(series.iter().next().unwrap().t, 420_000);
        // A late correction of a held candle applies; one older than everything held is ignored.
        assert!(series.apply(candle(480_000, 99.0)));
        assert!(!series.apply(candle(60_000, 1.0)));
        assert_eq!(series.len(), 5);

        // A long-running chart stays flat.
        for i in 12..10_000u64 {
            series.apply(candle(i * 60_000, 100.0));
        }
        assert_eq!(series.len(), series.cap());
    }
}
