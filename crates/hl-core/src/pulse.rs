// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The Aggregated Perp Pulse: the same perp on Binance (USD-M), Bybit (linear) and OKX (swap),
//! read from their public WebSocket streams - best bid and ask, mark, funding, open interest and
//! 24 h volume - beside Hyperliquid's own. Opt-in with the reference feeds
//! (`--allow-reference-feeds`), read-only: no key, no account, no order; every connection passes
//! [`crate::endpoints::check_reference_url`]. Coinbase, which lists the spot pair only, comes from
//! [`crate::reference`].
//!
//! What each venue streams: Binance `bookTicker`, `markPrice@1s` (mark, funding rate, next funding
//! time) and `ticker` (24 h quote volume), no open interest; Bybit `tickers` (all of it, a snapshot
//! then the fields that changed); OKX `tickers`, `funding-rate` and `open-interest`. A venue that
//! refuses the region (HTTP 451 or 403) is reported blocked and tried again after 10 minutes.

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

use crate::reference::{base_of, host_of, region_refusal, FeedStatus};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum Venue {
    Binance,
    Bybit,
    Okx,
}

impl Venue {
    pub fn name(self) -> &'static str {
        match self {
            Venue::Binance => "Binance",
            Venue::Bybit => "Bybit",
            Venue::Okx => "OKX",
        }
    }
}

/// A venue's perp for a Hyperliquid market: Hyperliquid's price is `scale` x the venue's.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PerpSymbol {
    pub venue: Venue,
    pub symbol: String,
    pub scale: f64,
}

/// The perps of a validator perp of Hyperliquid's own dex on the three venues (none for a HIP-3
/// market or a spot pair). A `k` market is a thousand tokens: Binance and Bybit list the same
/// `1000X` contract; OKX lists `X-USDT-SWAP`, priced per token.
pub fn perp_symbols(coin: &str) -> Vec<PerpSymbol> {
    let Some((base, scale)) = base_of(coin) else {
        return Vec::new();
    };
    let thousand = scale > 1.0;
    let usdt = if thousand {
        format!("1000{base}USDT")
    } else {
        format!("{base}USDT")
    };
    vec![
        PerpSymbol {
            venue: Venue::Binance,
            symbol: usdt.clone(),
            scale: 1.0,
        },
        PerpSymbol {
            venue: Venue::Bybit,
            symbol: usdt,
            scale: 1.0,
        },
        PerpSymbol {
            venue: Venue::Okx,
            symbol: format!("{base}-USDT-SWAP"),
            scale,
        },
    ]
}

/// What one message said; a field the message did not carry is `None` (the desk keeps the last).
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct PerpTick {
    pub bid: Option<f64>,
    pub ask: Option<f64>,
    pub mark: Option<f64>,
    /// the funding rate of one funding interval (a fraction)
    pub funding_rate: Option<f64>,
    pub funding_interval_h: Option<f64>,
    pub next_funding_ms: Option<u64>,
    pub oi_usd: Option<f64>,
    /// open interest in the venue's base unit (OKX gives it in coins)
    pub oi_base: Option<f64>,
    pub volume_24h_usd: Option<f64>,
    /// the volume of the last 24 h in the base unit (OKX: with the last price, in USD)
    pub volume_24h_base: Option<f64>,
    pub last: Option<f64>,
}

impl PerpTick {
    /// Puts what `newer` carries over what this one had.
    pub fn merge(&mut self, newer: &PerpTick) {
        macro_rules! take {
            ($($f:ident),*) => { $( if newer.$f.is_some() { self.$f = newer.$f; } )* };
        }
        take!(
            bid,
            ask,
            mark,
            funding_rate,
            funding_interval_h,
            next_funding_ms,
            oi_usd,
            oi_base,
            volume_24h_usd,
            volume_24h_base,
            last
        );
    }

    fn is_empty(&self) -> bool {
        *self == PerpTick::default()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum PulseEvent {
    Tick {
        venue: Venue,
        symbol: String,
        tick: PerpTick,
    },
    Status {
        venue: Venue,
        symbol: String,
        status: FeedStatus,
    },
}

fn num(v: &Value) -> Option<f64> {
    let parsed = match v {
        Value::String(s) => s.parse::<f64>().ok()?,
        Value::Number(n) => n.as_f64()?,
        _ => return None,
    };
    parsed.is_finite().then_some(parsed)
}

fn positive(v: &Value) -> Option<f64> {
    num(v).filter(|x| *x > 0.0)
}

fn millis(v: &Value) -> Option<u64> {
    num(v).filter(|x| *x > 0.0).map(|x| x as u64)
}

/// A Binance combined-stream message (`bookTicker`, `markPriceUpdate`, `24hrTicker`).
pub fn parse_binance(text: &str, symbol: &str) -> Option<PerpTick> {
    let value: Value = serde_json::from_str(text).ok()?;
    let data = value.get("data").unwrap_or(&value);
    if data["s"].as_str() != Some(symbol) {
        return None;
    }
    let mut tick = PerpTick::default();
    match data["e"].as_str() {
        Some("markPriceUpdate") => {
            tick.mark = positive(&data["p"]);
            tick.funding_rate = num(&data["r"]);
            tick.next_funding_ms = millis(&data["T"]);
        }
        Some("24hrTicker") => {
            tick.volume_24h_usd = num(&data["q"]);
            tick.last = positive(&data["c"]);
        }
        // the futures bookTicker carries "e": "bookTicker"; the plain stream none
        _ => {
            let (bid, ask) = (positive(&data["b"])?, positive(&data["a"])?);
            if bid > ask {
                return None;
            }
            tick.bid = Some(bid);
            tick.ask = Some(ask);
        }
    }
    (!tick.is_empty()).then_some(tick)
}

/// A Bybit `tickers` message (a snapshot or the fields that changed).
pub fn parse_bybit(text: &str, symbol: &str) -> Option<PerpTick> {
    let value: Value = serde_json::from_str(text).ok()?;
    if value["topic"].as_str() != Some(&format!("tickers.{symbol}")) {
        return None;
    }
    let d = &value["data"];
    let tick = PerpTick {
        bid: positive(&d["bid1Price"]),
        ask: positive(&d["ask1Price"]),
        mark: positive(&d["markPrice"]),
        funding_rate: num(&d["fundingRate"]),
        funding_interval_h: positive(&d["fundingIntervalHour"]),
        next_funding_ms: millis(&d["nextFundingTime"]),
        oi_usd: positive(&d["openInterestValue"]),
        oi_base: positive(&d["openInterest"]),
        volume_24h_usd: num(&d["turnover24h"]),
        volume_24h_base: num(&d["volume24h"]),
        last: positive(&d["lastPrice"]),
    };
    (!tick.is_empty()).then_some(tick)
}

/// An OKX message of the `tickers`, `funding-rate` or `open-interest` channel.
pub fn parse_okx(text: &str, inst: &str) -> Option<PerpTick> {
    let value: Value = serde_json::from_str(text).ok()?;
    if value["arg"]["instId"].as_str() != Some(inst) {
        return None;
    }
    let d = value["data"].as_array()?.first()?;
    let mut tick = PerpTick::default();
    match value["arg"]["channel"].as_str()? {
        "tickers" => {
            tick.bid = positive(&d["bidPx"]);
            tick.ask = positive(&d["askPx"]);
            tick.last = positive(&d["last"]);
            // a swap's volCcy24h is in the base coin
            tick.volume_24h_base = num(&d["volCcy24h"]);
            tick.volume_24h_usd = tick.volume_24h_base.zip(tick.last).map(|(v, p)| v * p);
        }
        "funding-rate" => {
            tick.funding_rate = num(&d["fundingRate"]);
            let (this, next) = (millis(&d["fundingTime"]), millis(&d["nextFundingTime"]));
            tick.next_funding_ms = this;
            tick.funding_interval_h = this
                .zip(next)
                .filter(|(a, b)| b > a)
                .map(|(a, b)| (b - a) as f64 / 3_600_000.0);
        }
        "open-interest" => {
            tick.oi_usd = positive(&d["oiUsd"]);
            tick.oi_base = positive(&d["oiCcy"]);
        }
        _ => return None,
    }
    (!tick.is_empty()).then_some(tick)
}

/// The connections a venue's perp takes. Binance serves the book ticker on its `/public` path and
/// the mark price, funding and 24 h ticker only on `/market` (the legacy path sends the book alone,
/// measured live 2026-11-30), so it takes two.
fn urls_of(symbol: &PerpSymbol) -> Vec<String> {
    match symbol.venue {
        Venue::Binance => {
            let s = symbol.symbol.to_ascii_lowercase();
            vec![
                format!("wss://fstream.binance.com/public/stream?streams={s}@bookTicker"),
                format!(
                    "wss://fstream.binance.com/market/stream?streams={s}@markPrice@1s/{s}@ticker"
                ),
            ]
        }
        Venue::Bybit => vec!["wss://stream.bybit.com/v5/public/linear".into()],
        Venue::Okx => vec!["wss://ws.okx.com:8443/ws/v5/public".into()],
    }
}

/// What to send after connecting: the subscription (Binance subscribes in the URL).
fn subscription(symbol: &PerpSymbol) -> Option<String> {
    match symbol.venue {
        Venue::Binance => None,
        Venue::Bybit => Some(
            json!({ "op": "subscribe", "args": [format!("tickers.{}", symbol.symbol)] })
                .to_string(),
        ),
        Venue::Okx => Some(
            json!({
                "op": "subscribe",
                "args": [
                    { "channel": "tickers", "instId": symbol.symbol },
                    { "channel": "funding-rate", "instId": symbol.symbol },
                    { "channel": "open-interest", "instId": symbol.symbol },
                ]
            })
            .to_string(),
        ),
    }
}

/// What a venue answers when the symbol does not exist there.
fn absent_reason(venue: Venue, text: &str) -> Option<String> {
    let value: Value = serde_json::from_str(text).ok()?;
    match venue {
        Venue::Bybit if value["success"] == false => Some(format!(
            "Bybit refused the subscription: {}",
            value["ret_msg"].as_str().unwrap_or("no reason given")
        )),
        Venue::Okx if value["event"] == "error" => Some(format!(
            "OKX refused the subscription: {}",
            value["msg"].as_str().unwrap_or("no reason given")
        )),
        _ => None,
    }
}

/// A venue that sends nothing for this long after connecting does not list the symbol (Binance
/// says nothing for an unknown stream).
const NO_TICK_ABSENT: Duration = Duration::from_secs(20);
const LONG_RETRY: Duration = Duration::from_secs(600);
/// Bybit and OKX drop a connection idle for 30 s without a ping.
const PING_EVERY: Duration = Duration::from_secs(20);

/// A running feed; dropping it closes its connections.
pub struct PulseFeed {
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl Drop for PulseFeed {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

/// Starts reading one venue's perp; ticks and status changes go to `sink`. Each connection
/// reconnects after it dropped (1 s, doubling up to 30 s) until the feed is dropped.
pub fn spawn<F>(symbol: PerpSymbol, sink: F) -> crate::Result<PulseFeed>
where
    F: Fn(PulseEvent) + Send + Sync + 'static,
{
    let urls = urls_of(&symbol);
    for url in &urls {
        crate::endpoints::check_reference_url(url)?;
    }
    let sink = std::sync::Arc::new(sink);
    let tasks = urls
        .into_iter()
        .map(|url| {
            let sink = sink.clone();
            read_url(symbol.clone(), url, move |event| (*sink)(event))
        })
        .collect();
    Ok(PulseFeed { tasks })
}

fn read_url<F>(symbol: PerpSymbol, url: String, sink: F) -> tokio::task::JoinHandle<()>
where
    F: Fn(PulseEvent) + Send + Sync + 'static,
{
    tokio::spawn(async move {
        let status = |status: FeedStatus| {
            sink(PulseEvent::Status {
                venue: symbol.venue,
                symbol: symbol.symbol.clone(),
                status,
            })
        };
        let mut wait = Duration::from_secs(1);
        loop {
            if crate::endpoints::check_reference_url(&url).is_err() {
                return;
            }
            match tokio_tungstenite::connect_async(url.as_str()).await {
                Ok((mut socket, _)) => {
                    wait = Duration::from_secs(1);
                    status(FeedStatus::Connected {
                        host: host_of(&url),
                        fallback: None,
                    });
                    if let Some(sub) = subscription(&symbol) {
                        if socket.send(Message::Text(sub)).await.is_err() {
                            continue;
                        }
                    }
                    let started = tokio::time::Instant::now();
                    let mut ticked = false;
                    let mut said_absent = false;
                    let mut ping = tokio::time::interval(PING_EVERY);
                    ping.tick().await;
                    let ended = loop {
                        tokio::select! {
                            _ = ping.tick() => {
                                let ping = match symbol.venue {
                                    Venue::Bybit => json!({ "op": "ping" }).to_string(),
                                    Venue::Okx => "ping".to_string(),
                                    Venue::Binance => continue,
                                };
                                if socket.send(Message::Text(ping)).await.is_err() {
                                    break "the connection dropped".to_string();
                                }
                            }
                            next = socket.next() => {
                                let text = match next {
                                    Some(Ok(Message::Text(text))) => text,
                                    Some(Ok(Message::Ping(payload))) => {
                                        let _ = socket.send(Message::Pong(payload)).await;
                                        continue;
                                    }
                                    Some(Ok(Message::Close(_))) | None => break "closed by the venue".to_string(),
                                    Some(Err(e)) => break e.to_string(),
                                    Some(Ok(_)) => continue,
                                };
                                if let Some(reason) = absent_reason(symbol.venue, &text) {
                                    status(FeedStatus::Absent { reason });
                                    said_absent = true;
                                    continue;
                                }
                                let tick = match symbol.venue {
                                    Venue::Binance => parse_binance(&text, &symbol.symbol),
                                    Venue::Bybit => parse_bybit(&text, &symbol.symbol),
                                    Venue::Okx => parse_okx(&text, &symbol.symbol),
                                };
                                if let Some(tick) = tick {
                                    ticked = true;
                                    sink(PulseEvent::Tick { venue: symbol.venue, symbol: symbol.symbol.clone(), tick });
                                }
                            }
                        }
                        if !ticked && !said_absent && started.elapsed() > NO_TICK_ABSENT {
                            said_absent = true;
                            status(FeedStatus::Absent {
                                reason: format!(
                                    "nothing for {} s: {} is not listed on {}",
                                    NO_TICK_ABSENT.as_secs(),
                                    symbol.symbol,
                                    symbol.venue.name()
                                ),
                            });
                        }
                    };
                    status(FeedStatus::Down {
                        reason: ended,
                        retry_s: wait.as_secs(),
                    });
                }
                Err(error) => match region_refusal(&error) {
                    Some(code) => {
                        status(FeedStatus::Blocked {
                            reason: format!(
                                "{} answered HTTP {code}: not available from this region",
                                host_of(&url)
                            ),
                            retry_s: LONG_RETRY.as_secs(),
                        });
                        tokio::time::sleep(LONG_RETRY).await;
                        continue;
                    }
                    None => status(FeedStatus::Down {
                        reason: error.to_string(),
                        retry_s: wait.as_secs(),
                    }),
                },
            }
            tokio::time::sleep(wait).await;
            wait = (wait * 2).min(Duration::from_secs(30));
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hyperliquid_names_to_venue_perps() {
        let btc = perp_symbols("BTC");
        assert_eq!(
            btc.iter()
                .map(|s| (s.venue, s.symbol.as_str(), s.scale))
                .collect::<Vec<_>>(),
            vec![
                (Venue::Binance, "BTCUSDT", 1.0),
                (Venue::Bybit, "BTCUSDT", 1.0),
                (Venue::Okx, "BTC-USDT-SWAP", 1.0)
            ]
        );
        let pepe = perp_symbols("kPEPE");
        assert_eq!(pepe[0].symbol, "1000PEPEUSDT");
        assert_eq!(pepe[1].symbol, "1000PEPEUSDT");
        assert_eq!(
            (pepe[2].symbol.as_str(), pepe[2].scale),
            ("PEPE-USDT-SWAP", 1_000.0)
        );
        for none in ["xyz:NVDA", "@107", "PURR/USDC"] {
            assert!(perp_symbols(none).is_empty(), "{none}");
        }
        for s in btc.iter().chain(&pepe) {
            for url in urls_of(s) {
                let host = host_of(&url);
                assert!(
                    crate::endpoints::REFERENCE_HOSTS.contains(&host.as_str()),
                    "{host}"
                );
            }
        }
        // Binance: the book on /public, mark, funding and the day's ticker on /market
        let binance = urls_of(&btc[0]);
        assert!(binance[0].contains("/public/stream?streams=btcusdt@bookTicker"));
        assert!(binance[1].contains("/market/stream?streams=btcusdt@markPrice@1s/btcusdt@ticker"));
    }

    #[test]
    fn binance_messages() {
        let book = r#"{"stream":"btcusdt@bookTicker","data":{"e":"bookTicker","u":1,"s":"BTCUSDT","b":"60010.1","B":"2","a":"60010.2","A":"1","T":1,"E":1}}"#;
        let t = parse_binance(book, "BTCUSDT").unwrap();
        assert_eq!((t.bid, t.ask), (Some(60_010.1), Some(60_010.2)));
        let mark = r#"{"stream":"btcusdt@markPrice@1s","data":{"e":"markPriceUpdate","E":1,"s":"BTCUSDT","p":"60011.5","i":"60009","P":"60000","r":"0.00010000","T":1764028800000}}"#;
        let t = parse_binance(mark, "BTCUSDT").unwrap();
        assert_eq!(
            (t.mark, t.funding_rate, t.next_funding_ms),
            (Some(60_011.5), Some(0.0001), Some(1_764_028_800_000))
        );
        assert_eq!(t.bid, None);
        let day = r#"{"stream":"btcusdt@ticker","data":{"e":"24hrTicker","s":"BTCUSDT","c":"60010","q":"12345678901.5"}}"#;
        let t = parse_binance(day, "BTCUSDT").unwrap();
        assert_eq!(t.volume_24h_usd, Some(12_345_678_901.5));
        assert!(parse_binance(book, "ETHUSDT").is_none());
        assert!(parse_binance("not json", "BTCUSDT").is_none());
    }

    #[test]
    fn bybit_snapshot_then_deltas() {
        let snap = r#"{"topic":"tickers.BTCUSDT","type":"snapshot","data":{"symbol":"BTCUSDT","lastPrice":"60012","markPrice":"60011.9","bid1Price":"60011.9","ask1Price":"60012.0","openInterest":"55000.1","openInterestValue":"3300660000.00","turnover24h":"9876543210.5","volume24h":"164000","fundingRate":"0.0001","nextFundingTime":"1764028800000","fundingIntervalHour":"8"},"cs":1,"ts":1}"#;
        let mut t = parse_bybit(snap, "BTCUSDT").unwrap();
        assert_eq!(
            (t.bid, t.ask, t.oi_usd, t.funding_interval_h),
            (
                Some(60_011.9),
                Some(60_012.0),
                Some(3_300_660_000.0),
                Some(8.0)
            )
        );
        let delta = r#"{"topic":"tickers.BTCUSDT","type":"delta","data":{"symbol":"BTCUSDT","bid1Price":"60013.5","fundingRate":"0.00012"},"cs":2,"ts":2}"#;
        t.merge(&parse_bybit(delta, "BTCUSDT").unwrap());
        assert_eq!(
            (t.bid, t.ask, t.funding_rate, t.oi_usd),
            (
                Some(60_013.5),
                Some(60_012.0),
                Some(0.00012),
                Some(3_300_660_000.0)
            )
        );
        assert!(parse_bybit(r#"{"op":"pong","success":true}"#, "BTCUSDT").is_none());
        assert_eq!(
            absent_reason(Venue::Bybit, r#"{"success":false,"ret_msg":"Invalid symbol :[tickers.ABCUSDT]","op":"subscribe"}"#).as_deref(),
            Some("Bybit refused the subscription: Invalid symbol :[tickers.ABCUSDT]")
        );
    }

    #[test]
    fn okx_channels() {
        let tickers = r#"{"arg":{"channel":"tickers","instId":"BTC-USDT-SWAP"},"data":[{"instType":"SWAP","instId":"BTC-USDT-SWAP","last":"60000","bidPx":"59999.9","askPx":"60000.1","volCcy24h":"100000","vol24h":"10000000"}]}"#;
        let t = parse_okx(tickers, "BTC-USDT-SWAP").unwrap();
        assert_eq!(
            (t.bid, t.ask, t.volume_24h_usd),
            (Some(59_999.9), Some(60_000.1), Some(6_000_000_000.0))
        );
        let funding = r#"{"arg":{"channel":"funding-rate","instId":"BTC-USDT-SWAP"},"data":[{"fundingRate":"0.0002","fundingTime":"1764028800000","nextFundingTime":"1764057600000","instId":"BTC-USDT-SWAP"}]}"#;
        let t = parse_okx(funding, "BTC-USDT-SWAP").unwrap();
        assert_eq!(
            (t.funding_rate, t.funding_interval_h, t.next_funding_ms),
            (Some(0.0002), Some(8.0), Some(1_764_028_800_000))
        );
        let oi = r#"{"arg":{"channel":"open-interest","instId":"BTC-USDT-SWAP"},"data":[{"instId":"BTC-USDT-SWAP","oi":"2500000","oiCcy":"25000","oiUsd":"1500000000","ts":"1"}]}"#;
        let t = parse_okx(oi, "BTC-USDT-SWAP").unwrap();
        assert_eq!(
            (t.oi_usd, t.oi_base),
            (Some(1_500_000_000.0), Some(25_000.0))
        );
        assert!(parse_okx(
            r#"{"event":"subscribe","arg":{"channel":"tickers","instId":"BTC-USDT-SWAP"}}"#,
            "BTC-USDT-SWAP"
        )
        .is_none());
        assert!(absent_reason(
            Venue::Okx,
            r#"{"event":"error","code":"60018","msg":"Doesn't exist"}"#
        )
        .unwrap()
        .contains("Doesn't exist"));
        assert_eq!(subscription(&perp_symbols("BTC")[0]), None);
        assert!(subscription(&perp_symbols("BTC")[2])
            .unwrap()
            .contains("open-interest"));
    }
}
