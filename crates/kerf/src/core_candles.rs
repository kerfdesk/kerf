// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The candle charts the browsers show. Each desk connection (a browser tab) has one watch: the
//! market and interval of its chart, or none. The core keeps one bounded series per market and
//! interval that at least one tab watches, so two tabs never take the chart from each other; the
//! exchange's candle stream of a market and interval is followed while a tab watches it, and a
//! tab that switches its chart or closes lets go of what it watched.

//!
//! A chart outlives the core that opened it: connecting a wallet and opening the LIVE lock start three or four cores in a
//! minute, and with the history asked for anew by each of them the owner looked at one candle for as long (26.12). What a
//! core holds of a chart is kept for the next one ([`handover::keep_candles`]), which shows it at once and reads only its
//! end, from the last candle known whole. The same end is read after the stream was away for longer than a candle.

use super::{candles, handover, now_ms, CandleKey, Core, CoreMsg, CANDLE_HISTORY, SECOND_MS};
use hl_core::candles::{Candle, CandleSeries, Interval, DEFAULT_CANDLE_CAP};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// The stream of a connection this young may not have begun yet.
const STREAM_BEGINS_MS: u64 = SECOND_MS;
/// The end of a chart that could not be read is asked for again after this long.
const END_AGAIN_MS: u64 = 10 * SECOND_MS;
/// The charts are put by for the next core this often (and when one closes, and when the core stops).
const KEEP_EVERY_MS: u64 = 10 * SECOND_MS;
/// A read that waits for room looks again at least this often: whether it is still wanted, and whether there is room.
const LOOK_AGAIN_MS: u64 = 250;

/// A read of a chart: whether it has been sent. It is given up while it waits once nobody holds this any more (the chart
/// was closed, the core stopped).
type Asked = Arc<AtomicBool>;

/// A chart whose candles from `from` on may lack something: the stream was away since.
#[derive(Debug)]
struct Behind {
    from: u64,
    /// not asked for again before this
    next_ms: u64,
    asked: Option<Asked>,
}

/// What a read of a chart brought.
#[derive(Debug)]
pub struct ChartRead {
    key: CandleKey,
    /// only its end was asked for
    end: bool,
    /// the range asked for begins here
    start: u64,
    /// when it was sent; 0: the candles are those of the core before this one
    asked_ms: u64,
    result: Result<Vec<Candle>, String>,
}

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
    /// the histories on their way
    asked: HashMap<CandleKey, Asked>,
    /// the charts whose end is to be read
    behind: HashMap<CandleKey, Behind>,
    kept_ms: u64,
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
                self.behind.remove(&old);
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
            // the stream sends the whole of the candle being built: nothing of it is missing any more
            if key.0 == coin
                && interval.is_none_or(|i| i == key.1)
                && self.behind.get(key).is_some_and(|b| b.from == candle.t)
            {
                self.behind.remove(key);
            }
        }
        changed
    }

    /// The candles of the chart from `from` on may lack something.
    fn set_behind(&mut self, key: &CandleKey, from: u64) {
        let behind = Behind {
            from,
            next_ms: 0,
            asked: None,
        };
        let known = self.behind.entry(key.clone()).or_insert(behind);
        known.from = known.from.min(from);
    }

    /// Whether something may be missing from the chart until its end is read.
    pub fn is_behind(&self, key: &CandleKey) -> bool {
        self.behind.contains_key(key)
    }

    /// The charts whose end is to be read now. While the candle that may lack something is still the one being built the
    /// stream brings the whole of it, and nothing is asked for.
    fn ends_due(&self, now: u64) -> Vec<(CandleKey, u64)> {
        let due = self.behind.iter().filter(|(key, behind)| {
            let open = now - now % key.1.ms();
            let newer = self.series.get(*key).and_then(CandleSeries::last);
            behind.asked.is_none()
                && now >= behind.next_ms
                && (open > behind.from || newer.is_some_and(|c| c.t > behind.from))
        });
        due.map(|(key, behind)| (key.clone(), behind.from))
            .collect()
    }

    /// The candles of the chart up to the last one before anything may be missing.
    fn whole(&self, key: &CandleKey) -> Vec<Candle> {
        let until = self.behind.get(key).map_or(u64::MAX, |b| b.from);
        let candles = self.series.get(key).into_iter().flat_map(|s| s.iter());
        candles.filter(|c| c.t <= until).copied().collect()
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

impl Core {
    /// A chart no tab showed yet: with the candles this process holds of it, or with a read of its history.
    pub(super) fn open_chart(&mut self, key: &CandleKey, now: u64) {
        match handover::candles(&self.client.host(), key, now) {
            Some(kept) => self.take_kept(key, &kept),
            None => self.fetch_chart(key),
        }
    }

    fn take_kept(&mut self, key: &CandleKey, kept: &[Candle]) {
        let (Some(series), Some(last)) = (self.candles.series_mut(key), kept.last()) else {
            return;
        };
        series.merge(kept.to_vec());
        self.candles.set_behind(key, last.t);
    }

    /// The history of a shown chart (one read in flight per market and interval).
    pub(super) fn fetch_chart(&mut self, key: &CandleKey) {
        if self.offline || self.candle_waiters.contains_key(key) {
            return;
        }
        self.candle_waiters.insert(key.clone(), Vec::new());
        let asked = Asked::default();
        self.read_chart(key, None, &asked);
        self.candles.asked.insert(key.clone(), asked);
    }

    /// The chart is closed: its history, if it still waits for room, is not read, and the next chart is not behind it.
    pub(super) fn drop_unsent_chart(&mut self, key: &CandleKey) {
        let unsent = self.candles.asked.get(key);
        let unsent = unsent.is_some_and(|asked| !asked.load(Ordering::Acquire));
        // (a script may wait for the same candles)
        if unsent && self.candle_waiters.get(key).is_some_and(Vec::is_empty) {
            self.candles.asked.remove(key);
            self.candle_waiters.remove(key);
        }
    }

    /// Reads a chart, whole or `from` a candle on. It is the first of the reads that are not about money, and the 8 s its
    /// answer may take begin when it is sent.
    fn read_chart(&self, key: &CandleKey, from: Option<u64>, asked: &Asked) {
        let (client, tx, key) = (self.client.clone(), self.tx.clone(), key.clone());
        let asked = Arc::downgrade(asked);
        tokio::spawn(async move {
            let host = client.host();
            let mut first = None;
            let read = loop {
                let Some(asked) = asked.upgrade() else {
                    return;
                };
                let now = now_ms();
                // the core before this one had asked too, and its answer came meanwhile
                let kept = first.as_ref().filter(|_| from.is_none());
                if let Some(kept) = kept.and_then(|_| handover::candles(&host, &key, now)) {
                    break ChartRead {
                        key,
                        end: false,
                        start: 0,
                        asked_ms: 0,
                        result: Ok(kept.as_ref().clone()),
                    };
                }
                let oldest = now.saturating_sub(key.1.ms() * CANDLE_HISTORY as u64);
                let start = from.unwrap_or(0).max(oldest);
                let request = candles::range_request(&key.0, key.1, start, now.max(start));
                if let Some(wait) = client.chart_wait(&request) {
                    if first.is_none() {
                        first = Some(client.chart_first(&request));
                        tracing::info!(
                            "the candles of {} {} wait for room in this minute's requests: they go first, in {} s",
                            key.0,
                            key.1,
                            wait.div_ceil(1_000)
                        );
                    }
                    drop(asked);
                    tokio::time::sleep(Duration::from_millis(wait.clamp(50, LOOK_AGAIN_MS))).await;
                    continue;
                }
                asked.store(true, Ordering::Release);
                let result = match client.info_chart::<Value>(request).await {
                    Ok(value) => Ok(candles::parse_snapshot(&value)),
                    Err(hl_core::Error::Http(why)) => Err(why),
                    Err(error) => Err(error.to_string()),
                };
                if let (None, Ok(candles)) = (from, &result) {
                    // kept from here: the core that asked may be gone
                    handover::keep_candles(&host, &key, candles.clone(), now_ms());
                }
                break ChartRead {
                    key,
                    end: from.is_some(),
                    start,
                    asked_ms: now,
                    result,
                };
            };
            let _ = tx.send(CoreMsg::ChartRead(read));
        });
    }

    pub(super) fn on_chart_read(&mut self, read: ChartRead) {
        let ChartRead {
            key,
            end,
            start,
            asked_ms,
            result,
        } = read;
        // whether the stream has carried the chart since the read was sent
        let followed =
            self.ws_connected && asked_ms.saturating_sub(self.connected_ms) >= STREAM_BEGINS_MS;
        if end {
            self.on_chart_end(&key, start, followed, result);
            return;
        }
        self.candles.asked.remove(&key);
        let last = result.as_ref().ok().and_then(|c| c.last()).map(|c| c.t);
        let streamed = self.candles.series(&key);
        let streamed = streamed.is_some_and(|s| s.iter().any(|c| Some(c.t) == last));
        self.on_candles_fetched(key.0.clone(), key.1, result);
        if let Some(last) = last.filter(|_| !followed && !streamed) {
            if self.candles.series(&key).is_some() {
                self.candles.set_behind(&key, last);
            }
        }
    }

    /// The end of a chart was read (or not): it goes in where candles are missing.
    fn on_chart_end(
        &mut self,
        key: &CandleKey,
        start: u64,
        followed: bool,
        result: Result<Vec<Candle>, String>,
    ) {
        let now = now_ms();
        let Some(behind) = self.candles.behind.get_mut(key) else {
            return; // closed meanwhile, or the stream brought what was missing
        };
        behind.asked = None;
        let read = match result {
            Ok(read) => read,
            Err(why) => {
                behind.next_ms = now + END_AGAIN_MS;
                tracing::info!(
                    "the end of the chart {} {} was not read: {why}",
                    key.0,
                    key.1
                );
                return;
            }
        };
        let from = behind.from;
        if followed {
            self.candles.behind.remove(key);
        } else if let Some(last) = read.last() {
            behind.from = last.t.max(from);
        }
        if let Some(series) = self.candles.series_mut(key) {
            if start > from {
                // away for longer than the chart is long: what it held does not reach what was read
                series.forget_before(start);
            }
            series.merge(read);
        }
        self.push_candles_init(key);
    }

    /// A script's read of candles; a chart opened meanwhile waits for it too, and asks for itself when it fails.
    pub(super) fn on_script_candles(
        &mut self,
        coin: String,
        interval: Interval,
        result: Result<Vec<Candle>, String>,
    ) {
        let key = (coin.clone(), interval);
        let shown = self.candles.series(&key).is_some();
        let (failed, last) = match &result {
            Ok(candles) => (false, candles.last().map(|c| c.t)),
            Err(_) => (true, None),
        };
        self.on_candles_fetched(coin, interval, result);
        if shown && failed {
            self.candles.take_failed(&key);
            self.fetch_chart(&key);
            self.push_candles_init(&key);
        } else if let Some(last) = last.filter(|_| shown) {
            self.candles.set_behind(&key, last);
        }
    }

    /// The stream is back: what it did not carry meanwhile is missing from every chart.
    pub(super) fn charts_reconnected(&mut self) {
        let shown: Vec<(CandleKey, u64)> = self
            .candles
            .series
            .iter()
            .filter(|(key, _)| !self.candle_waiters.contains_key(*key))
            .filter_map(|(key, series)| Some((key.clone(), series.last()?.t)))
            .collect();
        for (key, last) in shown {
            self.candles.set_behind(&key, last);
        }
    }

    /// Once a second: the ends that are missing are read, and the charts put by for the next core.
    pub(super) fn charts_second(&mut self, now: u64) {
        if self.offline {
            return;
        }
        if now.saturating_sub(self.candles.kept_ms) >= KEEP_EVERY_MS {
            self.keep_charts(now);
        }
        if !self.ws_connected || now.saturating_sub(self.connected_ms) < STREAM_BEGINS_MS {
            return;
        }
        for (key, from) in self.candles.ends_due(now) {
            let asked = Asked::default();
            self.read_chart(&key, Some(from), &asked);
            if let Some(behind) = self.candles.behind.get_mut(&key) {
                behind.asked = Some(asked);
            }
        }
    }

    /// The charts shown, as far as they are whole, for the core after this one and for a chart opened again.
    pub(super) fn keep_charts(&mut self, now: u64) {
        if self.offline {
            return;
        }
        self.candles.kept_ms = now;
        let host = self.client.host();
        for key in self.candles.series.keys() {
            // (a history on its way or failed: the few candles of the stream are no chart)
            if self.candle_waiters.contains_key(key) || self.candles.failed(key).is_some() {
                continue;
            }
            handover::keep_candles(&host, key, self.candles.whole(key), now);
        }
    }

    /// In how many ms the history a chart waits for is asked for, when this minute has no room for it now.
    pub(super) fn chart_wait_ms(&self, key: &CandleKey) -> Option<u64> {
        let asked = self.candles.asked.get(key)?;
        if asked.load(Ordering::Acquire) {
            return None;
        }
        let request = candles::snapshot_request(&key.0, key.1, now_ms(), CANDLE_HISTORY);
        self.client.chart_wait(&request)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::{offline_core, ApiRequest, WsEvent};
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

    /// The stream was away: while the candle it left is still being built the stream brings the whole of it, and nothing
    /// is read; once that candle has closed its end is read, once. What is kept for the next core stops before the gap.
    #[test]
    fn the_end_of_a_chart_is_read_only_when_a_candle_closed_unseen() {
        let minute = 60_000;
        let btc = key("BTC", Interval::M1);
        let mut watches = CandleWatches::default();
        watches.watch(1, Some(btc.clone()));
        for i in 1..=5 {
            watches.apply("BTC", None, candle(i * minute, i as f64));
        }
        watches.set_behind(&btc, 5 * minute);
        assert!(
            watches.ends_due(5 * minute + 30_000).is_empty(),
            "being built"
        );
        assert!(watches.apply("BTC", None, candle(5 * minute, 5.5)));
        assert!(watches.ends_due(6 * minute + 1).is_empty(), "seen whole");
        // this time nothing comes before it closes
        watches.set_behind(&btc, 5 * minute);
        watches.apply("BTC", None, candle(8 * minute, 8.0));
        assert_eq!(
            watches.ends_due(8 * minute + 1),
            vec![(btc.clone(), 5 * minute)]
        );
        assert_eq!(watches.whole(&btc).last().unwrap().t, 5 * minute);
        // a second gap before the first is read: from the first on
        watches.set_behind(&btc, 8 * minute);
        assert_eq!(watches.ends_due(8 * minute + 1)[0].1, 5 * minute);
        watches.behind.get_mut(&btc).unwrap().asked = Some(Asked::default());
        assert!(watches.ends_due(9 * minute).is_empty(), "on its way");
        // the chart goes, and its read with it
        let asked = Arc::downgrade(watches.behind[&btc].asked.as_ref().unwrap());
        watches.end(1);
        assert!(asked.upgrade().is_none());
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

    /// A script asked for the candles of a chart the desk shows, and got them with the hole a lost connection had left:
    /// until the end of the chart is read the exchange is asked, and its answer finishes the candle left half built.
    #[test]
    fn a_script_does_not_get_a_chart_with_a_hole_in_it() {
        let (mut core, _rx, _ui) = offline_core(4);
        core.offline = false;
        let coin = core.universe.markets[0].coin.clone();
        let btc = (coin.clone(), Interval::M1);
        core.candles.watch(1, Some(btc.clone()));
        let minute = 60_000;
        for t in [1, 2, 5] {
            core.candles.apply(&coin, None, candle(t * minute, 10.0));
        }
        let times = |answer: Value| -> Vec<u64> {
            let candles = answer["candles"].as_array().unwrap().iter();
            candles.map(|c| c["t"].as_u64().unwrap() / minute).collect()
        };
        let ask = |core: &mut Core| {
            let (reply, answer) = tokio::sync::oneshot::channel();
            core.candles_request(coin.clone(), Interval::M1, 100, reply);
            answer
        };
        // nothing is known to be missing: the chart answers
        let mut answer = ask(&mut core);
        assert_eq!(times(answer.try_recv().unwrap().unwrap()), vec![1, 2, 5]);
        core.candles.set_behind(&btc, 2 * minute);
        // (the request is held in flight here)
        core.candle_waiters.insert(btc.clone(), Vec::new());
        let mut answer = ask(&mut core);
        assert!(answer.try_recv().is_err(), "the exchange is asked");
        let whole = |t: u64| Candle {
            n: 9,
            ..candle(t * minute, 11.0)
        };
        let read = (1..=5).map(whole).collect();
        core.on_script_candles(coin.clone(), Interval::M1, Ok(read));
        assert_eq!(
            times(answer.try_recv().unwrap().unwrap()),
            vec![1, 2, 3, 4, 5]
        );
        let held = core.candles.series(&btc).unwrap();
        assert!(held.iter().all(|c| c.n == 9), "the half-built one too");
        assert_eq!(held.len(), 5);
    }

    /// A chart just opened holds the candle the stream brings long before its history (which may wait for most of a
    /// minute), and nothing else once the history could not be read: a script got that one candle as the whole chart.
    #[test]
    fn a_script_does_not_get_the_first_candle_of_a_chart_for_its_history() {
        let (mut core, _rx, _ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        let shown = (coin.clone(), Interval::M1);
        core.candles.watch(1, Some(shown.clone()));
        core.candles.apply(&coin, None, candle(5 * 60_000, 10.0));
        let ask = |core: &mut Core| {
            let (reply, answer) = tokio::sync::oneshot::channel();
            core.candles_request(coin.clone(), Interval::M1, 100, reply);
            answer
        };
        // the history is on its way: the script waits for it too
        core.offline = false;
        core.candle_waiters.insert(shown.clone(), Vec::new());
        let mut answer = ask(&mut core);
        assert!(answer.try_recv().is_err(), "not the one candle there is");
        let read = (1..=5).map(|t| candle(t * 60_000, 10.0)).collect();
        core.on_candles_fetched(coin.clone(), Interval::M1, Ok(read));
        let count = |answer: Value| answer["candles"].as_array().unwrap().len();
        assert_eq!(count(answer.try_recv().unwrap().unwrap()), 5);
        // it could not be read (this desk has no exchange to ask again, and says so)
        core.offline = true;
        core.candle_cache.clear();
        core.candles.set_failed(&shown, Some("no answer".into()));
        let refused = ask(&mut core).try_recv().unwrap().unwrap_err();
        assert!(refused.contains("no market data connection"), "{refused}");
        core.candles.set_failed(&shown, None);
        assert_eq!(count(ask(&mut core).try_recv().unwrap().unwrap()), 5);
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
