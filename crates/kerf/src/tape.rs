//! The trade tape of the selected market: the last prints and a rolling buy / sell delta.
//!
//! Fed from the public `trades` stream the core already follows for its engines. Everything is
//! bounded: 200 prints, five minutes of one-second buckets, a short memory of trade ids.

use hl_core::ws::Trade;
use hl_engines::BoundedSet;
use rust_decimal::Decimal;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::VecDeque;

/// Prints kept, here and in the browser.
pub const TAPE_KEEP: usize = 200;
/// The longer delta window, in seconds: one bucket per second is kept this long.
const CVD_WINDOW_S: u64 = 300;
const CVD_SHORT_S: u64 = 60;
/// Trade ids remembered to drop a print delivered twice (a resubscription replays recent ones).
const SEEN_TIDS: usize = 1_024;

#[derive(Debug, Clone, PartialEq)]
struct Print {
    t_ms: u64,
    px: Decimal,
    sz: Decimal,
    /// the buyer was the aggressor
    buy: bool,
}

impl Print {
    fn wire(&self) -> Value {
        json!([
            self.t_ms,
            hl_core::px::wire(self.px),
            hl_core::px::wire(self.sz),
            if self.buy { "B" } else { "A" }
        ])
    }
}

/// Aggressive buy and sell notional of one second.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Bucket {
    second: u64,
    buy_usd: f64,
    sell_usd: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize)]
pub struct Flow {
    pub buy: f64,
    pub sell: f64,
}

/// Buy / sell notional over the last minute and the last five minutes.
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize)]
pub struct Cvd {
    pub m1: Flow,
    pub m5: Flow,
}

pub struct Tape {
    coin: String,
    prints: VecDeque<Print>,
    /// prints at the back of `prints` the browser has not been sent yet
    unsent: usize,
    buckets: VecDeque<Bucket>,
    seen: BoundedSet<u64>,
    /// the delta last sent, to send it again only when it changed
    sent_cvd: Cvd,
}

impl Default for Tape {
    fn default() -> Self {
        Tape::new()
    }
}

impl Tape {
    pub fn new() -> Self {
        Tape {
            coin: String::new(),
            prints: VecDeque::new(),
            unsent: 0,
            buckets: VecDeque::new(),
            seen: BoundedSet::new(SEEN_TIDS),
            sent_cvd: Cvd::default(),
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.prints.len()
    }

    #[cfg(test)]
    fn is_empty(&self) -> bool {
        self.prints.is_empty()
    }

    /// Another market was selected: its tape starts empty.
    pub fn follow(&mut self, coin: &str) {
        if self.coin == coin {
            return;
        }
        *self = Tape::new();
        self.coin = coin.to_string();
    }

    /// A public print. Other markets, replays and unusable values are ignored.
    pub fn on_trade(&mut self, trade: &Trade, now_ms: u64) {
        if trade.coin != self.coin
            || self.coin.is_empty()
            || trade.px <= Decimal::ZERO
            || trade.sz <= Decimal::ZERO
        {
            return;
        }
        let buy = match trade.side.as_str() {
            "B" => true,
            "A" => false,
            _ => return,
        };
        if !self.seen.insert(trade.tid) {
            return;
        }
        if self.prints.len() >= TAPE_KEEP {
            self.prints.pop_front();
        }
        self.prints.push_back(Print {
            t_ms: trade.time,
            px: trade.px,
            sz: trade.sz,
            buy,
        });
        self.unsent = (self.unsent + 1).min(TAPE_KEEP);

        let usd = hl_core::px::to_f64(trade.px) * hl_core::px::to_f64(trade.sz);
        if !usd.is_finite() {
            return;
        }
        // The delta counts a print at the exchange's time of it: a subscription starts with the
        // market's recent trades, which on a quiet market can be hours old. A time from the future
        // (a clock far off) counts as now.
        let at = if trade.time > 0 && trade.time <= now_ms.saturating_add(60_000) {
            trade.time
        } else {
            now_ms
        };
        let (second, now_second) = (at / 1_000, now_ms / 1_000);
        if second + CVD_WINDOW_S <= now_second {
            return;
        }
        match self.buckets.binary_search_by_key(&second, |b| b.second) {
            Ok(at) => {
                let bucket = &mut self.buckets[at];
                if buy {
                    bucket.buy_usd += usd;
                } else {
                    bucket.sell_usd += usd;
                }
            }
            Err(at) => self.buckets.insert(
                at,
                Bucket {
                    second,
                    buy_usd: if buy { usd } else { 0.0 },
                    sell_usd: if buy { 0.0 } else { usd },
                },
            ),
        }
        self.trim(now_second);
    }

    fn trim(&mut self, second: u64) {
        while self
            .buckets
            .front()
            .is_some_and(|b| b.second + CVD_WINDOW_S <= second)
        {
            self.buckets.pop_front();
        }
    }

    pub fn cvd(&self, now_ms: u64) -> Cvd {
        let second = now_ms / 1_000;
        let mut cvd = Cvd::default();
        for bucket in self.buckets.iter().rev() {
            let age = second.saturating_sub(bucket.second);
            if age >= CVD_WINDOW_S {
                break;
            }
            cvd.m5.buy += bucket.buy_usd;
            cvd.m5.sell += bucket.sell_usd;
            if age < CVD_SHORT_S {
                cvd.m1.buy += bucket.buy_usd;
                cvd.m1.sell += bucket.sell_usd;
            }
        }
        cvd
    }

    /// The whole tape, for a browser that just connected or switched market.
    pub fn init_message(&mut self, now_ms: u64) -> Value {
        self.unsent = 0;
        self.trim(now_ms / 1_000);
        self.sent_cvd = self.cvd(now_ms);
        json!({ "t": "tape_init", "coin": self.coin, "prints": self.prints.iter().map(Print::wire).collect::<Vec<_>>(), "cvd": self.sent_cvd })
    }

    /// What changed since the last message: the new prints, or just the delta when old volume
    /// left its window. `None` when there is nothing to say.
    pub fn update_message(&mut self, now_ms: u64) -> Option<Value> {
        if self.coin.is_empty() {
            return None;
        }
        self.trim(now_ms / 1_000);
        let cvd = self.cvd(now_ms);
        if self.unsent == 0 && cvd == self.sent_cvd {
            return None;
        }
        let from = self.prints.len() - self.unsent.min(self.prints.len());
        let prints: Vec<Value> = self.prints.iter().skip(from).map(Print::wire).collect();
        self.unsent = 0;
        self.sent_cvd = cvd;
        Some(json!({ "t": "tape", "coin": self.coin, "prints": prints, "cvd": cvd }))
    }

    /// Sizes of the collections, for the soak test's "nothing grows" check.
    pub fn footprint(&self) -> (usize, usize, usize) {
        (self.prints.len(), self.buckets.len(), self.seen.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    fn trade(coin: &str, side: &str, px: &str, sz: &str, time: u64, tid: u64) -> Trade {
        Trade {
            coin: coin.into(),
            side: side.into(),
            px: Decimal::from_str(px).unwrap(),
            sz: Decimal::from_str(sz).unwrap(),
            time,
            tid,
            users: None,
        }
    }

    #[test]
    fn tape_keeps_the_last_200_prints() {
        let mut tape = Tape::new();
        tape.follow("BTC");
        for i in 0..5_000u64 {
            tape.on_trade(
                &trade(
                    "BTC",
                    if i % 2 == 0 { "B" } else { "A" },
                    "60000",
                    "0.01",
                    1_000 + i,
                    i,
                ),
                1_000 + i,
            );
        }
        assert_eq!(tape.len(), TAPE_KEEP);
        let init = tape.init_message(6_000);
        let prints = init["prints"].as_array().unwrap();
        assert_eq!(prints.len(), TAPE_KEEP);
        assert_eq!(
            prints[0][0],
            1_000 + 4_800,
            "oldest first, the oldest kept is print 4800"
        );
        assert_eq!(prints[TAPE_KEEP - 1], json!([5_999, "60000", "0.01", "A"]));
        let (prints, buckets, seen) = tape.footprint();
        assert!(
            prints <= TAPE_KEEP && buckets <= CVD_WINDOW_S as usize && seen <= SEEN_TIDS,
            "{prints} {buckets} {seen}"
        );
    }

    #[test]
    fn tape_stays_flat_over_a_long_stream() {
        let mut tape = Tape::new();
        tape.follow("xyz:NVDA");
        let mut now = 1_700_000_000_000u64;
        for i in 0..200_000u64 {
            now += 37;
            tape.on_trade(
                &trade(
                    "xyz:NVDA",
                    if i % 3 == 0 { "A" } else { "B" },
                    "141.64",
                    "2.5",
                    now,
                    i,
                ),
                now,
            );
            if i % 5 == 0 {
                let _ = tape.update_message(now);
            }
        }
        let (prints, buckets, seen) = tape.footprint();
        assert_eq!(prints, TAPE_KEEP);
        assert!(buckets <= CVD_WINDOW_S as usize, "{buckets}");
        assert!(seen <= SEEN_TIDS, "{seen}");
    }

    #[test]
    fn other_markets_replays_and_bad_prints_ignored() {
        let mut tape = Tape::new();
        tape.on_trade(&trade("BTC", "B", "60000", "1", 1, 1), 1);
        assert!(tape.is_empty(), "nothing is followed yet");
        tape.follow("BTC");
        tape.on_trade(&trade("ETH", "B", "1700", "1", 2, 2), 2);
        tape.on_trade(&trade("BTC", "B", "60000", "1", 3, 3), 3);
        tape.on_trade(&trade("BTC", "B", "60000", "1", 3, 3), 4);
        tape.on_trade(&trade("BTC", "X", "60000", "1", 5, 5), 5);
        tape.on_trade(&trade("BTC", "A", "0", "1", 6, 6), 6);
        tape.on_trade(&trade("BTC", "A", "60000", "-1", 7, 7), 7);
        assert_eq!(tape.len(), 1);
        assert_eq!(
            tape.cvd(10).m1,
            Flow {
                buy: 60_000.0,
                sell: 0.0
            }
        );
    }

    #[test]
    fn delta_windows_roll_off() {
        let mut tape = Tape::new();
        tape.follow("BTC");
        let t0 = 1_000_000u64;
        tape.on_trade(&trade("BTC", "B", "100", "3", t0, 1), t0);
        tape.on_trade(&trade("BTC", "A", "100", "1", t0 + 500, 2), t0 + 500);
        tape.on_trade(&trade("BTC", "A", "100", "2", t0 + 90_000, 3), t0 + 90_000);
        let cvd = tape.cvd(t0 + 90_000);
        assert_eq!(
            cvd.m1,
            Flow {
                buy: 0.0,
                sell: 200.0
            },
            "the first second is older than a minute"
        );
        assert_eq!(
            cvd.m5,
            Flow {
                buy: 300.0,
                sell: 300.0
            }
        );
        let later = tape.cvd(t0 + 299_999);
        assert_eq!(
            later.m5,
            Flow {
                buy: 300.0,
                sell: 300.0
            }
        );
        let gone = tape.cvd(t0 + 300_000);
        assert_eq!(
            gone.m5,
            Flow {
                buy: 0.0,
                sell: 200.0
            },
            "five minutes on, the first second has left"
        );
        assert_eq!(tape.cvd(t0 + 600_000), Cvd::default());
    }

    /// A subscription starts with the market's recent trades. On a quiet market they can be hours
    /// old: shown on the tape, but no part of the last minute's or five minutes' delta.
    #[test]
    fn subscribe_backlog_stays_out_of_delta() {
        let mut tape = Tape::new();
        tape.follow("BTC");
        let now = 50_000_000u64;
        tape.on_trade(&trade("BTC", "A", "100", "5", now - 3 * 3_600_000, 1), now);
        tape.on_trade(&trade("BTC", "A", "100", "4", now - 301_000, 2), now);
        tape.on_trade(&trade("BTC", "B", "100", "2", now - 120_000, 3), now);
        tape.on_trade(&trade("BTC", "B", "100", "1", now - 10_000, 4), now);
        assert_eq!(tape.len(), 4, "all of them are on the tape");
        let cvd = tape.cvd(now);
        assert_eq!(
            cvd.m1,
            Flow {
                buy: 100.0,
                sell: 0.0
            }
        );
        assert_eq!(
            cvd.m5,
            Flow {
                buy: 300.0,
                sell: 0.0
            }
        );
        // out of order (a snapshot after live prints) lands in its own second, the buckets stay sorted
        tape.on_trade(&trade("BTC", "A", "100", "3", now - 30_000, 5), now);
        assert_eq!(
            tape.cvd(now).m1,
            Flow {
                buy: 100.0,
                sell: 300.0
            }
        );
        assert!(tape
            .buckets
            .iter()
            .zip(tape.buckets.iter().skip(1))
            .all(|(a, b)| a.second < b.second));
        // a time from the future counts as now; a missing one too
        tape.on_trade(&trade("BTC", "B", "100", "1", now + 3_600_000, 6), now);
        tape.on_trade(&trade("BTC", "B", "100", "1", 0, 7), now);
        assert_eq!(
            tape.cvd(now).m1,
            Flow {
                buy: 300.0,
                sell: 300.0
            }
        );
    }

    #[test]
    fn updates_carry_only_what_is_new() {
        let mut tape = Tape::new();
        tape.follow("BTC");
        assert!(tape.update_message(1_000).is_none(), "nothing yet");
        tape.on_trade(&trade("BTC", "B", "100", "1", 1_000, 1), 1_000);
        tape.on_trade(&trade("BTC", "A", "101", "2", 1_100, 2), 1_100);
        let first = tape.update_message(1_200).unwrap();
        assert_eq!(
            first["prints"],
            json!([[1_000, "100", "1", "B"], [1_100, "101", "2", "A"]])
        );
        assert_eq!(first["cvd"]["m1"], json!({ "buy": 100.0, "sell": 202.0 }));
        assert!(
            tape.update_message(1_300).is_none(),
            "nothing new and the delta is the same"
        );
        tape.on_trade(&trade("BTC", "B", "102", "1", 1_400, 3), 1_400);
        assert_eq!(
            tape.update_message(1_500).unwrap()["prints"],
            json!([[1_400, "102", "1", "B"]])
        );
        // old volume leaving the one-minute window is news too, without a print
        let rolled = tape.update_message(62_000).unwrap();
        assert_eq!(rolled["prints"], json!([]));
        assert_eq!(rolled["cvd"]["m1"], json!({ "buy": 0.0, "sell": 0.0 }));
        // a burst larger than the buffer between two messages sends the buffer, no more
        for i in 0..1_000u64 {
            tape.on_trade(
                &trade("BTC", "B", "100", "1", 70_000 + i, 100 + i),
                70_000 + i,
            );
        }
        assert_eq!(
            tape.update_message(71_000).unwrap()["prints"]
                .as_array()
                .unwrap()
                .len(),
            TAPE_KEEP
        );
    }

    #[test]
    fn switching_market_starts_an_empty_tape() {
        let mut tape = Tape::new();
        tape.follow("BTC");
        tape.on_trade(&trade("BTC", "B", "100", "1", 1_000, 1), 1_000);
        tape.follow("BTC");
        assert_eq!(tape.len(), 1, "the same market keeps its tape");
        tape.follow("ETH");
        assert!(tape.is_empty());
        assert_eq!(tape.cvd(1_000), Cvd::default());
        let init = tape.init_message(1_000);
        assert_eq!(init["coin"], "ETH");
        assert_eq!(init["prints"], json!([]));
        // the same trade id on another market is another trade
        tape.on_trade(&trade("ETH", "A", "1700", "1", 1_100, 1), 1_100);
        assert_eq!(tape.len(), 1);
    }
}
