// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Reference prices from other venues: the best bid and ask of the same asset on Binance and
//! Coinbase, read from their public market data streams. Opt-in (`--allow-reference-feeds`),
//! read-only: no key, no account, no order; every connection passes
//! [`crate::endpoints::check_reference_url`].
//!
//! Only the validator perps of Hyperliquid's own dex have a counterpart here, matched by name:
//! `BTC` is the spot pair `BTCUSDT` on Binance and `BTC-USD` on Coinbase. A `k` market quotes a
//! thousand tokens (`kPEPE` is 1000 PEPE): on Binance it is compared with the USD-M perp
//! `1000PEPEUSDT` (`fstream.binance.com`), which quotes the same thousand tokens. The spot pair
//! would not do: `PEPEUSDT` moves in steps of 0.00000001 at about 0.0000033, some 30 bps a
//! step, coarser than the basis it would measure. Coinbase has only the spot pair (`PEPE-USD`,
//! times 1000). HIP-3 markets and spot pairs have none.
//!
//! A venue that does not list the asset is found out on the wire, not from a list kept here:
//! Coinbase answers the subscription with "not a valid product", Binance sends nothing for an
//! unknown stream, so a Binance feed with no quote after [`NO_QUOTE_ABSENT`] is reported absent
//! (and live again if a quote comes later). When `stream.binance.com` refuses the region
//! (HTTP 451, or 403), the feed moves to Binance's market-data-only endpoint
//! `data-stream.binance.vision`, and the rest of the run starts there.

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio_tungstenite::tungstenite::{self, Message};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Binance,
    Coinbase,
}

impl Source {
    pub fn name(self) -> &'static str {
        match self {
            Source::Binance => "Binance",
            Source::Coinbase => "Coinbase",
        }
    }
}

/// A venue's symbol for a Hyperliquid market: Hyperliquid's price is `scale` x the venue's.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RefSymbol {
    pub source: Source,
    pub symbol: String,
    pub scale: f64,
    /// a perp of the venue (Binance's `1000X` contracts) rather than its spot pair
    pub perp: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RefQuote {
    pub source: Source,
    pub symbol: String,
    pub bid: f64,
    pub ask: f64,
    /// the venue's own time of the quote, ms, when its stream carries one: `E` (event time) of
    /// Binance's USD-M futures `bookTicker`. The spot `bookTicker` and Coinbase's ticker have none
    /// the desk reads.
    pub event_ms: Option<u64>,
}

/// What a feed says about itself, apart from its quotes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum FeedStatus {
    /// connected to `host`, quotes follow. `fallback`: why this is not the stream that was asked
    /// for (`fstream.binance.com answered HTTP 451`: the spot pair of the same name is read
    /// instead, whose quotes carry no event time); `None` on the stream that was asked for
    Connected {
        host: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fallback: Option<String>,
    },
    /// the venue does not list the symbol
    Absent { reason: String },
    /// every endpoint of the venue refuses this region; tried again after `retry_s`
    Blocked { reason: String, retry_s: u64 },
    /// the connection failed or dropped; tried again after `retry_s`
    Down { reason: String, retry_s: u64 },
}

#[derive(Debug, Clone, PartialEq)]
pub enum RefEvent {
    Quote(RefQuote),
    Status {
        source: Source,
        symbol: String,
        status: FeedStatus,
    },
}

/// A Binance feed connected this long without a single quote: the symbol is not listed there.
pub const NO_QUOTE_ABSENT: Duration = Duration::from_secs(20);

/// How long a refused region or an unlisted symbol waits before the next try.
const LONG_RETRY: Duration = Duration::from_secs(600);

/// Binance's spot endpoints in order: the stream host, then the market-data-only one.
const BINANCE_HOSTS: [&str; 2] = ["stream.binance.com:9443", "data-stream.binance.vision"];

/// Binance's USD-M futures stream (the `1000X` perps); it has no market-data-only twin.
const BINANCE_FUTURES_HOST: &str = "fstream.binance.com";

/// Set once `stream.binance.com` refused the region: every later feed of the run starts on the
/// market-data-only endpoint instead of being refused again.
static BINANCE_PRIMARY_REFUSED: AtomicBool = AtomicBool::new(false);

/// The base asset of a validator perp and its scale (`kPEPE` -> `PEPE`, 1000); `None` for a HIP-3
/// market (`dex:NAME`), a spot pair (`@n`, `PURR/USDC`) or a name that is not plain capitals and
/// digits.
pub(crate) fn base_of(coin: &str) -> Option<(&str, f64)> {
    if coin.contains(':') || coin.contains('@') || coin.contains('/') || coin.is_empty() {
        return None;
    }
    let (base, scale) = match coin.strip_prefix('k') {
        Some(rest) if !rest.is_empty() && rest.chars().all(|c| c.is_ascii_uppercase()) => {
            (rest, 1_000.0)
        }
        _ => (coin, 1.0),
    };
    base.chars()
        .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        .then_some((base, scale))
}

/// The reference symbols of a Hyperliquid market (none for HIP-3 markets and spot pairs).
pub fn symbols_for(coin: &str) -> Vec<RefSymbol> {
    let Some((base, scale)) = base_of(coin) else {
        return Vec::new();
    };
    let thousand = scale > 1.0;
    vec![
        if thousand {
            RefSymbol {
                source: Source::Binance,
                symbol: format!("1000{base}USDT"),
                scale: 1.0,
                perp: true,
            }
        } else {
            RefSymbol {
                source: Source::Binance,
                symbol: format!("{base}USDT"),
                scale,
                perp: false,
            }
        },
        RefSymbol {
            source: Source::Coinbase,
            symbol: format!("{base}-USD"),
            scale,
            perp: false,
        },
    ]
}

/// The symbol a rule's leader is read from on `source` (the Anti-Snipe Shield's "BTC moved on
/// Binance"). Binance: the USD-M perp (`BTCUSDT` on `fstream.binance.com`) - its `bookTicker`
/// stamps every quote with the exchange's event time `E`, which the spot stream does not, and
/// the perp is what leads the crypto perps anyway. Coinbase: the spot pair, as in
/// [`symbols_for`]. `None` for a market without a counterpart.
pub fn leader_symbol(coin: &str, source: Source) -> Option<RefSymbol> {
    let (base, scale) = base_of(coin)?;
    Some(match source {
        Source::Binance if scale > 1.0 => RefSymbol {
            source,
            symbol: format!("1000{base}USDT"),
            scale: 1.0,
            perp: true,
        },
        Source::Binance => RefSymbol {
            source,
            symbol: format!("{base}USDT"),
            scale,
            perp: true,
        },
        Source::Coinbase => RefSymbol {
            source,
            symbol: format!("{base}-USD"),
            scale,
            perp: false,
        },
    })
}

/// The spot pair a Binance perp falls back to when `fstream.binance.com` refuses the region: the
/// pair of the same name (`BTCUSDT`). A `1000X` contract has none of that name.
fn spot_twin(symbol: &RefSymbol) -> Option<RefSymbol> {
    (symbol.source == Source::Binance && symbol.perp && !symbol.symbol.starts_with("1000")).then(
        || RefSymbol {
            perp: false,
            ..symbol.clone()
        },
    )
}

/// Why a market has no reference symbols, for the desk to say instead of showing nothing.
pub fn no_reference_reason(coin: &str) -> Option<&'static str> {
    if base_of(coin).is_some() {
        None
    } else if coin.contains(':') {
        Some("a HIP-3 market: no counterpart on Binance or Coinbase")
    } else if coin.contains('@') || coin.contains('/') {
        Some("a Hyperliquid spot pair: no counterpart on Binance or Coinbase")
    } else {
        Some("no reference symbol for this name")
    }
}

fn price(value: &Value) -> Option<f64> {
    let parsed = value.as_str()?.parse::<f64>().ok()?;
    (parsed.is_finite() && parsed > 0.0).then_some(parsed)
}

/// A Binance `bookTicker` message: the spot one (`{"u", "s", "b", "B", "a", "A"}`) or the USD-M
/// futures one, which also carries the event time `E` and the transaction time `T`
/// (`{"e":"bookTicker", "u", "E", "T", "s", "b", "B", "a", "A"}`).
pub fn parse_binance(text: &str) -> Option<RefQuote> {
    let value: Value = serde_json::from_str(text).ok()?;
    let data = value.get("data").unwrap_or(&value);
    let (bid, ask) = (price(&data["b"])?, price(&data["a"])?);
    let symbol = data["s"].as_str()?.to_string();
    (bid <= ask).then_some(RefQuote {
        source: Source::Binance,
        symbol,
        bid,
        ask,
        event_ms: data["E"].as_u64().filter(|ms| *ms > 0),
    })
}

/// A Coinbase `ticker` message (`{"type": "ticker", "product_id", "best_bid", "best_ask", ...}`).
pub fn parse_coinbase(text: &str) -> Option<RefQuote> {
    let value: Value = serde_json::from_str(text).ok()?;
    if value["type"] != "ticker" {
        return None;
    }
    let (bid, ask) = (price(&value["best_bid"])?, price(&value["best_ask"])?);
    let symbol = value["product_id"].as_str()?.to_string();
    (bid <= ask).then_some(RefQuote {
        source: Source::Coinbase,
        symbol,
        bid,
        ask,
        event_ms: None,
    })
}

/// A Coinbase `error` message: `(absent, reason)`, `absent` when the product is not listed
/// (`{"type":"error","message":"Failed to subscribe","reason":"HYPE-USD is not a valid product"}`).
pub fn parse_coinbase_error(text: &str) -> Option<(bool, String)> {
    let value: Value = serde_json::from_str(text).ok()?;
    if value["type"] != "error" {
        return None;
    }
    let message = value["message"].as_str().unwrap_or_default();
    let reason = value["reason"].as_str().unwrap_or_default();
    let absent = reason.contains("not a valid product");
    let text = match (message.is_empty(), reason.is_empty()) {
        (false, false) => format!("{message}: {reason}"),
        (false, true) => message.to_string(),
        (true, false) => reason.to_string(),
        (true, true) => "an error without a reason".to_string(),
    };
    Some((absent, text))
}

/// What a feed does next after a venue refused the region.
#[derive(Debug, PartialEq)]
enum AfterRefusal {
    /// the spot stream has a market-data-only twin host: the same pair is read there
    DataHost,
    /// the futures stream refused: the spot pair of the same name is read instead. Its quotes
    /// carry no event time, so the desk judges them by their arrival, and `reason` is what it
    /// shows for it (the Shield is DEGRADED (fallback) while a leader runs this way)
    SpotTwin { twin: RefSymbol, reason: String },
    /// nothing else to read: said, and tried again after a long wait
    Blocked { reason: String },
}

/// What the feed of `symbol` does after `url` answered the HTTP `code` of a region refusal.
fn after_refusal(symbol: &RefSymbol, binance_host: usize, url: &str, code: u16) -> AfterRefusal {
    if symbol.source == Source::Binance && !symbol.perp && binance_host == 0 {
        return AfterRefusal::DataHost;
    }
    match spot_twin(symbol) {
        Some(twin) => AfterRefusal::SpotTwin {
            twin,
            reason: fallback_reason(&host_of(url), code),
        },
        None => AfterRefusal::Blocked {
            reason: format!(
                "{} answered HTTP {code}: not available from this region",
                host_of(url)
            ),
        },
    }
}

/// The HTTP status a venue refused the connection with, when it means "not from this region"
/// (451 Unavailable For Legal Reasons; 403, which Binance's CDN answers in some places).
pub(crate) fn region_refusal(error: &tungstenite::Error) -> Option<u16> {
    match error {
        tungstenite::Error::Http(response) => {
            let status = response.status().as_u16();
            matches!(status, 451 | 403).then_some(status)
        }
        _ => None,
    }
}

fn url_of(symbol: &RefSymbol, binance_host: usize) -> String {
    match symbol.source {
        Source::Binance if symbol.perp => format!(
            "wss://{BINANCE_FUTURES_HOST}/ws/{}@bookTicker",
            symbol.symbol.to_ascii_lowercase()
        ),
        Source::Binance => format!(
            "wss://{}/ws/{}@bookTicker",
            BINANCE_HOSTS[binance_host.min(BINANCE_HOSTS.len() - 1)],
            symbol.symbol.to_ascii_lowercase()
        ),
        Source::Coinbase => "wss://ws-feed.exchange.coinbase.com".to_string(),
    }
}

/// Why a Binance leader is read from the spot pair: the words the desk shows.
pub fn fallback_reason(refused_host: &str, code: u16) -> String {
    format!("{refused_host} answered HTTP {code}")
}

/// The host of Binance's USD-M futures stream: the one whose `bookTicker` carries the event time.
pub fn binance_futures_host() -> &'static str {
    BINANCE_FUTURES_HOST
}

pub(crate) fn host_of(url: &str) -> String {
    url.trim_start_matches("wss://")
        .split(['/', ':'])
        .next()
        .unwrap_or_default()
        .to_string()
}

/// A running feed; dropping it closes the connection.
pub struct RefFeed {
    task: tokio::task::JoinHandle<()>,
}

impl Drop for RefFeed {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// How a connected session ended.
enum SessionEnd {
    Dropped(String),
    /// the venue said it does not list the symbol
    Absent(String),
}

/// Starts reading one symbol's best bid and ask; quotes and status changes go to `sink`. It
/// reconnects after a dropped connection (1 s, doubling up to 30 s) until the feed is dropped.
pub fn spawn<F>(symbol: RefSymbol, sink: F) -> crate::Result<RefFeed>
where
    F: Fn(RefEvent) + Send + Sync + 'static,
{
    let first = if BINANCE_PRIMARY_REFUSED.load(Ordering::Relaxed) {
        1
    } else {
        0
    };
    crate::endpoints::check_reference_url(&url_of(&symbol, first))?;
    // what was asked for: after a dropped connection it is tried again first, so a refusal that
    // has passed does not leave the feed on its fallback for the rest of the run
    let asked = symbol.clone();
    let mut symbol = symbol;
    let task = tokio::spawn(async move {
        let (source, name) = (symbol.source, symbol.symbol.clone());
        // why the feed reads the spot pair instead of the futures stream, while it does
        let mut fallback: Option<String> = None;
        let status = |status: FeedStatus| {
            sink(RefEvent::Status {
                source,
                symbol: name.clone(),
                status,
            })
        };
        let mut wait = Duration::from_secs(1);
        loop {
            let binance_host = if BINANCE_PRIMARY_REFUSED.load(Ordering::Relaxed) {
                1
            } else {
                0
            };
            let url = url_of(&symbol, binance_host);
            if crate::endpoints::check_reference_url(&url).is_err() {
                return;
            }
            match tokio_tungstenite::connect_async(url.as_str()).await {
                Ok((socket, _)) => {
                    wait = Duration::from_secs(1);
                    status(FeedStatus::Connected {
                        host: host_of(&url),
                        fallback: fallback.clone(),
                    });
                    match read_session(&symbol, socket, &sink, &status).await {
                        SessionEnd::Absent(reason) => {
                            status(FeedStatus::Absent { reason });
                            tokio::time::sleep(LONG_RETRY).await;
                            continue;
                        }
                        SessionEnd::Dropped(reason) => status(FeedStatus::Down {
                            reason,
                            retry_s: wait.as_secs(),
                        }),
                    }
                    // the next try is the stream that was asked for
                    if fallback.take().is_some() {
                        symbol = asked.clone();
                    }
                }
                Err(error) => match region_refusal(&error)
                    .map(|code| (code, after_refusal(&symbol, binance_host, &url, code)))
                {
                    Some((code, AfterRefusal::DataHost)) => {
                        BINANCE_PRIMARY_REFUSED.store(true, Ordering::Relaxed);
                        tracing::info!(
                            "reference feed: stream.binance.com answered HTTP {code}, using data-stream.binance.vision"
                        );
                        continue;
                    }
                    Some((code, AfterRefusal::SpotTwin { twin, reason })) => {
                        tracing::info!(
                            "reference feed: {} answered HTTP {code}, reading the spot pair {} instead",
                            host_of(&url),
                            symbol.symbol
                        );
                        fallback = Some(reason);
                        symbol = twin;
                        continue;
                    }
                    Some((_, AfterRefusal::Blocked { reason })) => {
                        status(FeedStatus::Blocked {
                            reason,
                            retry_s: LONG_RETRY.as_secs(),
                        });
                        tokio::time::sleep(LONG_RETRY).await;
                        continue;
                    }
                    None => {
                        tracing::debug!("reference feed {}: {error}", symbol.symbol);
                        status(FeedStatus::Down {
                            reason: error.to_string(),
                            retry_s: wait.as_secs(),
                        });
                    }
                },
            }
            tokio::time::sleep(wait).await;
            wait = (wait * 2).min(Duration::from_secs(30));
        }
    });
    Ok(RefFeed { task })
}

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Reads one connection until it ends. A Binance stream that sends nothing for
/// [`NO_QUOTE_ABSENT`] is reported absent once, and the session goes on (a quote later makes it
/// live again).
async fn read_session<F, S>(
    symbol: &RefSymbol,
    mut socket: Socket,
    sink: &F,
    status: &S,
) -> SessionEnd
where
    F: Fn(RefEvent),
    S: Fn(FeedStatus),
{
    if symbol.source == Source::Coinbase {
        let subscribe = json!({
            "type": "subscribe",
            "product_ids": [symbol.symbol],
            "channels": ["ticker"],
        });
        if let Err(error) = socket.send(Message::Text(subscribe.to_string())).await {
            return SessionEnd::Dropped(error.to_string());
        }
    }
    let mut quoted = false;
    let mut said_absent = false;
    let started = tokio::time::Instant::now();
    loop {
        let next = if quoted || said_absent || symbol.source != Source::Binance {
            socket.next().await
        } else {
            match tokio::time::timeout_at(started + NO_QUOTE_ABSENT, socket.next()).await {
                Ok(next) => next,
                Err(_) => {
                    said_absent = true;
                    status(FeedStatus::Absent {
                        reason: format!(
                            "no quote for {} s: {} is not listed on Binance",
                            NO_QUOTE_ABSENT.as_secs(),
                            symbol.symbol
                        ),
                    });
                    continue;
                }
            }
        };
        let text = match next {
            Some(Ok(Message::Text(text))) => text,
            Some(Ok(Message::Ping(payload))) => {
                let _ = socket.send(Message::Pong(payload)).await;
                continue;
            }
            Some(Ok(Message::Close(frame))) => {
                let reason = frame.map_or_else(
                    || "closed by the venue".to_string(),
                    |f| format!("closed by the venue: {}", f.reason),
                );
                return SessionEnd::Dropped(reason);
            }
            Some(Err(error)) => return SessionEnd::Dropped(error.to_string()),
            None => return SessionEnd::Dropped("the connection ended".into()),
            Some(Ok(_)) => continue,
        };
        let quote = match symbol.source {
            Source::Binance => parse_binance(&text),
            Source::Coinbase => {
                if let Some((absent, reason)) = parse_coinbase_error(&text) {
                    if absent {
                        return SessionEnd::Absent(reason);
                    }
                    return SessionEnd::Dropped(reason);
                }
                parse_coinbase(&text)
            }
        };
        // a quote after an "absent" report makes the feed live again: the desk shows a feed with
        // a fresh quote as live, whatever it said before
        if let Some(quote) = quote.filter(|q| q.symbol == symbol.symbol) {
            quoted = true;
            sink(RefEvent::Quote(quote));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hyperliquid_names_to_venue_symbols() {
        let btc = symbols_for("BTC");
        assert_eq!(btc.len(), 2);
        assert_eq!(
            (btc[0].source, btc[0].symbol.as_str(), btc[0].scale),
            (Source::Binance, "BTCUSDT", 1.0)
        );
        assert_eq!(
            (btc[1].source, btc[1].symbol.as_str()),
            (Source::Coinbase, "BTC-USD")
        );
        assert!(!btc[0].perp && !btc[1].perp);
        // a thousand tokens: Binance's 1000X perp quotes the same unit, Coinbase's spot x 1000
        for (coin, base) in [("kPEPE", "PEPE"), ("kSHIB", "SHIB"), ("kBONK", "BONK")] {
            let symbols = symbols_for(coin);
            assert_eq!(
                (
                    symbols[0].symbol.as_str(),
                    symbols[0].scale,
                    symbols[0].perp
                ),
                (format!("1000{base}USDT").as_str(), 1.0, true)
            );
            assert_eq!(
                (
                    symbols[1].symbol.as_str(),
                    symbols[1].scale,
                    symbols[1].perp
                ),
                (format!("{base}-USD").as_str(), 1_000.0, false)
            );
        }
        // HYPE has symbols: whether a venue lists it is found out on the wire
        assert_eq!(symbols_for("HYPE")[0].symbol, "HYPEUSDT");
        for none in ["xyz:NVDA", "@107", "PURR/USDC", "", "k", "Btc"] {
            assert!(symbols_for(none).is_empty(), "{none}");
            assert!(no_reference_reason(none).is_some(), "{none}");
        }
        assert!(no_reference_reason("xyz:NVDA").unwrap().contains("HIP-3"));
        assert!(no_reference_reason("@107").unwrap().contains("spot"));
        assert!(no_reference_reason("ETH").is_none());
    }

    #[test]
    fn venue_messages_are_read() {
        let binance = r#"{"u":400900217,"s":"BTCUSDT","b":"64250.10000000","B":"1.5","a":"64250.20000000","A":"0.3"}"#;
        assert_eq!(
            parse_binance(binance),
            Some(RefQuote {
                source: Source::Binance,
                symbol: "BTCUSDT".into(),
                bid: 64_250.1,
                ask: 64_250.2,
                event_ms: None,
            })
        );
        let combined = r#"{"stream":"btcusdt@bookTicker","data":{"s":"BTCUSDT","b":"1","B":"1","a":"2","A":"1"}}"#;
        assert_eq!(parse_binance(combined).map(|q| q.ask), Some(2.0));
        let coinbase = r#"{"type":"ticker","sequence":1,"product_id":"BTC-USD","price":"64251","best_bid":"64250.5","best_ask":"64251.01","time":"2026-11-29T00:00:00Z"}"#;
        assert_eq!(
            parse_coinbase(coinbase).map(|q| (q.symbol, q.bid, q.ask)),
            Some(("BTC-USD".to_string(), 64_250.5, 64_251.01))
        );
        // anything else is not a quote
        for other in [
            r#"{"type":"subscriptions","channels":[]}"#,
            r#"{"s":"BTCUSDT","b":"-1","a":"2"}"#,
            r#"{"s":"BTCUSDT","b":"3","a":"2"}"#,
            "not json",
        ] {
            assert!(
                parse_binance(other).is_none() && parse_coinbase(other).is_none(),
                "{other}"
            );
        }
    }

    #[test]
    fn coinbase_errors_tell_an_unlisted_product_apart() {
        let absent = r#"{"type":"error","message":"Failed to subscribe","reason":"HYPE-USD is not a valid product"}"#;
        assert_eq!(
            parse_coinbase_error(absent),
            Some((
                true,
                "Failed to subscribe: HYPE-USD is not a valid product".into()
            ))
        );
        let other = r#"{"type":"error","message":"rate limit exceeded"}"#;
        assert_eq!(
            parse_coinbase_error(other),
            Some((false, "rate limit exceeded".into()))
        );
        assert!(parse_coinbase_error(r#"{"type":"ticker"}"#).is_none());
    }

    #[test]
    fn a_region_refusal_is_told_from_other_failures() {
        let refused = |code: u16| {
            tungstenite::Error::Http(
                tungstenite::http::Response::builder()
                    .status(code)
                    .body(None)
                    .unwrap(),
            )
        };
        assert_eq!(region_refusal(&refused(451)), Some(451));
        assert_eq!(region_refusal(&refused(403)), Some(403));
        assert_eq!(region_refusal(&refused(502)), None);
        assert_eq!(region_refusal(&tungstenite::Error::ConnectionClosed), None);
    }

    #[test]
    fn binance_falls_back_to_its_market_data_endpoint() {
        let btc = symbols_for("BTC").remove(0);
        assert_eq!(
            url_of(&btc, 0),
            "wss://stream.binance.com:9443/ws/btcusdt@bookTicker"
        );
        assert_eq!(
            url_of(&btc, 1),
            "wss://data-stream.binance.vision/ws/btcusdt@bookTicker"
        );
        assert_eq!(host_of(&url_of(&btc, 1)), "data-stream.binance.vision");
        assert_eq!(host_of(&url_of(&btc, 0)), "stream.binance.com");
        for host in BINANCE_HOSTS.into_iter().chain([BINANCE_FUTURES_HOST]) {
            let name = host.split(':').next().unwrap();
            assert!(crate::endpoints::REFERENCE_HOSTS.contains(&name), "{name}");
        }
        // the 1000X perps come from the futures stream, whatever the spot host is
        let pepe = symbols_for("kPEPE").remove(0);
        for host in [0, 1] {
            assert_eq!(
                url_of(&pepe, host),
                "wss://fstream.binance.com/ws/1000pepeusdt@bookTicker"
            );
        }
        let coinbase = symbols_for("BTC").remove(1);
        assert_eq!(url_of(&coinbase, 1), "wss://ws-feed.exchange.coinbase.com");
    }

    #[test]
    fn no_feed_without_the_start_option() {
        // a test that opens and closes the gate holds this lock meanwhile
        let _gate = crate::endpoints::TEST_GATE
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if crate::endpoints::reference_feeds_allowed() {
            // another test of this run opened the gate: what it refuses is tested there
            return;
        }
        let symbol = symbols_for("BTC").remove(0);
        assert!(spawn(symbol, |_| {}).is_err());
    }
}

#[cfg(test)]
mod leader_tests {
    use super::*;

    /// The rules' leader on Binance is the USD-M perp on `fstream.binance.com`: the stream whose
    /// `bookTicker` carries the exchange's event time.
    #[test]
    fn the_binance_leader_is_the_usd_m_perp_stream() {
        for (coin, stream) in [("BTC", "btcusdt"), ("ETH", "ethusdt")] {
            let symbol = leader_symbol(coin, Source::Binance).unwrap();
            assert!(symbol.perp, "{symbol:?}");
            assert_eq!(symbol.scale, 1.0);
            let url = url_of(&symbol, 0);
            assert_eq!(
                url,
                format!("wss://fstream.binance.com/ws/{stream}@bookTicker")
            );
            // a host of the reference allow-list (the gate itself is the person's switch)
            assert!(crate::endpoints::REFERENCE_HOSTS.contains(&host_of(&url).as_str()));
            // refused for the region: the spot pair of the same name, on the spot hosts
            let twin = spot_twin(&symbol).expect("a spot pair of the same name");
            assert!(!twin.perp);
            assert_eq!(twin.symbol, symbol.symbol);
            assert_eq!(
                url_of(&twin, 0),
                format!("wss://stream.binance.com:9443/ws/{stream}@bookTicker")
            );
            assert_eq!(spot_twin(&twin), None, "the spot pair has no further twin");
        }
        // a thousand tokens: the 1000X contract, which has no spot pair of its name
        let pepe = leader_symbol("kPEPE", Source::Binance).unwrap();
        assert_eq!(
            (pepe.symbol.as_str(), pepe.perp, pepe.scale),
            ("1000PEPEUSDT", true, 1.0)
        );
        assert_eq!(spot_twin(&pepe), None);
        // Coinbase lists the spot pair only
        let coinbase = leader_symbol("BTC", Source::Coinbase).unwrap();
        assert_eq!(
            (coinbase.symbol.as_str(), coinbase.perp),
            ("BTC-USD", false)
        );
        // no counterpart: no leader
        assert_eq!(leader_symbol("xyz:NVDA", Source::Binance), None);
        assert_eq!(leader_symbol("@107", Source::Binance), None);
        // the desk's reference panel still compares with the spot pair
        assert!(!symbols_for("BTC")[0].perp);
    }

    /// `fstream.binance.com` refuses the region (HTTP 451; 403 from Binance's CDN): the leader is
    /// read from the spot pair of the same name, and the reason the desk shows names the host
    /// that refused. The spot stream refusing as well moves to its market-data-only host with
    /// the same pair; when that refuses too, or the contract has no spot pair of its name, the
    /// feed is blocked and says which host answered what.
    #[test]
    fn a_refused_futures_stream_is_read_from_the_spot_pair_and_says_why() {
        for code in [451, 403] {
            let leader = leader_symbol("BTC", Source::Binance).unwrap();
            let url = url_of(&leader, 0);
            let AfterRefusal::SpotTwin { twin, reason } = after_refusal(&leader, 0, &url, code)
            else {
                panic!("the futures stream has a spot twin");
            };
            assert_eq!(reason, format!("fstream.binance.com answered HTTP {code}"));
            assert_eq!(reason, fallback_reason(binance_futures_host(), code));
            assert_eq!((twin.symbol.as_str(), twin.perp), ("BTCUSDT", false));
            assert_eq!(host_of(&url_of(&twin, 0)), "stream.binance.com");
            // the same whichever spot host the desk reads by now
            assert!(matches!(
                after_refusal(&leader, 1, &url, code),
                AfterRefusal::SpotTwin { .. }
            ));
            // the spot stream refuses as well: its market-data-only host, the same pair
            assert_eq!(
                after_refusal(&twin, 0, &url_of(&twin, 0), code),
                AfterRefusal::DataHost
            );
            // ... and that one too: nothing is left to read
            assert_eq!(
                after_refusal(&twin, 1, &url_of(&twin, 1), code),
                AfterRefusal::Blocked {
                    reason: format!(
                        "data-stream.binance.vision answered HTTP {code}: not available from this region"
                    )
                }
            );
        }
        // a 1000X contract has no spot pair of its name
        let pepe = leader_symbol("kPEPE", Source::Binance).unwrap();
        assert_eq!(
            after_refusal(&pepe, 0, &url_of(&pepe, 0), 451),
            AfterRefusal::Blocked {
                reason: "fstream.binance.com answered HTTP 451: not available from this region"
                    .into()
            }
        );
        // Coinbase has one stream
        let coinbase = leader_symbol("BTC", Source::Coinbase).unwrap();
        assert_eq!(
            after_refusal(&coinbase, 0, &url_of(&coinbase, 0), 451),
            AfterRefusal::Blocked {
                reason:
                    "ws-feed.exchange.coinbase.com answered HTTP 451: not available from this region"
                        .into()
            }
        );
    }

    /// The futures `bookTicker` carries `E` (event time) and `T` (transaction time); the quote
    /// keeps `E`. The spot one has neither: no venue time.
    #[test]
    fn the_futures_book_ticker_carries_the_event_time() {
        let futures = r#"{"e":"bookTicker","u":9000000001,"s":"BTCUSDT","b":"60010.10","B":"2.115","a":"60010.20","A":"1.007","T":1796309952601,"E":1796309952606}"#;
        let quote = parse_binance(futures).unwrap();
        assert_eq!(quote.event_ms, Some(1_796_309_952_606));
        assert_eq!((quote.bid, quote.ask), (60_010.1, 60_010.2));
        assert_eq!(quote.symbol, "BTCUSDT");
        let combined = format!(r#"{{"stream":"btcusdt@bookTicker","data":{futures}}}"#);
        assert_eq!(
            parse_binance(&combined).unwrap().event_ms,
            Some(1_796_309_952_606)
        );
        let spot = r#"{"u":400900217,"s":"BTCUSDT","b":"64250.10000000","B":"1.5","a":"64250.20000000","A":"0.3"}"#;
        assert_eq!(parse_binance(spot).unwrap().event_ms, None);
        // a zero or a text is no time
        let zero = r#"{"e":"bookTicker","s":"BTCUSDT","b":"1","a":"2","E":0}"#;
        assert_eq!(parse_binance(zero).unwrap().event_ms, None);
        let text = r#"{"e":"bookTicker","s":"BTCUSDT","b":"1","a":"2","E":"soon"}"#;
        assert_eq!(parse_binance(text).unwrap().event_ms, None);
    }
}
