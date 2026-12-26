// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The history KERF Script runs over: more candles than the chart keeps (up to 5,000) and the
//! settled hourly funding of perps, both from Hyperliquid. A market's history is kept after the
//! first download and topped up with the bars since, so running a script again costs one small
//! request.

use super::*;

/// The most bars a script runs over.
pub const SCRIPT_BARS_MAX: usize = 5_000;
/// Histories kept, the least recently read dropped first.
const SCRIPT_HISTORIES: usize = 8;
/// A history read this recently is answered as it is.
const SCRIPT_FRESH_MS: u64 = 5_000;
/// `fundingHistory` answers at most 500 hours; this many pages cover the newest 2,000 hours.
const FUNDING_PAGE_ROWS: usize = 500;
const FUNDING_PAGES: usize = 4;

pub type ScriptKey = (String, Interval);

/// A market's candles and funding as downloaded.
#[derive(Debug, Clone, Default)]
pub struct ScriptHistory {
    pub candles: Vec<Candle>,
    /// `(time, hourly rate)`, oldest first
    pub funding: Vec<(u64, f64)>,
    pub fetched_ms: u64,
    /// when the newest bars were asked for
    pub asked_ms: u64,
    pub read_ms: u64,
    /// the exchange has no older bars than these
    pub complete: bool,
    /// bars asked for by the download that made this history
    pub asked: usize,
}

/// What a download brings back.
#[derive(Debug)]
pub struct ScriptFetch {
    /// when the bars were asked for: one that had not closed by then came as it stood
    pub asked_ms: u64,
    pub candles: Vec<Candle>,
    pub funding: Vec<(u64, f64)>,
    /// a whole history (else the bars since the last download)
    pub full: bool,
    pub asked: usize,
}

/// The rows of a `fundingHistory` answer: `(time, rate)`.
fn funding_rows(raw: &Value) -> Vec<(u64, f64)> {
    raw.as_array()
        .map(|rows| {
            rows.iter()
                .filter_map(|r| {
                    let time = r["time"].as_u64()?;
                    let rate = r["fundingRate"]
                        .as_str()
                        .and_then(|s| s.parse::<f64>().ok())
                        .or_else(|| r["fundingRate"].as_f64())
                        .filter(|v| v.is_finite())?;
                    Some((time, rate))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Downloads candles (`count` ending now) and, for a perp, its funding from `funding_from`.
async fn download(
    client: Arc<HlClient>,
    coin: String,
    interval: Interval,
    count: usize,
    funding_from: Option<u64>,
    full: bool,
) -> Result<ScriptFetch, String> {
    let now = now_ms();
    let request = candles::snapshot_request(&coin, interval, now, count);
    let answer = tokio::time::timeout(Duration::from_secs(10), client.info::<Value>(request))
        .await
        .map_err(|_| "Hyperliquid did not answer candleSnapshot within 10 s".to_string())?
        .map_err(|e| e.to_string())?;
    let candles = candles::parse_snapshot(&answer);
    let mut funding = Vec::new();
    if let Some(mut from) = funding_from {
        for _ in 0..FUNDING_PAGES {
            let request = json!({ "type": "fundingHistory", "coin": coin, "startTime": from, "endTime": now });
            let page =
                match tokio::time::timeout(Duration::from_secs(10), client.info::<Value>(request))
                    .await
                {
                    Ok(Ok(raw)) => funding_rows(&raw),
                    // funding is optional: the bars are worth answering without it
                    _ => break,
                };
            let rows = page.len();
            let last = page.last().map(|r| r.0);
            funding.extend(page);
            match last {
                Some(t) if rows >= FUNDING_PAGE_ROWS => from = t + 1,
                _ => break,
            }
        }
    }
    Ok(ScriptFetch {
        asked_ms: now,
        candles,
        funding,
        full,
        asked: count,
    })
}

impl ScriptHistory {
    fn merge(&mut self, fetch: ScriptFetch, iv: u64, now: u64) {
        if fetch.full {
            self.complete = fetch.candles.len() + 1 < fetch.asked;
            self.asked = fetch.asked;
            self.candles = fetch.candles;
            self.funding = fetch.funding;
        } else {
            match fetch.candles.first().map(|c| c.t) {
                Some(first) => {
                    // a bar kept as it stood before its close and not told again is not known
                    let stale = |t: u64| t + iv > self.asked_ms;
                    self.candles.retain(|c| c.t < first && !stale(c.t));
                }
                // nothing new was told: what is kept is as old as it was
                None => return,
            }
            self.candles.extend(fetch.candles);
            let last = self.funding.last().map_or(0, |r| r.0);
            self.funding
                .extend(fetch.funding.into_iter().filter(|r| r.0 > last));
        }
        let over = self.candles.len().saturating_sub(SCRIPT_BARS_MAX);
        self.candles.drain(..over);
        let first = self.candles.first().map_or(0, |c| c.t);
        // the rate in force at the first bar is kept with the newer ones
        let keep_from = self.funding.iter().rposition(|r| r.0 <= first).unwrap_or(0);
        self.funding.drain(..keep_from);
        self.fetched_ms = now;
        self.asked_ms = fetch.asked_ms;
        self.read_ms = now;
    }

    /// Enough bars for `count`: as many, or all the exchange has.
    fn covers(&self, count: usize) -> bool {
        self.candles.len() >= count || (self.complete && self.asked >= count)
    }
}

impl Core {
    /// `ApiRequest::ScriptData`: the newest `count` bars of a market with its funding, the fee
    /// rates a backtest charges and where the desk's recording is.
    pub(super) fn script_data(
        &mut self,
        coin: String,
        interval: Interval,
        count: usize,
        reply: Reply,
    ) {
        if self.universe.get(&coin).is_none() {
            let _ = reply.send(Err(format!("unknown market {coin}")));
            return;
        }
        let count = count.clamp(2, SCRIPT_BARS_MAX);
        let key: ScriptKey = (coin.clone(), interval);
        let now = now_ms();
        let have = self.script_histories.get(&key).cloned();
        if let Some(history) = &have {
            if history.covers(count) && now.saturating_sub(history.fetched_ms) <= SCRIPT_FRESH_MS {
                let answer = self.script_answer(&key, history, count);
                if let Some(h) = self.script_histories.get_mut(&key) {
                    h.read_ms = now;
                }
                let _ = reply.send(Ok(answer));
                return;
            }
        }
        if let Some(waiting) = self.script_waiters.get_mut(&key) {
            waiting.push((count, reply));
            return;
        }
        if self.offline {
            let _ = reply.send(Err("no market data connection (offline core)".into()));
            return;
        }
        let spot = self.universe.get(&coin).is_some_and(|m| m.is_spot());
        // the bars since the last download, or a whole history
        let (fetch_count, full, funding_from) = match &have {
            Some(h) if h.covers(count) && !h.candles.is_empty() => {
                let last = h.candles.last().map_or(now, |c| c.t);
                let bars = (now.saturating_sub(last) / interval.ms()) as usize + 2;
                let funding_from = h.funding.last().map(|r| r.0 + 1).unwrap_or(last);
                (bars.min(SCRIPT_BARS_MAX), false, funding_from)
            }
            _ => {
                let span = count as u64 * interval.ms();
                let hours = (FUNDING_PAGES * FUNDING_PAGE_ROWS) as u64 * 3_600_000;
                let from = now.saturating_sub(span.min(hours));
                (count, true, from)
            }
        };
        // a whole history weighs more against the desk's budget than a top-up
        let tokens = if full { 1 + count.div_ceil(1_000) } else { 1 };
        if let Err(wait_ms) = self.take_candle_fetches(now, tokens) {
            match have {
                Some(history) if !history.candles.is_empty() => {
                    let _ = reply.send(Ok(self.script_answer(&key, &history, count)));
                }
                _ => {
                    let _ = reply.send(Err(format!(
                        "the desk's history downloads are used up for now; try again in {} s",
                        wait_ms.div_ceil(1_000).max(1)
                    )));
                }
            }
            return;
        }
        self.script_waiters
            .insert(key.clone(), vec![(count, reply)]);
        let (client, tx) = (self.client.clone(), self.tx.clone());
        let funding_from = (!spot).then_some(funding_from);
        tokio::spawn(async move {
            let result = download(client, coin, interval, fetch_count, funding_from, full).await;
            let _ = tx.send(CoreMsg::ScriptHistory { key, result });
        });
    }

    pub(super) fn on_script_history(
        &mut self,
        key: ScriptKey,
        result: Result<ScriptFetch, String>,
    ) {
        let waiters = self.script_waiters.remove(&key).unwrap_or_default();
        let now = now_ms();
        match result {
            Ok(fetch) => {
                if !self.script_histories.contains_key(&key)
                    && self.script_histories.len() >= SCRIPT_HISTORIES
                {
                    if let Some(oldest) = self
                        .script_histories
                        .iter()
                        .min_by_key(|(_, h)| h.read_ms)
                        .map(|(k, _)| k.clone())
                    {
                        self.script_histories.remove(&oldest);
                    }
                }
                let history = self.script_histories.entry(key.clone()).or_default();
                history.merge(fetch, key.1.ms(), now);
                let history = history.clone();
                for (count, reply) in waiters {
                    let _ = reply.send(Ok(self.script_answer(&key, &history, count)));
                }
            }
            Err(error) => {
                let name = self.display_name(&key.0);
                tracing::warn!("script history {name} {}: {error}", key.1);
                let kept = self.script_histories.get(&key).cloned();
                for (count, reply) in waiters {
                    let _ = reply.send(match &kept {
                        Some(h) if !h.candles.is_empty() => Ok(self.script_answer(&key, h, count)),
                        _ => Err(format!(
                            "the history of {name} {} is not available right now: {error}",
                            key.1
                        )),
                    });
                }
            }
        }
    }

    fn script_answer(&self, key: &ScriptKey, history: &ScriptHistory, count: usize) -> Value {
        let (coin, interval) = key;
        let market = self.universe.get(coin);
        let spot = market.is_some_and(|m| m.is_spot());
        let candles = &history.candles[history.candles.len().saturating_sub(count)..];
        let first = candles.first().map_or(0, |c| c.t);
        let from = history
            .funding
            .iter()
            .rposition(|r| r.0 <= first)
            .unwrap_or(0);
        let fees = self.universe.user_fees;
        let (taker, maker) =
            market.map_or((fees.taker, fees.maker), |m| (m.fees.taker, m.fees.maker));
        // A backtest fills as a taker, and a taker order carries no builder code (the builder
        // rule of 1.3): the account's fees of a backtest are the exchange's alone. The field
        // stays for a custom figure of the person's own.
        let builder_bps = 0.0;
        json!({
            "coin": coin,
            "name": self.display_name(coin),
            "interval": interval,
            "spot": spot,
            "candles": candles,
            // how long ago the bars were asked for, by the exchange's clock when this machine's runs ahead of it
            "age_ms": now_ms().saturating_sub(history.asked_ms)
                + self.clock_skew_ms.unwrap_or(0).max(0) as u64,
            "funding": &history.funding[from..],
            "complete": history.complete && candles.len() == history.candles.len(),
            "taker_bps": taker * 10_000.0,
            "maker_bps": maker * 10_000.0,
            "builder_bps": builder_bps,
            "fees_source": if self.universe.user_fees_known { "account" } else { "base" },
            "recording": self.recording_dir.as_ref().map(|d| d.display().to_string()),
            "recording_on": self.recorder.is_on(),
        })
    }

    /// Takes `n` download tokens at once (all or none), or says how long until there are.
    pub(super) fn take_candle_fetches(&mut self, now: u64, n: usize) -> Result<(), u64> {
        let (tokens, at) = self.candle_tokens;
        let tokens =
            (tokens + now.saturating_sub(at) as f64 * CANDLE_FETCH_PER_MS).min(CANDLE_FETCH_BURST);
        let need = (n as f64).min(CANDLE_FETCH_BURST);
        if tokens >= need {
            self.candle_tokens = (tokens - need, now);
            Ok(())
        } else {
            self.candle_tokens = (tokens, now);
            Err(((need - tokens) / CANDLE_FETCH_PER_MS).ceil() as u64)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candle(t: u64) -> Candle {
        Candle {
            t,
            o: 1.0,
            h: 1.0,
            l: 1.0,
            c: 1.0,
            v: 1.0,
            n: 1,
        }
    }

    #[test]
    fn a_history_is_topped_up_and_kept_bounded() {
        let mut h = ScriptHistory::default();
        h.merge(
            ScriptFetch {
                candles: (0..10).map(|i| candle(i * 60_000)).collect(),
                funding: vec![(0, 0.0001), (3_600_000, 0.0002)],
                full: true,
                asked: 10,
                asked_ms: 1_000_000_000_000,
            },
            60_000,
            1,
        );
        assert!(!h.complete && h.covers(10) && !h.covers(11));
        // the top-up repeats the forming bar: it replaces the kept one
        let mut forming = candle(9 * 60_000);
        forming.c = 2.0;
        h.merge(
            ScriptFetch {
                candles: vec![forming, candle(10 * 60_000)],
                funding: vec![(3_600_000, 0.0002), (7_200_000, 0.0003)],
                full: false,
                asked: 2,
                asked_ms: 1_000_000_000_000,
            },
            60_000,
            2,
        );
        assert_eq!(h.candles.len(), 11);
        assert_eq!(h.candles[9].c, 2.0);
        assert_eq!(h.funding.len(), 3);
        // a market younger than the bars asked for is complete
        let mut young = ScriptHistory::default();
        young.merge(
            ScriptFetch {
                candles: (0..3).map(|i| candle(i * 60_000)).collect(),
                funding: Vec::new(),
                full: true,
                asked: 500,
                asked_ms: 1_000_000_000_000,
            },
            60_000,
            1,
        );
        assert!(young.complete && young.covers(500));
        // bounded
        let mut big = ScriptHistory::default();
        big.merge(
            ScriptFetch {
                candles: (0..SCRIPT_BARS_MAX as u64 + 50)
                    .map(|i| candle(i * 60_000))
                    .collect(),
                funding: (0..200).map(|i| (i * 3_600_000, 0.0001)).collect(),
                full: true,
                asked: SCRIPT_BARS_MAX,
                asked_ms: 1_000_000_000_000,
            },
            60_000,
            1,
        );
        assert_eq!(big.candles.len(), SCRIPT_BARS_MAX);
        assert_eq!(big.candles[0].t, 50 * 60_000);
        // the rate in force at the first bar stays
        assert_eq!(big.funding[0].0, 0);
    }

    #[test]
    fn funding_rows_read_strings_and_numbers() {
        let raw = json!([
            {"coin": "BTC", "fundingRate": "0.0000125", "premium": "0", "time": 3_600_000},
            {"coin": "BTC", "fundingRate": -0.00002, "time": 7_200_000},
            {"coin": "BTC", "fundingRate": "x", "time": 10_800_000},
        ]);
        assert_eq!(
            funding_rows(&raw),
            vec![(3_600_000, 0.0000125), (7_200_000, -0.00002)]
        );
        assert!(funding_rows(&json!({"error": 1})).is_empty());
    }
}
