//! The candle charts the browsers show. Each desk connection (a browser tab) has one watch: the
//! market and interval of its chart, or none. The core keeps one bounded series per market and
//! interval that at least one tab watches, so two tabs never take the chart from each other; the
//! exchange's candle stream of a market and interval is followed while a tab watches it, and a
//! tab that switches its chart or closes lets go of what it watched.

use super::CandleKey;
use hl_core::candles::{Candle, CandleSeries, Interval, DEFAULT_CANDLE_CAP};
use std::collections::{HashMap, HashSet};

/// What a watch change asks of the exchange's candle stream.
#[derive(Debug, Default, PartialEq)]
pub(super) struct StreamChange {
    /// the first tab on this market and interval: follow its stream
    pub subscribe: Option<CandleKey>,
    /// the last tab left this market and interval: stop following it
    pub unsubscribe: Option<CandleKey>,
}

#[derive(Debug, Default)]
pub(super) struct CandleWatches {
    /// the chart each desk connection shows
    watches: HashMap<u64, CandleKey>,
    /// one series per chart some connection shows
    series: HashMap<CandleKey, CandleSeries>,
    /// series the stream changed since the last push
    dirty: HashSet<CandleKey>,
    /// why the history download of a chart failed: the chart says so and offers a retry. Goes with the series.
    failed: HashMap<CandleKey, String>,
}

impl CandleWatches {
    /// Connection `session` shows `key` from now on (`None`: no chart). A series is made for a
    /// chart nobody showed yet, and dropped with the last connection that showed it.
    pub fn watch(&mut self, session: u64, key: Option<CandleKey>) -> StreamChange {
        let before = self.watches.get(&session).cloned();
        if before == key {
            return StreamChange::default();
        }
        match &key {
            Some(key) => self.watches.insert(session, key.clone()),
            None => self.watches.remove(&session),
        };
        let mut change = StreamChange::default();
        if let Some(old) = before {
            if !self.watches.values().any(|k| *k == old) {
                self.series.remove(&old);
                self.dirty.remove(&old);
                self.failed.remove(&old);
                change.unsubscribe = Some(old);
            }
        }
        if let Some(new) = key {
            if !self.series.contains_key(&new) {
                self.series.insert(
                    new.clone(),
                    CandleSeries::new(new.0.clone(), new.1, DEFAULT_CANDLE_CAP),
                );
                change.subscribe = Some(new);
            }
        }
        change
    }

    /// A connection closed: its chart goes with it.
    pub fn end(&mut self, session: u64) -> StreamChange {
        self.watch(session, None)
    }

    pub fn series(&self, key: &CandleKey) -> Option<&CandleSeries> {
        self.series.get(key)
    }

    pub fn series_mut(&mut self, key: &CandleKey) -> Option<&mut CandleSeries> {
        self.series.get_mut(key)
    }

    /// The history download of a shown chart failed (`Some(why)`) or went well (`None`).
    pub fn set_failed(&mut self, key: &CandleKey, why: Option<String>) {
        match why {
            Some(why) if self.series.contains_key(key) => {
                self.failed.insert(key.clone(), why);
            }
            _ => {
                self.failed.remove(key);
            }
        }
    }

    pub fn failed(&self, key: &CandleKey) -> Option<&str> {
        self.failed.get(key).map(String::as_str)
    }

    /// Whether the chart's last download failed, forgetting that: a chart that asks for its
    /// history again (Retry) is no longer a failed one while the new download runs.
    pub fn take_failed(&mut self, key: &CandleKey) -> bool {
        self.failed.remove(key).is_some()
    }

    /// A candle from the stream: every series of its market takes it (of its interval only, when
    /// the stream names one). Returns whether any series changed.
    pub fn apply(&mut self, coin: &str, interval: Option<Interval>, candle: Candle) -> bool {
        let mut changed = false;
        for (key, series) in self.series.iter_mut() {
            if key.0 == coin && interval.is_none_or(|i| i == key.1) && series.apply(candle) {
                self.dirty.insert(key.clone());
                changed = true;
            }
        }
        changed
    }

    /// The series changed since the last call.
    pub fn take_dirty(&mut self) -> Vec<CandleKey> {
        self.dirty.drain().collect()
    }

    /// Every series within its bound (the tests' check).
    #[cfg(test)]
    pub fn bounded(&self) -> bool {
        self.series.len() <= self.watches.len().max(1)
            && self.series.values().all(|s| s.len() <= s.cap())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::{offline_core, ApiRequest, WsEvent};
    use serde_json::Value;
    use std::sync::Arc;
    use tokio::sync::broadcast;

    fn key(coin: &str, interval: Interval) -> CandleKey {
        (coin.to_string(), interval)
    }

    fn candle(t: u64, c: f64) -> Candle {
        Candle {
            t,
            o: c,
            h: c,
            l: c,
            c,
            v: 1.0,
            n: 1,
        }
    }

    #[test]
    fn two_tabs_keep_their_own_charts() {
        let mut watches = CandleWatches::default();
        assert_eq!(
            watches.watch(1, Some(key("BTC", Interval::M1))).subscribe,
            Some(key("BTC", Interval::M1))
        );
        assert_eq!(
            watches.watch(2, Some(key("BTC", Interval::M5))).subscribe,
            Some(key("BTC", Interval::M5))
        );
        // the second tab moves on: the first tab's chart stays where it was
        let change = watches.watch(2, Some(key("ETH", Interval::M5)));
        assert_eq!(
            change,
            StreamChange {
                subscribe: Some(key("ETH", Interval::M5)),
                unsubscribe: Some(key("BTC", Interval::M5))
            }
        );
        assert!(watches.series(&key("BTC", Interval::M1)).is_some());
        assert!(watches.series(&key("BTC", Interval::M5)).is_none());
        assert!(watches.bounded());
    }

    #[test]
    fn chart_followed_until_last_tab_leaves() {
        let mut watches = CandleWatches::default();
        let btc = key("BTC", Interval::M1);
        assert_eq!(
            watches.watch(1, Some(btc.clone())).subscribe,
            Some(btc.clone())
        );
        assert_eq!(
            watches.watch(2, Some(btc.clone())),
            StreamChange::default(),
            "already followed"
        );
        watches
            .series_mut(&btc)
            .unwrap()
            .apply(candle(60_000, 10.0));
        assert_eq!(
            watches.watch(1, None),
            StreamChange::default(),
            "tab 2 still shows it"
        );
        assert_eq!(watches.series(&btc).unwrap().len(), 1, "its candles stay");
        // the same watch again changes nothing
        assert_eq!(watches.watch(2, Some(btc.clone())), StreamChange::default());
        assert_eq!(
            watches.end(2).unsubscribe,
            Some(btc.clone()),
            "the last tab closed"
        );
        assert!(watches.series(&btc).is_none());
        assert_eq!(
            watches.end(3),
            StreamChange::default(),
            "a connection that showed nothing"
        );
    }

    #[test]
    fn streamed_candle_reaches_every_chart() {
        let mut watches = CandleWatches::default();
        watches.watch(1, Some(key("BTC", Interval::M1)));
        watches.watch(2, Some(key("BTC", Interval::M5)));
        watches.watch(3, Some(key("ETH", Interval::M1)));
        // the stream names its interval: that chart only
        assert!(watches.apply("BTC", Some(Interval::M5), candle(300_000, 10.0)));
        assert_eq!(watches.take_dirty(), vec![key("BTC", Interval::M5)]);
        assert!(watches
            .series(&key("BTC", Interval::M1))
            .unwrap()
            .is_empty());
        // no interval named: every chart of the market
        assert!(watches.apply("BTC", None, candle(600_000, 11.0)));
        let mut dirty = watches.take_dirty();
        dirty.sort_by_key(|k| k.1.ms());
        assert_eq!(
            dirty,
            vec![key("BTC", Interval::M1), key("BTC", Interval::M5)]
        );
        assert!(watches.take_dirty().is_empty(), "taken once");
        assert!(
            !watches.apply("SOL", None, candle(60_000, 1.0)),
            "nobody shows SOL"
        );
        assert!(watches
            .series(&key("ETH", Interval::M1))
            .unwrap()
            .is_empty());
    }

    fn messages(ui: &mut broadcast::Receiver<Arc<str>>, kind: &str) -> Vec<Value> {
        let mut found = Vec::new();
        while let Ok(text) = ui.try_recv() {
            let value: Value = serde_json::from_str(&text).unwrap();
            if value["t"] == kind {
                found.push(value);
            }
        }
        found
    }

    /// v1.2.3: a market whose `candleSnapshot` answers `[]` (HTTP 200) and one whose download
    /// failed looked the same as one still loading: an empty `candles_init`, the first of them
    /// sent before the exchange was even asked. The chart said "loading" for ever. Now every
    /// `candles_init` says where the history stands, and a failure is pushed.
    #[test]
    fn candles_init_tells_loading_from_empty_from_failed() {
        let (mut core, _rx, mut ui) = offline_core(4);
        // a core with a market data connection; the download is held in flight (no request is made)
        core.offline = false;
        let empty_market = core.universe.markets[0].coin.clone();
        let down_market = core.universe.markets[2].coin.clone();
        for coin in [&empty_market, &down_market] {
            core.candle_waiters
                .insert((coin.clone(), Interval::M1), Vec::new());
            core.on_api(ApiRequest::CandleWatch {
                session: 1 + (coin == &down_market) as u64,
                watch: Some((coin.clone(), Interval::M1)),
            })
            .unwrap();
        }
        let inits = messages(&mut ui, "candles_init");
        assert_eq!(inits.len(), 2);
        for init in &inits {
            assert_eq!(init["history"], "loading", "asked, no answer yet: {init}");
            assert_eq!(init["candles"], serde_json::json!([]));
            assert!(init["error"].is_null());
        }
        // the exchange answers `[]`: ready, and no candles
        core.on_candles_fetched(empty_market.clone(), Interval::M1, Ok(Vec::new()));
        let inits = messages(&mut ui, "candles_init");
        assert_eq!(inits.len(), 1);
        assert_eq!(inits[0]["coin"], empty_market.as_str());
        assert_eq!(
            inits[0]["history"], "ready",
            "answered, nothing traded: {}",
            inits[0]
        );
        assert_eq!(inits[0]["candles"], serde_json::json!([]));
        // the other download fails: pushed, with why
        core.on_candles_fetched(down_market.clone(), Interval::M1, Err("HTTP 429".into()));
        let inits = messages(&mut ui, "candles_init");
        assert_eq!(inits.len(), 1);
        assert_eq!(inits[0]["coin"], down_market.as_str());
        assert_eq!(inits[0]["history"], "failed");
        assert!(inits[0]["error"].as_str().unwrap().contains("HTTP 429"));
        // Retry: the same watch asked for again. The failure is forgotten and the download starts
        // again (held in flight here); a chart that did not fail is not downloaded twice
        let down = (down_market.clone(), Interval::M1);
        assert_eq!(core.candle_history(&down).0, "failed");
        core.candle_waiters.insert(down.clone(), Vec::new());
        core.on_api(ApiRequest::CandleWatch {
            session: 2,
            watch: Some(down.clone()),
        })
        .unwrap();
        let inits = messages(&mut ui, "candles_init");
        assert_eq!(inits.len(), 1);
        assert_eq!(inits[0]["history"], "loading", "{}", inits[0]);
        assert!(core.candles.failed(&down).is_none());
        assert!(!core
            .candles
            .take_failed(&(empty_market.clone(), Interval::M1)));
        // the chart goes with its last tab, and so does a failure
        core.candles
            .set_failed(&down, Some("a failure the chart keeps".into()));
        core.on_api(ApiRequest::CandleSessionEnd(2)).unwrap();
        assert!(core.candles.failed(&down).is_none());
        // a source that is offline says so instead of "no trades"
        core.offline = true;
        assert_eq!(
            core.candle_history(&(empty_market, Interval::M1)).0,
            "failed"
        );
    }

    /// Seen with two tabs open: a chart change in one sent the other back to "loading", whatever
    /// market or interval it showed, and stopped its live candle.
    #[test]
    fn chart_change_leaves_other_tabs_alone() {
        let (mut core, _rx, mut ui) = offline_core(4);
        let a = core.universe.markets[0].coin.clone();
        let b = core.universe.markets[2].coin.clone();
        core.on_api(ApiRequest::CandleWatch {
            session: 1,
            watch: Some((a.clone(), Interval::M1)),
        })
        .unwrap();
        core.on_api(ApiRequest::CandleWatch {
            session: 2,
            watch: Some((b.clone(), Interval::M5)),
        })
        .unwrap();
        let inits = messages(&mut ui, "candles_init");
        assert_eq!(
            inits
                .iter()
                .map(|m| (
                    m["coin"].as_str().unwrap().to_string(),
                    m["interval"].as_str().unwrap().to_string()
                ))
                .collect::<Vec<_>>(),
            vec![(a.clone(), "1m".to_string()), (b.clone(), "5m".to_string())]
        );
        // tab 2's live candle moves; tab 1's chart is still followed and gets its own
        core.on_ws(WsEvent::Candle {
            coin: a.clone(),
            interval: Some(Interval::M1),
            candle: candle(60_000, 10.0),
        });
        core.on_ws(WsEvent::Candle {
            coin: b.clone(),
            interval: Some(Interval::M5),
            candle: candle(300_000, 20.0),
        });
        core.on_tick();
        let pushed = messages(&mut ui, "candle");
        let mut charts: Vec<(String, String)> = pushed
            .iter()
            .map(|m| {
                (
                    m["coin"].as_str().unwrap().to_string(),
                    m["interval"].as_str().unwrap().to_string(),
                )
            })
            .collect();
        charts.sort();
        let mut wanted = vec![(a.clone(), "1m".to_string()), (b.clone(), "5m".to_string())];
        wanted.sort();
        assert_eq!(charts, wanted);
        // tab 2 switches to another chart: nothing is said about tab 1's, which keeps its candles
        core.on_api(ApiRequest::CandleWatch {
            session: 2,
            watch: Some((b.clone(), Interval::H1)),
        })
        .unwrap();
        let inits = messages(&mut ui, "candles_init");
        assert_eq!(inits.len(), 1);
        assert_eq!(
            (
                inits[0]["coin"].as_str().unwrap(),
                inits[0]["interval"].as_str().unwrap()
            ),
            (b.as_str(), "1h")
        );
        assert_eq!(
            core.candles
                .series(&(a.clone(), Interval::M1))
                .unwrap()
                .len(),
            1
        );
        // tab 2 closes: its chart goes, tab 1's stays
        core.on_api(ApiRequest::CandleSessionEnd(2)).unwrap();
        assert!(core.candles.series(&(b, Interval::H1)).is_none());
        assert!(core.candles.series(&(a, Interval::M1)).is_some());
        assert!(core.candles.bounded());
    }
}
