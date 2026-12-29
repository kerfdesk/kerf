// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! WebSocket client that reconnects on its own.
//!
//! One background task owns the connection. It reconnects with exponential backoff, replays every
//! active subscription after a reconnect, sends the protocol ping every two seconds (it doubles as a
//! latency probe) and declares the link dead when no frame, not even a pong, comes back.
//!
//! Every decoded message is handed to the sink together with the [`Instant`] it was read from
//! the socket, so downstream code can report real `ws_recv -> sign -> exchange_ack` timings.

use crate::actions::Cloid;
use crate::book::{L2Book, Level};
use crate::candles::{Candle, Interval};
use crate::funding::FundingPayment;
use crate::hip3::AssetCtx;
use crate::px;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

/// The protocol's heartbeat: `{"method":"ping"}` is sent this often and the exchange answers
/// `{"channel":"pong"}`. On a market where nothing happens the pong is the only frame there is,
/// so liveness is judged by it (and by any other frame), never by market data alone.
pub const PING_EVERY: Duration = Duration::from_secs(2);
/// No frame at all for this long - three pings without a pong - is a dead connection: it is
/// dropped and opened again. (A host that watches a socket more closely, like the desk's feed
/// watchdog, acts before this.)
pub const STALE_AFTER: Duration = Duration::from_secs(6);
const BACKOFF_MIN: Duration = Duration::from_millis(500);
const BACKOFF_MAX: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Subscription {
    /// Order book: one snapshot, then incremental diffs on every block that is at least 0.5 s
    /// after the previous push. `n_sig_figs` (2..=5) asks for a price-aggregated book.
    ///
    /// The client applies the diffs itself and emits a full [`L2Book`] every time. Because
    /// diffs do not say which aggregation they belong to, use one connection per aggregation
    /// of the same coin.
    L2 {
        coin: String,
        n_sig_figs: Option<u8>,
    },
    /// Best bid / offer, pushed on every block in which it changes (several times faster than
    /// the book). Overlaid on the tracked book, so it also produces [`WsEvent::Book`].
    Bbo {
        coin: String,
    },
    /// Legacy full-snapshot feed. Still served, but observed to update only every few seconds;
    /// prefer [`Subscription::L2`] + [`Subscription::Bbo`].
    L2Book {
        coin: String,
        n_sig_figs: Option<u8>,
    },
    ActiveAssetCtx {
        coin: String,
    },
    /// Full contexts (mark, oracle, funding, open interest, impact prices) of every market of
    /// one dex in a single message, about every 20 s. `dex: None` is the validator dex.
    ///
    /// Not in Hyperliquid's WebSocket documentation (checked 2026-12-10, still served on both
    /// networks): the desk does not subscribe to it. [`Subscription::Pac`] is the documented
    /// stream of the same contexts; the one thing this one carries and that has none are the
    /// premium and the impact prices.
    AssetCtxs {
        dex: Option<String>,
    },
    /// The perp contexts of every perp dex in one stream (`pac`, documented): a snapshot first,
    /// then every few seconds one entry per market holding only the fields that changed (`{}` when
    /// none did), dex by dex, each in that dex's universe order; raw-DEFLATE + base64 payloads.
    /// The connection's [`BookTracker`] merges them and delivers [`WsEvent::PacCtxs`]. The
    /// documented fields are `markPx`, `midPx`, `oraclePx`, `funding`, `openInterest`,
    /// `dayNtlVlm`, `prevDayPx` (and `dayBaseVlm` on the wire): no `premium`, no `impactPxs`.
    Pac,
    /// Mark and mid of every instrument on the exchange, every dex at once: a snapshot first,
    /// then about once a second only what changed (raw-DEFLATE + base64 payloads).
    FastAssetCtxs,
    /// `dex: None` is the validator dex; HIP-3 dexs need their own subscription.
    AllMids {
        dex: Option<String>,
    },
    Trades {
        coin: String,
    },
    OrderUpdates {
        user: String,
    },
    UserFills {
        user: String,
    },
    /// Funding payments of the account: the 100 newest as a snapshot, then each hour's as they
    /// are settled.
    UserFundings {
        user: String,
    },
    /// The candle being built for one market and interval, pushed as it changes.
    Candle {
        coin: String,
        interval: Interval,
    },
}

impl Subscription {
    pub fn to_json(&self) -> Value {
        match self {
            Subscription::L2 {
                coin,
                n_sig_figs: None,
            } => json!({ "type": "l2", "c": coin }),
            Subscription::L2 {
                coin,
                n_sig_figs: Some(n),
            } => json!({ "type": "l2", "c": coin, "s": n }),
            Subscription::Bbo { coin } => json!({ "type": "bbo", "coin": coin }),
            Subscription::L2Book {
                coin,
                n_sig_figs: None,
            } => json!({ "type": "l2Book", "coin": coin }),
            Subscription::L2Book {
                coin,
                n_sig_figs: Some(n),
            } => {
                json!({ "type": "l2Book", "coin": coin, "nSigFigs": n })
            }
            Subscription::ActiveAssetCtx { coin } => {
                json!({ "type": "activeAssetCtx", "coin": coin })
            }
            Subscription::AssetCtxs { dex: None } => json!({ "type": "assetCtxs" }),
            Subscription::AssetCtxs { dex: Some(dex) } => {
                json!({ "type": "assetCtxs", "dex": dex })
            }
            Subscription::FastAssetCtxs => json!({ "type": "fastAssetCtxs" }),
            Subscription::Pac => json!({ "type": "pac" }),
            Subscription::AllMids { dex: None } => json!({ "type": "allMids" }),
            Subscription::AllMids { dex: Some(dex) } => json!({ "type": "allMids", "dex": dex }),
            Subscription::Trades { coin } => json!({ "type": "trades", "coin": coin }),
            Subscription::OrderUpdates { user } => json!({ "type": "orderUpdates", "user": user }),
            Subscription::UserFills { user } => json!({ "type": "userFills", "user": user }),
            Subscription::UserFundings { user } => {
                json!({ "type": "userFundings", "user": user })
            }
            Subscription::Candle { coin, interval } => {
                json!({ "type": "candle", "coin": coin, "interval": interval.as_str() })
            }
        }
    }
}

/// A fill of one of the user's orders (`userFills` stream).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserFill {
    pub coin: String,
    #[serde(deserialize_with = "px::bounded")]
    pub px: Decimal,
    #[serde(deserialize_with = "px::bounded")]
    pub sz: Decimal,
    /// "B" = buy, "A" = sell
    pub side: String,
    pub time: u64,
    pub oid: u64,
    pub tid: u64,
    /// true when our order took liquidity
    #[serde(default)]
    pub crossed: bool,
    /// total fee in the fee token; negative is a rebate; includes `builder_fee`
    #[serde(default, deserialize_with = "px::bounded")]
    pub fee: Decimal,
    /// The token `fee` is in: `USDC` for perps and spot sells; a spot buy pays in the base token
    /// (`HYPE`), so the account receives `sz - fee` of it.
    #[serde(default)]
    pub fee_token: Option<String>,
    #[serde(default, deserialize_with = "px::bounded_opt")]
    pub builder_fee: Option<Decimal>,
    #[serde(default)]
    pub cloid: Option<String>,
    #[serde(default, deserialize_with = "px::possible_opt")]
    pub closed_pnl: Option<Decimal>,
    /// the signed position on this market just before the fill (`startPosition`)
    #[serde(default, deserialize_with = "px::possible_opt")]
    pub start_position: Option<Decimal>,
    /// `Open Long`, `Close Short`, `Long > Short`, ... (`Buy` / `Sell` on spot)
    #[serde(default)]
    pub dir: Option<String>,
    /// the transaction of the fill
    #[serde(default)]
    pub hash: Option<String>,
}

impl UserFill {
    pub fn is_buy(&self) -> bool {
        self.side == "B"
    }

    pub fn cloid(&self) -> Option<Cloid> {
        self.cloid.as_deref().and_then(Cloid::from_hex)
    }

    /// What the fee took out of a spot buy, in the base token: `fee` when it was charged in
    /// `base` (the pair's base token name), `None` otherwise. Such a `fee` is an amount of the
    /// token, not dollars; its dollar value is `fee * px`.
    pub fn fee_in_base(&self, base: &str) -> Option<Decimal> {
        (!base.is_empty() && self.fee_token.as_deref() == Some(base)).then_some(self.fee)
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BasicOrder {
    pub coin: String,
    pub side: String,
    #[serde(deserialize_with = "px::bounded")]
    pub limit_px: Decimal,
    /// remaining size
    #[serde(deserialize_with = "px::bounded")]
    pub sz: Decimal,
    pub oid: u64,
    pub timestamp: u64,
    #[serde(deserialize_with = "px::bounded")]
    pub orig_sz: Decimal,
    #[serde(default)]
    pub cloid: Option<String>,
    #[serde(default)]
    pub reduce_only: bool,
}

/// A status change of one of the user's orders (`orderUpdates` stream).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderUpdate {
    pub order: BasicOrder,
    /// "open", "filled", "canceled", "rejected", "marginCanceled", ...
    pub status: String,
    pub status_timestamp: u64,
}

/// A public trade print (`trades` stream).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Trade {
    pub coin: String,
    /// aggressor side: "B" = buyer lifted the ask, "A" = seller hit the bid
    pub side: String,
    #[serde(deserialize_with = "px::bounded")]
    pub px: Decimal,
    #[serde(deserialize_with = "px::bounded")]
    pub sz: Decimal,
    pub time: u64,
    pub tid: u64,
    /// `[buyer, seller]` as the stream names them; `None` when absent or not two addresses (a
    /// print whose parties cannot be read is still a print).
    #[serde(default, deserialize_with = "trade_users")]
    pub users: Option<[crate::signing::Address; 2]>,
}

impl Trade {
    /// The account that took liquidity: the buyer of a "B" print, the seller of an "A" print.
    pub fn aggressor(&self) -> Option<crate::signing::Address> {
        let [buyer, seller] = self.users?;
        match self.side.as_str() {
            "B" => Some(buyer),
            "A" => Some(seller),
            _ => None,
        }
    }

    /// The account whose resting order was filled.
    pub fn passive(&self) -> Option<crate::signing::Address> {
        let [buyer, seller] = self.users?;
        match self.side.as_str() {
            "B" => Some(seller),
            "A" => Some(buyer),
            _ => None,
        }
    }
}

fn trade_users<'de, D>(d: D) -> std::result::Result<Option<[crate::signing::Address; 2]>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<Value>::deserialize(d)?;
    let Some(Value::Array(items)) = raw else {
        return Ok(None);
    };
    let parse = |v: &Value| {
        v.as_str()
            .and_then(|s| crate::signing::Address::from_hex(s).ok())
    };
    Ok(match items.as_slice() {
        [buyer, seller] => parse(buyer).zip(parse(seller)).map(|(b, s)| [b, s]),
        _ => None,
    })
}

/// One entry of the `fastAssetCtxs` stream: only the fields that changed are present.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FastCtx {
    pub mark: Option<f64>,
    pub mid: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum WsEvent {
    Connected,
    Disconnected(String),
    /// Round-trip time of an application-level ping.
    Latency {
        rtt_ms: f64,
    },
    Book(L2Book),
    AssetCtx {
        coin: String,
        ctx: AssetCtx,
    },
    /// Context of a spot pair (`activeAssetCtx` of a spot coin answers on `activeSpotAssetCtx`).
    /// Its own event, never [`WsEvent::AssetCtx`]: a spot pair has no oracle and no funding, and
    /// hosts feed that one to engines as an oracle update.
    SpotCtx {
        coin: String,
        mark_px: f64,
        mid_px: Option<f64>,
        day_ntl_vlm: f64,
        prev_day_px: f64,
    },
    /// Contexts of one dex in `meta.universe` order (`None` where a slot could not be parsed).
    /// `dex` is empty for the validator dex.
    DexCtxs {
        dex: String,
        ctxs: Vec<Option<AssetCtx>>,
    },
    /// Changed marks / mids across every dex (the first message is a full snapshot).
    FastCtxs(Vec<(String, FastCtx)>),
    /// The perp contexts of the dexes a `pac` frame named, each in `meta.universe` order, as the
    /// connection holds them after merging the frame in: the whole state, not the diff, so a
    /// market whose entry was `{}` is still current. A slot is `None` where no mark and oracle
    /// price has been told yet. `snapshot`: the frame was the first of the connection. These
    /// contexts have no `premium` and no impact prices: `pac` carries none.
    PacCtxs {
        dexes: Vec<(String, Vec<Option<AssetCtx>>)>,
        snapshot: bool,
    },
    Mids {
        dex: Option<String>,
        mids: HashMap<String, f64>,
    },
    Trades(Vec<Trade>),
    OrderUpdates(Vec<OrderUpdate>),
    UserFills {
        is_snapshot: bool,
        fills: Vec<UserFill>,
    },
    /// Funding payments (`userFundings` stream). The snapshot holds the newest 100 rows only.
    UserFundings {
        is_snapshot: bool,
        fundings: Vec<FundingPayment>,
    },
    /// The candle being built (`candle` stream).
    Candle {
        coin: String,
        interval: Option<Interval>,
        candle: Candle,
    },
    /// A frame of a connection that only watches other accounts' fills ([`WsClient::spawn_watch`]):
    /// no other connection ever makes this event.
    Watch(crate::watch::WatchFrame),
}

#[derive(Debug, Clone)]
pub struct WsMessage {
    pub event: WsEvent,
    /// When the frame was read from the socket.
    pub recv_at: Instant,
}

/// An incremental order book update (`WsL2Diff`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct L2Diff {
    #[serde(rename = "c")]
    pub coin: String,
    #[serde(rename = "t")]
    pub time: u64,
    /// `[bids, asks]` levels added or changed
    #[serde(rename = "l")]
    pub levels: (Vec<DiffLevel>, Vec<DiffLevel>),
    /// `[bids, asks]` indexes of levels removed from the previous book
    #[serde(rename = "r", default)]
    pub removed: (Vec<usize>, Vec<usize>),
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct DiffLevel {
    #[serde(rename = "p", deserialize_with = "px::bounded")]
    pub px: Decimal,
    #[serde(rename = "s", deserialize_with = "px::bounded")]
    pub sz: Decimal,
}

/// One decoded frame. Book frames are stateful (snapshot + diffs + BBO overlay) and are turned
/// into [`WsEvent::Book`] by a [`BookTracker`].
#[derive(Debug, Clone, PartialEq)]
pub enum Frame {
    Event(WsEvent),
    /// One `pac` frame as decoded: `[dex, ctxs]` pairs, the entries of `ctxs` as sent.
    Pac(Vec<(String, Vec<Value>)>),
    BookSnapshot(L2Book),
    BookDiff(L2Diff),
    Bbo {
        coin: String,
        time: u64,
        bid: Option<Level>,
        ask: Option<Level>,
    },
}

/// The most a compressed frame may unpack to. (The largest there is, every market of every dex, is a
/// few megabytes.) Deflate packs a thousand to one: a frame of a few megabytes would fill the memory.
const MAX_UNPACKED: u64 = 64 << 20;

/// Compressed payloads are base64 of a raw DEFLATE stream (RFC 1951, no zlib / gzip wrapper).
fn inflate_base64(payload: &str) -> Option<String> {
    use std::io::Read;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload)
        .ok()?;
    let mut text = String::new();
    flate2::read::DeflateDecoder::new(bytes.as_slice())
        .take(MAX_UNPACKED + 1)
        .read_to_string(&mut text)
        .ok()?;
    (text.len() as u64 <= MAX_UNPACKED).then_some(text)
}

/// The most dexes and the most markets of one dex a `pac` mirror keeps (mainnet lists 11 dexes of up
/// to 235 markets, testnet 296 dexes): a frame beyond them is hostile or broken, and is not kept.
const MAX_PAC_DEXES: usize = 2_000;
const MAX_PAC_CTXS: usize = 10_000;

/// What a connection knows of the `pac` stream: the fields of every perp of every dex, merged
/// frame by frame. The first frame after a (re)connection is a snapshot (every field of every
/// market); later ones hold what changed. An explicit `null` is a value (no mid: the book is
/// empty); a missing key is no news.
#[derive(Debug, Default)]
pub struct PacMirror {
    dexes: Vec<(String, Vec<Value>)>,
}

impl PacMirror {
    pub fn clear(&mut self) {
        self.dexes.clear();
    }

    /// Merges one frame in. `None` when it named no dex that could be kept.
    pub fn apply(&mut self, frame: Vec<(String, Vec<Value>)>) -> Option<WsEvent> {
        let snapshot = self.dexes.is_empty();
        let mut touched: Vec<usize> = Vec::with_capacity(frame.len());
        for (dex, ctxs) in frame {
            if ctxs.len() > MAX_PAC_CTXS {
                continue;
            }
            let at = match self.dexes.iter().position(|(name, _)| *name == dex) {
                Some(at) => at,
                None if self.dexes.len() < MAX_PAC_DEXES => {
                    self.dexes.push((dex, Vec::new()));
                    self.dexes.len() - 1
                }
                None => continue,
            };
            let slots = &mut self.dexes[at].1;
            for (i, ctx) in ctxs.into_iter().enumerate() {
                // a market listed since the snapshot is appended, as the universe appends it
                if i == slots.len() {
                    slots.push(Value::Object(serde_json::Map::new()));
                }
                if let (Value::Object(changed), Value::Object(held)) = (ctx, &mut slots[i]) {
                    for (key, value) in changed {
                        held.insert(key, value);
                    }
                }
            }
            if !touched.contains(&at) {
                touched.push(at);
            }
        }
        if touched.is_empty() {
            return None;
        }
        let dexes = touched
            .into_iter()
            .map(|at| {
                let (name, slots) = &self.dexes[at];
                (
                    name.clone(),
                    slots.iter().map(AssetCtx::from_wire).collect(),
                )
            })
            .collect();
        Some(WsEvent::PacCtxs { dexes, snapshot })
    }
}

/// The `[dex, ctxs]` pairs of a decoded `pac` payload; a pair that is not one is skipped.
fn pac_pairs(decoded: &Value) -> Option<Vec<(String, Vec<Value>)>> {
    let pairs = decoded
        .as_array()?
        .iter()
        .filter_map(|pair| {
            let pair = pair.as_array()?;
            Some((
                pair.first()?.as_str()?.to_string(),
                pair.get(1)?.as_array()?.clone(),
            ))
        })
        .collect();
    Some(pairs)
}

#[derive(Debug, Default)]
pub struct BookTracker {
    /// The exchange book exactly as the `l2` stream defines it (snapshot + diffs): the base the
    /// diffs' removal indexes refer to. BBO overlays never touch it.
    books: HashMap<String, L2Book>,
    /// The latest `bbo` of each coin: (time, bid, ask).
    bbos: HashMap<String, (u64, Option<Level>, Option<Level>)>,
    /// The `pac` contexts, merged.
    pac: PacMirror,
}

impl BookTracker {
    pub fn clear(&mut self) {
        self.books.clear();
        self.bbos.clear();
        self.pac.clear();
    }

    /// The `pac` subscription was dropped: its next frame, if it is asked for again, is a snapshot.
    pub fn forget_pac(&mut self) {
        self.pac.clear();
    }

    pub fn forget(&mut self, coin: &str) {
        self.books.remove(coin);
        self.bbos.remove(coin);
    }

    /// The book to deliver: the l2 mirror with the latest BBO overlaid when it is not older.
    fn view(&self, coin: &str) -> L2Book {
        let mirror = self.books.get(coin);
        let mut book = mirror.cloned().unwrap_or_else(|| L2Book {
            coin: coin.to_string(),
            ..Default::default()
        });
        if let Some((time, bid, ask)) = self.bbos.get(coin) {
            if mirror.is_none() || *time >= book.time_ms {
                book.apply_bbo(*time, bid.clone(), ask.clone());
            }
        }
        book
    }

    /// Feeds one frame; returns the event to deliver, if any.
    pub fn apply(&mut self, frame: Frame) -> Option<WsEvent> {
        match frame {
            Frame::Event(event) => Some(event),
            Frame::Pac(frame) => self.pac.apply(frame),
            Frame::BookSnapshot(book) => {
                let coin = book.coin.clone();
                self.books.insert(coin.clone(), book);
                Some(WsEvent::Book(self.view(&coin)))
            }
            Frame::BookDiff(diff) => {
                // A diff without a snapshot (e.g. right after a resubscribe) cannot be applied.
                let book = self.books.get_mut(&diff.coin)?;
                let pairs = |levels: &[DiffLevel]| -> Vec<(Decimal, Decimal)> {
                    levels.iter().map(|l| (l.px, l.sz)).collect()
                };
                book.apply_diff(
                    diff.time,
                    &diff.removed.0,
                    &diff.removed.1,
                    &pairs(&diff.levels.0),
                    &pairs(&diff.levels.1),
                );
                Some(WsEvent::Book(self.view(&diff.coin)))
            }
            Frame::Bbo {
                coin,
                time,
                bid,
                ask,
            } => {
                // Without an `l2` subscription the BBO alone is still a (one-level) book: enough
                // for spreads and venue comparison, not for depth.
                self.bbos.insert(coin.clone(), (time, bid, ask));
                Some(WsEvent::Book(self.view(&coin)))
            }
        }
    }
}

/// Decodes one text frame into a stateless event, for callers that do not track books.
pub fn parse_message(text: &str) -> Option<WsEvent> {
    match parse_frame(text)? {
        Frame::Event(event) => Some(event),
        Frame::BookSnapshot(book) => Some(WsEvent::Book(book)),
        // alone, a `pac` frame has nothing to merge into: it reads as a snapshot
        Frame::Pac(frame) => PacMirror::default().apply(frame),
        _ => None,
    }
}

/// Decodes one text frame. Returns `None` for acks and anything we do not consume.
pub fn parse_frame(text: &str) -> Option<Frame> {
    let value: Value = serde_json::from_str(text).ok()?;
    let channel = value.get("channel")?.as_str()?;
    let data = value.get("data").cloned().unwrap_or(Value::Null);
    let event = match channel {
        "l2" => {
            if let Some(snapshot) = data.get("s") {
                return L2Book::from_wire(snapshot.clone()).map(Frame::BookSnapshot);
            }
            let diff = match (data.get("u"), data.get("c").and_then(|c| c.as_str())) {
                (Some(plain), _) => serde_json::from_value(plain.clone()).ok()?,
                (None, Some(compressed)) => {
                    serde_json::from_str(&inflate_base64(compressed)?).ok()?
                }
                _ => return None,
            };
            return Some(Frame::BookDiff(diff));
        }
        "bbo" => {
            let level = |v: &Value| -> Option<Level> { serde_json::from_value(v.clone()).ok() };
            return Some(Frame::Bbo {
                coin: data["coin"].as_str()?.to_string(),
                time: data["time"].as_u64().unwrap_or(0),
                bid: level(&data["bbo"][0]),
                ask: level(&data["bbo"][1]),
            });
        }
        "l2Book" => L2Book::from_wire(data).map(WsEvent::Book),
        "activeAssetCtx" => {
            let coin = data["coin"].as_str()?.to_string();
            let ctx = AssetCtx::from_wire(&data["ctx"])?;
            Some(WsEvent::AssetCtx { coin, ctx })
        }
        "activeSpotAssetCtx" => {
            let coin = data["coin"].as_str()?.to_string();
            let ctx = crate::spot::spot_ctx_from_wire(&data["ctx"])?;
            Some(WsEvent::SpotCtx {
                coin,
                mark_px: ctx.mark_px,
                mid_px: ctx.mid_px,
                day_ntl_vlm: ctx.day_ntl_vlm,
                prev_day_px: ctx.prev_day_px,
            })
        }
        "assetCtxs" => {
            let dex = data["dex"].as_str().unwrap_or_default().to_string();
            let ctxs = data["ctxs"]
                .as_array()?
                .iter()
                .map(AssetCtx::from_wire)
                .collect();
            Some(WsEvent::DexCtxs { dex, ctxs })
        }
        "pac" => {
            // base64 raw-DEFLATE of `[[dex, [ctx, ...]], ...]`; a plain array is accepted too
            let decoded = match &data {
                Value::String(compressed) => {
                    serde_json::from_str::<Value>(&inflate_base64(compressed)?).ok()?
                }
                other => other.clone(),
            };
            return pac_pairs(&decoded).map(Frame::Pac);
        }
        "fastAssetCtxs" => {
            // Mainnet sends a base64 raw-DEFLATE string; accept a plain object too.
            let map = match &data {
                Value::String(compressed) => {
                    serde_json::from_str::<Value>(&inflate_base64(compressed)?).ok()?
                }
                other => other.clone(),
            };
            let num = |v: &Value| {
                v.as_str()
                    .and_then(|s| s.parse::<f64>().ok())
                    .filter(|v| v.is_finite())
            };
            let entries = map
                .as_object()?
                .iter()
                .map(|(coin, ctx)| {
                    (
                        coin.clone(),
                        FastCtx {
                            mark: num(&ctx["markPx"]),
                            mid: num(&ctx["midPx"]),
                        },
                    )
                })
                .collect();
            Some(WsEvent::FastCtxs(entries))
        }
        "allMids" => {
            let mids = data["mids"]
                .as_object()?
                .iter()
                .filter_map(|(coin, px)| {
                    Some((
                        coin.clone(),
                        px.as_str()?.parse::<f64>().ok().filter(|v| v.is_finite())?,
                    ))
                })
                .collect();
            let dex = data["dex"]
                .as_str()
                .filter(|d| !d.is_empty())
                .map(String::from);
            Some(WsEvent::Mids { dex, mids })
        }
        "trades" => serde_json::from_value(data).ok().map(WsEvent::Trades),
        "orderUpdates" => serde_json::from_value(data).ok().map(WsEvent::OrderUpdates),
        "userFills" => {
            let is_snapshot = data["isSnapshot"].as_bool().unwrap_or(false);
            let fills = serde_json::from_value(data["fills"].clone()).ok()?;
            Some(WsEvent::UserFills { is_snapshot, fills })
        }
        "userFundings" => {
            let is_snapshot = data["isSnapshot"].as_bool().unwrap_or(false);
            // a row that cannot be read does not hide the others
            let fundings = crate::funding::parse_fundings(data.get("fundings")?);
            Some(WsEvent::UserFundings {
                is_snapshot,
                fundings,
            })
        }
        "candle" => {
            // One candle per message (an array is accepted too: its newest candle counts).
            let wire = match &data {
                Value::Array(items) => items.last()?.clone(),
                other => other.clone(),
            };
            let (coin, interval, candle) = Candle::from_wire(&wire)?;
            Some(WsEvent::Candle {
                coin,
                interval,
                candle,
            })
        }
        _ => None,
    };
    event.map(Frame::Event)
}

enum Command {
    Subscribe(Subscription),
    Unsubscribe(Subscription),
    /// Drop the connection and wait this long before reconnecting (a reconnect drill).
    Reconnect(Duration),
    Shutdown,
}

/// Handle to the background connection task. Dropping it shuts the connection down.
pub struct WsClient {
    commands: mpsc::UnboundedSender<Command>,
    /// when the connection last received a frame of any kind (data, pong, a protocol ping)
    last_rx_ms: Arc<AtomicU64>,
}

impl WsClient {
    /// Starts the connection task. `sink` is called for every event, on the connection task;
    /// it must not block (forward into a channel).
    ///
    /// Refuses any URL that is not on the host allow-list ([`crate::endpoints`]).
    pub fn spawn<F>(url: impl Into<String>, sink: F) -> crate::Result<Self>
    where
        F: Fn(WsMessage) + Send + Sync + 'static,
    {
        let url = url.into();
        crate::endpoints::check_url(&url)?;
        Ok(Self::start(url, sink, false))
    }

    /// A connection that only follows other accounts' `userFills` ([`crate::watch`]): its frames
    /// come out as [`WsEvent::Watch`] (fills, the snapshot's trade ids, acknowledgements and the
    /// exchange's refusals) beside the connection's own `Connected` / `Disconnected`. Same host
    /// rule, same reconnect and resubscription as [`WsClient::spawn`].
    pub fn spawn_watch<F>(url: impl Into<String>, sink: F) -> crate::Result<Self>
    where
        F: Fn(WsMessage) + Send + Sync + 'static,
    {
        let url = url.into();
        crate::endpoints::check_url(&url)?;
        Ok(Self::start(url, sink, true))
    }

    /// Tests only (feature `test-endpoints`): the same client, connected to a mock exchange at
    /// `ws://127.0.0.1:<port>/ws` ([`crate::endpoints::check_loopback_url`] refuses anything else).
    #[cfg(feature = "test-endpoints")]
    pub fn spawn_test_endpoint<F>(url: impl Into<String>, sink: F) -> crate::Result<Self>
    where
        F: Fn(WsMessage) + Send + Sync + 'static,
    {
        let url = url.into();
        crate::endpoints::check_loopback_url(&url)?;
        Ok(Self::start(url, sink, false))
    }

    /// Tests only: [`WsClient::spawn_watch`] against a mock exchange.
    #[cfg(feature = "test-endpoints")]
    pub fn spawn_watch_test_endpoint<F>(url: impl Into<String>, sink: F) -> crate::Result<Self>
    where
        F: Fn(WsMessage) + Send + Sync + 'static,
    {
        let url = url.into();
        crate::endpoints::check_loopback_url(&url)?;
        Ok(Self::start(url, sink, true))
    }

    fn start<F>(url: String, sink: F, watch: bool) -> Self
    where
        F: Fn(WsMessage) + Send + Sync + 'static,
    {
        let (commands, receiver) = mpsc::unbounded_channel();
        let last_rx_ms = Arc::new(AtomicU64::new(0));
        tokio::spawn(run(url, receiver, sink, last_rx_ms.clone(), watch));
        WsClient {
            commands,
            last_rx_ms,
        }
    }

    /// Idempotent: subscribing twice to the same feed is a no-op.
    pub fn subscribe(&self, subscription: Subscription) {
        let _ = self.commands.send(Command::Subscribe(subscription));
    }

    pub fn unsubscribe(&self, subscription: Subscription) {
        let _ = self.commands.send(Command::Unsubscribe(subscription));
    }

    /// Drops the connection now and reconnects after `hold`, like a real outage of that length
    /// (exercises the reconnect and resync path).
    pub fn reconnect(&self, hold: Duration) {
        let _ = self.commands.send(Command::Reconnect(hold));
    }

    /// When this connection last received a frame of any kind, in ms since the epoch; 0 before
    /// the first. A pong counts: a quiet market on a live connection keeps this moving.
    pub fn last_rx_ms(&self) -> u64 {
        self.last_rx_ms.load(Ordering::Relaxed)
    }

    /// A client with no connection behind it: commands go nowhere. For offline use of code that
    /// owns clients (benchmarks, tests).
    pub fn detached() -> Self {
        let (commands, _receiver) = mpsc::unbounded_channel();
        WsClient {
            commands,
            last_rx_ms: Arc::new(AtomicU64::new(0)),
        }
    }
}

impl Drop for WsClient {
    fn drop(&mut self) {
        let _ = self.commands.send(Command::Shutdown);
    }
}

fn frame(method: &str, subscription: &Subscription) -> Message {
    Message::Text(json!({ "method": method, "subscription": subscription.to_json() }).to_string())
}

async fn run<F>(
    url: String,
    mut commands: mpsc::UnboundedReceiver<Command>,
    sink: F,
    heard: Arc<AtomicU64>,
    watch: bool,
) where
    F: Fn(WsMessage) + Send + Sync + 'static,
{
    let emit = |event: WsEvent| {
        sink(WsMessage {
            event,
            recv_at: Instant::now(),
        })
    };
    let mut subscriptions: Vec<Subscription> = Vec::new();
    let mut tracker = BookTracker::default();
    let mut backoff = BACKOFF_MIN;
    let mut forced_wait: Option<Duration> = None;

    loop {
        let reason = match tokio::time::timeout(
            Duration::from_secs(10),
            tokio_tungstenite::connect_async(url.as_str()),
        )
        .await
        {
            Err(_) => "connect timeout".to_string(),
            Ok(Err(e)) => format!("connect failed: {e}"),
            Ok(Ok((stream, _))) => {
                backoff = BACKOFF_MIN;
                tracker.clear(); // fresh snapshots follow the resubscription
                emit(WsEvent::Connected);
                let (mut write, mut read) = stream.split();
                let mut failed = None;
                for subscription in &subscriptions {
                    if let Err(e) = write.send(frame("subscribe", subscription)).await {
                        failed = Some(format!("resubscribe failed: {e}"));
                        break;
                    }
                }
                let mut ping = tokio::time::interval(PING_EVERY);
                ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                let mut last_rx = Instant::now();
                let mut ping_sent: Option<Instant> = None;

                let reason = loop {
                    if let Some(reason) = failed.take() {
                        break reason;
                    }
                    tokio::select! {
                        command = commands.recv() => match command {
                            None | Some(Command::Shutdown) => return,
                            Some(Command::Reconnect(hold)) => {
                                forced_wait = Some(hold);
                                break "reconnect requested by the desk".to_string();
                            }
                            Some(Command::Subscribe(subscription)) => {
                                if !subscriptions.contains(&subscription) {
                                    if let Err(e) = write.send(frame("subscribe", &subscription)).await {
                                        failed = Some(format!("send failed: {e}"));
                                    }
                                    subscriptions.push(subscription);
                                }
                            }
                            Some(Command::Unsubscribe(subscription)) => {
                                if let Some(pos) = subscriptions.iter().position(|s| *s == subscription) {
                                    subscriptions.remove(pos);
                                    if let Subscription::L2 { coin, .. } = &subscription {
                                        tracker.forget(coin);
                                    }
                                    if subscription == Subscription::Pac {
                                        tracker.forget_pac();
                                    }
                                    if let Err(e) = write.send(frame("unsubscribe", &subscription)).await {
                                        failed = Some(format!("send failed: {e}"));
                                    }
                                }
                            }
                        },
                        incoming = read.next() => {
                            if matches!(incoming, Some(Ok(_))) {
                                heard.store(crate::now_ms(), Ordering::Relaxed);
                            }
                            match incoming {
                            Some(Ok(Message::Text(text))) => {
                                let recv_at = Instant::now();
                                last_rx = recv_at;
                                let text: &str = text.as_ref();
                                if text.len() < 64 && text.contains("\"pong\"") {
                                    if let Some(sent) = ping_sent.take() {
                                        let rtt_ms = recv_at.duration_since(sent).as_secs_f64() * 1000.0;
                                        sink(WsMessage { event: WsEvent::Latency { rtt_ms }, recv_at });
                                    }
                                } else if watch {
                                    if let Some(frame) = crate::watch::parse_watch_frame(text, crate::now_ms()) {
                                        sink(WsMessage { event: WsEvent::Watch(frame), recv_at });
                                    }
                                } else if let Some(event) = parse_frame(text).and_then(|frame| tracker.apply(frame)) {
                                    sink(WsMessage { event, recv_at });
                                }
                            }
                            Some(Ok(Message::Ping(payload))) => {
                                last_rx = Instant::now();
                                let _ = write.send(Message::Pong(payload)).await;
                            }
                            Some(Ok(Message::Close(_))) => break "closed by server".to_string(),
                            Some(Ok(_)) => last_rx = Instant::now(),
                            Some(Err(e)) => break format!("read error: {e}"),
                            None => break "stream ended".to_string(),
                            }
                        },
                        _ = ping.tick() => {
                            if last_rx.elapsed() > STALE_AFTER {
                                break "no frame from the server, not even a pong (stale connection)".to_string();
                            }
                            ping_sent = Some(Instant::now());
                            if let Err(e) = write.send(Message::Text(r#"{"method":"ping"}"#.to_string())).await {
                                failed = Some(format!("ping failed: {e}"));
                            }
                        }
                    }
                };
                reason
            }
        };

        emit(WsEvent::Disconnected(reason));

        // Keep accepting (un)subscribe commands while we wait, so nothing is lost offline.
        let wait = tokio::time::sleep(forced_wait.take().unwrap_or(backoff));
        tokio::pin!(wait);
        loop {
            tokio::select! {
                _ = &mut wait => break,
                command = commands.recv() => match command {
                    None | Some(Command::Shutdown) => return,
                    Some(Command::Reconnect(_)) => {}
                    Some(Command::Subscribe(subscription)) => {
                        if !subscriptions.contains(&subscription) {
                            subscriptions.push(subscription);
                        }
                    }
                    Some(Command::Unsubscribe(subscription)) => subscriptions.retain(|s| *s != subscription),
                },
            }
        }
        backoff = (backoff * 2).min(BACKOFF_MAX);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The parties of a print as mainnet sends them (`users` = `[buyer, seller]`); a print without
    /// them, or with something else there, is still read.
    #[test]
    fn trade_parties_are_read() {
        let frame = r#"{"channel":"trades","data":[
            {"coin":"BTC","side":"B","px":"59832.0","sz":"0.67695","time":1795973214144,
             "hash":"0x2f05","tid":86142991943006,
             "users":["0xcf3f419d08a5bdc2c6e5fbd9ad70904c5420f95f","0xE330AC756DABF22466317A01F5D1E9BAA00E77A1"]},
            {"coin":"BTC","side":"A","px":"59830.0","sz":"1","time":1,"tid":2},
            {"coin":"BTC","side":"A","px":"59830.0","sz":"1","time":1,"tid":3,"users":["0x01"]},
            {"coin":"BTC","side":"A","px":"59830.0","sz":"1","time":1,"tid":4,"users":["0xzz","0x01"]}
        ]}"#;
        let Some(WsEvent::Trades(trades)) = parse_message(frame) else {
            panic!("not a trades event");
        };
        assert_eq!(trades.len(), 4);
        let buyer = crate::signing::Address::from_hex("0xcf3f419d08a5bdc2c6e5fbd9ad70904c5420f95f")
            .unwrap();
        let seller =
            crate::signing::Address::from_hex("0xe330ac756dabf22466317a01f5d1e9baa00e77a1")
                .unwrap();
        assert_eq!(trades[0].users, Some([buyer, seller]));
        assert_eq!(trades[0].aggressor(), Some(buyer));
        assert_eq!(trades[0].passive(), Some(seller));
        assert!(trades[1..].iter().all(|t| t.users.is_none()));
        assert_eq!(trades[1].aggressor(), None);
        let mut sold = trades[0].clone();
        sold.side = "A".into();
        assert_eq!(sold.aggressor(), Some(seller));
        assert_eq!(sold.passive(), Some(buyer));
    }

    #[test]
    fn subscription_frames() {
        assert_eq!(
            Subscription::L2Book {
                coin: "xyz:NVDA".into(),
                n_sig_figs: None
            }
            .to_json(),
            json!({ "type": "l2Book", "coin": "xyz:NVDA" })
        );
        assert_eq!(
            Subscription::L2Book {
                coin: "BTC".into(),
                n_sig_figs: Some(4)
            }
            .to_json(),
            json!({ "type": "l2Book", "coin": "BTC", "nSigFigs": 4 })
        );
        assert_eq!(
            Subscription::AllMids {
                dex: Some("xyz".into())
            }
            .to_json(),
            json!({ "type": "allMids", "dex": "xyz" })
        );
        assert_eq!(
            Subscription::L2 {
                coin: "xyz:NVDA".into(),
                n_sig_figs: None
            }
            .to_json(),
            json!({ "type": "l2", "c": "xyz:NVDA" })
        );
        assert_eq!(
            Subscription::L2 {
                coin: "xyz:NVDA".into(),
                n_sig_figs: Some(4)
            }
            .to_json(),
            json!({ "type": "l2", "c": "xyz:NVDA", "s": 4 })
        );
        assert_eq!(
            Subscription::Bbo { coin: "BTC".into() }.to_json(),
            json!({ "type": "bbo", "coin": "BTC" })
        );
        assert_eq!(
            Subscription::UserFills {
                user: "0xabc".into()
            }
            .to_json(),
            json!({ "type": "userFills", "user": "0xabc" })
        );
    }

    #[test]
    fn parses_book_and_ctx() {
        let text = r#"{"channel":"l2Book","data":{"coin":"xyz:NVDA","time":1795186749330,"levels":[[{"px":"141.64","sz":"130.395","n":2}],[{"px":"141.65","sz":"97.284","n":2}]]}}"#;
        match parse_message(text) {
            Some(WsEvent::Book(book)) => {
                assert_eq!(book.coin, "xyz:NVDA");
                assert_eq!(book.best_ask().unwrap().sz.to_string(), "97.284");
            }
            other => panic!("unexpected {other:?}"),
        }
        let text = r#"{"channel":"activeAssetCtx","data":{"coin":"xyz:NVDA","ctx":{"funding":"0.0000281734","openInterest":"3030656.4","prevDayPx":"155.06","dayNtlVlm":"446285237.8","premium":"0.002","oraclePx":"141.38","markPx":"141.52","midPx":"141.675","impactPxs":["141.67","141.68"]}}}"#;
        match parse_message(text) {
            Some(WsEvent::AssetCtx { coin, ctx }) => {
                assert_eq!(coin, "xyz:NVDA");
                assert_eq!(ctx.oracle_px, 141.38);
                assert_eq!(ctx.mark_px, 141.52);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn spot_ctx_is_its_own_event() {
        // The subscription is the perp one; the answer of a spot coin comes on another channel.
        assert_eq!(
            Subscription::ActiveAssetCtx {
                coin: "@107".into()
            }
            .to_json(),
            json!({ "type": "activeAssetCtx", "coin": "@107" })
        );
        let text = r#"{"channel":"activeSpotAssetCtx","data":{"coin":"@107","ctx":{"prevDayPx":"58.921","dayNtlVlm":"98765432.1","markPx":"60.54","midPx":"60.5395","circulatingSupply":"333928180.0","coin":"@107","totalSupply":"999990391.6","dayBaseVlm":"1654321.5"}}}"#;
        match parse_message(text) {
            Some(WsEvent::SpotCtx {
                coin,
                mark_px,
                mid_px,
                day_ntl_vlm,
                prev_day_px,
            }) => {
                assert_eq!(coin, "@107");
                assert_eq!(
                    (mark_px, mid_px, day_ntl_vlm, prev_day_px),
                    (60.54, Some(60.5395), 98_765_432.1, 58.921)
                );
            }
            other => panic!("unexpected {other:?}"),
        }
        // A pair without a two-sided book has no mid.
        let text = r#"{"channel":"activeSpotAssetCtx","data":{"coin":"PURR/USDC","ctx":{"prevDayPx":"0.07","dayNtlVlm":"0.0","markPx":"0.070469","midPx":null}}}"#;
        assert!(
            matches!(parse_message(text), Some(WsEvent::SpotCtx { mid_px: None, mark_px, .. }) if mark_px == 0.070469)
        );
        // A spot context has no oracle price, so the perp channel never accepts one, and a
        // context without a mark is dropped.
        let as_perp = r#"{"channel":"activeAssetCtx","data":{"coin":"@107","ctx":{"prevDayPx":"58.921","dayNtlVlm":"1.0","markPx":"60.54","midPx":"60.5395"}}}"#;
        assert_eq!(parse_message(as_perp), None);
        assert_eq!(
            parse_message(
                r#"{"channel":"activeSpotAssetCtx","data":{"coin":"@107","ctx":{"midPx":"60.5"}}}"#
            ),
            None
        );
    }

    #[test]
    fn l2_snapshot_then_diffs() {
        let mut tracker = BookTracker::default();
        // A diff before any snapshot is dropped.
        let early = r#"{"channel":"l2","data":{"u":{"c":"BTC","t":1,"l":[[],[]],"r":[[],[]]}}}"#;
        assert_eq!(tracker.apply(parse_frame(early).unwrap()), None);

        let snapshot = r#"{"channel":"l2","data":{"s":{"coin":"BTC","time":10,"levels":[[{"px":"58061.0","sz":"1","n":1},{"px":"58060.0","sz":"2","n":1},{"px":"58056.0","sz":"3","n":1}],[{"px":"58062.0","sz":"4","n":2},{"px":"58070.0","sz":"5","n":1}]]}}}"#;
        match tracker.apply(parse_frame(snapshot).unwrap()) {
            Some(WsEvent::Book(book)) => assert_eq!((book.bids.len(), book.asks.len()), (3, 2)),
            other => panic!("unexpected {other:?}"),
        }

        // Shape observed on testnet: remove bid #1, add a new bid lower down.
        let plain = r#"{"channel":"l2","data":{"u":{"c":"BTC","t":11,"l":[[{"p":"58023.0","s":"0.001"}],[]],"r":[[1],[]]}}}"#;
        match tracker.apply(parse_frame(plain).unwrap()) {
            Some(WsEvent::Book(book)) => {
                let bids: Vec<String> = book.bids.iter().map(|l| l.px.to_string()).collect();
                assert_eq!(bids, ["58061.0", "58056.0", "58023.0"]);
                assert_eq!(book.time_ms, 11);
            }
            other => panic!("unexpected {other:?}"),
        }

        // Mainnet sends diffs compressed: base64 of a raw DEFLATE stream.
        let diff = r#"{"c":"BTC","t":12,"l":[[],[{"p":"58062.0","s":"9.5"}]],"r":[[],[1]]}"#;
        let mut encoder =
            flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
        std::io::Write::write_all(&mut encoder, diff.as_bytes()).unwrap();
        let payload = base64::engine::general_purpose::STANDARD.encode(encoder.finish().unwrap());
        let frame = format!(r#"{{"channel":"l2","data":{{"c":"{payload}"}}}}"#);
        match tracker.apply(parse_frame(&frame).unwrap()) {
            Some(WsEvent::Book(book)) => {
                assert_eq!(book.asks.len(), 1);
                assert_eq!(book.best_ask().unwrap().sz.to_string(), "9.5");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn context_streams_for_the_radar() {
        assert_eq!(
            Subscription::FastAssetCtxs.to_json(),
            json!({ "type": "fastAssetCtxs" })
        );
        assert_eq!(
            Subscription::AssetCtxs { dex: None }.to_json(),
            json!({ "type": "assetCtxs" })
        );
        assert_eq!(
            Subscription::AssetCtxs {
                dex: Some("xyz".into())
            }
            .to_json(),
            json!({ "type": "assetCtxs", "dex": "xyz" })
        );

        // assetCtxs: positional, aligned with meta.universe (shape observed on mainnet).
        let text = r#"{"channel":"assetCtxs","data":{"dex":"xyz","ctxs":[{"funding":"0.0000318235","openInterest":"14469.19","prevDayPx":"26269.0","dayNtlVlm":"1164707631.69","premium":"0.0008553809","oraclePx":"25135.0","markPx":"25154.0","midPx":"25156.5","impactPxs":["25156.0","25157.0"],"dayBaseVlm":"45322.614"},{"funding":"0.0"}]}}"#;
        match parse_message(text) {
            Some(WsEvent::DexCtxs { dex, ctxs }) => {
                assert_eq!(dex, "xyz");
                assert_eq!(ctxs.len(), 2, "unparseable slots keep their position");
                let ctx = ctxs[0].unwrap();
                assert_eq!((ctx.mark_px, ctx.oracle_px), (25154.0, 25135.0));
                assert_eq!(
                    (ctx.impact_bid, ctx.impact_ask),
                    (Some(25156.0), Some(25157.0))
                );
                assert!((ctx.premium.unwrap() - 0.0008553809).abs() < 1e-12);
                assert!(ctxs[1].is_none());
            }
            other => panic!("unexpected {other:?}"),
        }
        // The validator dex arrives without a dex name.
        match parse_message(r#"{"channel":"assetCtxs","data":{"ctxs":[]}}"#) {
            Some(WsEvent::DexCtxs { dex, .. }) => assert_eq!(dex, ""),
            other => panic!("unexpected {other:?}"),
        }

        // fastAssetCtxs: base64 raw-DEFLATE of a coin -> changed fields map.
        let payload = r#"{"BTC":{"markPx":"56210.0","midPx":"56211.5"},"xyz:NVDA":{"midPx":"128.215"},"@92":{"markPx":"0.91"}}"#;
        let mut encoder =
            flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
        std::io::Write::write_all(&mut encoder, payload.as_bytes()).unwrap();
        let data = base64::engine::general_purpose::STANDARD.encode(encoder.finish().unwrap());
        match parse_message(&format!(r#"{{"channel":"fastAssetCtxs","data":"{data}"}}"#)) {
            Some(WsEvent::FastCtxs(entries)) => {
                let map: HashMap<String, FastCtx> = entries.into_iter().collect();
                assert_eq!(
                    map["BTC"],
                    FastCtx {
                        mark: Some(56210.0),
                        mid: Some(56211.5)
                    }
                );
                assert_eq!(
                    map["xyz:NVDA"],
                    FastCtx {
                        mark: None,
                        mid: Some(128.215)
                    }
                );
                assert_eq!(map.len(), 3);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn inflates_the_documented_example_payload() {
        // From the docs of `fastAssetCtxs`, which uses the same encoding as compressed l2 diffs.
        let text = inflate_base64(
            "q1ZyCnFWsqpWyk0syg6oULJSsjQ3NTDQM1Wq1VFyDfFAkTI2MzXQMwJLVVRWWfmFuTiiyBuamOoZKdXWAgA=",
        )
        .unwrap();
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["xyz:NVDA"]["markPx"], "145.2");
    }

    #[test]
    fn bbo_overlays_the_tracked_book() {
        let mut tracker = BookTracker::default();
        let bbo = r#"{"channel":"bbo","data":{"coin":"BTC","time":20,"bbo":[{"px":"58061.5","sz":"0.3","n":1},{"px":"58063.0","sz":"0.7","n":2}]}}"#;
        match tracker.apply(parse_frame(bbo).unwrap()) {
            Some(WsEvent::Book(book)) => {
                assert_eq!(
                    (book.bids.len(), book.asks.len()),
                    (1, 1),
                    "a BBO alone makes a one-level book"
                );
                assert!((book.spread_bps().unwrap() - 0.258).abs() < 0.01);
            }
            other => panic!("unexpected {other:?}"),
        }
        tracker.forget("BTC");
        let snapshot = r#"{"channel":"l2","data":{"s":{"coin":"BTC","time":10,"levels":[[{"px":"58061.0","sz":"1","n":1}],[{"px":"58062.0","sz":"4","n":2},{"px":"58070.0","sz":"5","n":1}]]}}}"#;
        tracker.apply(parse_frame(snapshot).unwrap());
        match tracker.apply(parse_frame(bbo).unwrap()) {
            Some(WsEvent::Book(book)) => {
                assert_eq!(book.best_bid().unwrap().px.to_string(), "58061.5");
                assert_eq!(book.best_ask().unwrap().px.to_string(), "58063.0");
                assert_eq!(book.bids.len(), 2);
                assert_eq!(book.asks.len(), 2, "the 58062 ask was traded through");
            }
            other => panic!("unexpected {other:?}"),
        }
        // One side of the BBO may be null.
        let one_sided = r#"{"channel":"bbo","data":{"coin":"BTC","time":21,"bbo":[null,{"px":"58063.0","sz":"0.7","n":2}]}}"#;
        match tracker.apply(parse_frame(one_sided).unwrap()) {
            Some(WsEvent::Book(book)) => assert!(book.best_bid().is_none()),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn parses_user_streams() {
        let text = r#"{"channel":"userFills","data":{"isSnapshot":false,"user":"0xabc","fills":[{"coin":"xyz:GOLD","px":"3588.9","sz":"0.0459","side":"B","time":1795172040948,"startPosition":"0.0","dir":"Open Long","closedPnl":"0.0","hash":"0x59","oid":611263252535,"crossed":true,"fee":"0.230622","builderFee":"0.082365","tid":145552421180255,"cloid":"0x143bc1b5bed6576a78a423cb813511ec","feeToken":"USDC","twapId":null}]}}"#;
        match parse_message(text) {
            Some(WsEvent::UserFills { is_snapshot, fills }) => {
                assert!(!is_snapshot);
                let fill = &fills[0];
                assert!(fill.is_buy() && fill.crossed);
                assert_eq!(fill.builder_fee.unwrap().to_string(), "0.082365");
                assert_eq!(
                    fill.cloid().unwrap().to_hex(),
                    "0x143bc1b5bed6576a78a423cb813511ec"
                );
                assert_eq!(fill.fee_token.as_deref(), Some("USDC"));
                assert_eq!(fill.fee_in_base("GOLD"), None);
            }
            other => panic!("unexpected {other:?}"),
        }
        // A spot buy pays its fee in the token bought, a spot sell in USDC.
        let text = r#"{"channel":"userFills","data":{"user":"0xabc","fills":[{"coin":"@107","px":"60.539","sz":"1.0","side":"B","time":1795172040948,"startPosition":"0.0","dir":"Buy","closedPnl":"0.0","hash":"0x5a","oid":611263252540,"crossed":false,"fee":"0.0004","tid":145552421180301,"feeToken":"HYPE"},{"coin":"@107","px":"60.6","sz":"0.99","side":"A","time":1795172040999,"oid":611263252541,"crossed":true,"fee":"0.044995","builderFee":"0.002999","tid":145552421180302,"feeToken":"USDC"},{"coin":"BTC","px":"61709","sz":"0.001","side":"B","time":1,"oid":7,"tid":8}]}}"#;
        match parse_message(text) {
            Some(WsEvent::UserFills { fills, .. }) => {
                assert_eq!(fills[0].fee_token.as_deref(), Some("HYPE"));
                assert_eq!(
                    fills[0]
                        .fee_in_base("HYPE")
                        .map(|fee| fee.to_string())
                        .as_deref(),
                    Some("0.0004"),
                    "1.0 bought, 0.9996 received"
                );
                assert!(
                    fills[0].builder_fee.is_none(),
                    "no builder fee on a spot buy"
                );
                assert_eq!(fills[1].fee_token.as_deref(), Some("USDC"));
                assert!(fills[1].fee_in_base("HYPE").is_none() && fills[1].builder_fee.is_some());
                assert_eq!(
                    fills[2].fee_token, None,
                    "an old message without the field still parses"
                );
                assert_eq!(
                    (fills[2].fee_in_base("BTC"), fills[2].fee_in_base("")),
                    (None, None)
                );
            }
            other => panic!("unexpected {other:?}"),
        }
        let text = r#"{"channel":"orderUpdates","data":[{"order":{"coin":"BTC","side":"A","limitPx":"61710.0","sz":"0.0","oid":5,"timestamp":1,"origSz":"0.01"},"status":"filled","statusTimestamp":2}]}"#;
        match parse_message(text) {
            Some(WsEvent::OrderUpdates(updates)) => {
                assert_eq!(updates[0].status, "filled");
                assert_eq!(updates[0].order.cloid, None);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    /// The `userFundings` stream as mainnet sends it for a public vault address: the snapshot
    /// after the subscription, then the push of an hour.
    #[test]
    fn parses_user_fundings() {
        assert_eq!(
            Subscription::UserFundings {
                user: "0xabc".into()
            }
            .to_json(),
            json!({ "type": "userFundings", "user": "0xabc" })
        );
        let snapshot = r#"{"channel":"userFundings","data":{"isSnapshot":true,"user":"0x010461c14e146ac35fe42271bdc1134ee31c703a","fundings":[{"time":1795845600024,"coin":"ZETA","usdc":"-0.255349","szi":"717778.7","fundingRate":"0.0000125","nSamples":null},{"time":1795845600024,"coin":"DYM","usdc":"0.154345","szi":"-1113401.5","fundingRate":"0.0000125","nSamples":null}]}}"#;
        match parse_message(snapshot) {
            Some(WsEvent::UserFundings {
                is_snapshot,
                fundings,
            }) => {
                assert!(is_snapshot);
                assert_eq!(fundings.len(), 2);
                assert_eq!(
                    (fundings[0].time, fundings[0].coin.as_str()),
                    (1_795_845_600_024, "ZETA")
                );
                assert_eq!(fundings[0].usdc.to_string(), "-0.255349");
                assert_eq!(fundings[1].szi.to_string(), "-1113401.5");
                assert_eq!(fundings[1].funding_rate.to_string(), "0.0000125");
            }
            other => panic!("unexpected {other:?}"),
        }
        let push = r#"{"channel":"userFundings","data":{"user":"0x010461c14e146ac35fe42271bdc1134ee31c703a","fundings":[{"time":1795849200047,"coin":"BTC","usdc":"-0.010509","szi":"-0.04772","fundingRate":"-0.0000036858","nSamples":null},{"time":1795849200047,"coin":"ETH","usdc":"oops","szi":"1"}]}}"#;
        match parse_message(push) {
            Some(WsEvent::UserFundings {
                is_snapshot,
                fundings,
            }) => {
                assert!(!is_snapshot, "a message without the flag is a push");
                assert_eq!(fundings.len(), 1, "a row that cannot be read is left out");
                assert_eq!(
                    (fundings[0].time, fundings[0].coin.as_str()),
                    (1_795_849_200_047, "BTC")
                );
                // a short pays a negative rate
                assert_eq!(fundings[0].usdc.to_string(), "-0.010509");
            }
            other => panic!("unexpected {other:?}"),
        }
        assert_eq!(
            parse_message(r#"{"channel":"userFundings","data":{"user":"0xabc"}}"#),
            None
        );
    }

    #[test]
    fn parses_mids_and_ignores_acks() {
        let text =
            r#"{"channel":"allMids","data":{"mids":{"BTC":"61709.5","xyz:NVDA":"141.675"}}}"#;
        match parse_message(text) {
            Some(WsEvent::Mids { dex, mids }) => {
                assert_eq!(dex, None);
                assert_eq!(mids["xyz:NVDA"], 141.675);
            }
            other => panic!("unexpected {other:?}"),
        }
        assert_eq!(
            parse_message(r#"{"channel":"subscriptionResponse","data":{}}"#),
            None
        );
        assert_eq!(parse_message("not json"), None);
    }

    #[test]
    fn candles_stream_subscription_and_frames() {
        let sub = Subscription::Candle {
            coin: "xyz:NVDA".into(),
            interval: Interval::M5,
        };
        assert_eq!(
            sub.to_json(),
            json!({ "type": "candle", "coin": "xyz:NVDA", "interval": "5m" })
        );
        let text = r#"{"channel":"candle","data":{"t":1795186500000,"T":1795186799999,"s":"xyz:NVDA","i":"5m","o":"141.50","c":"141.62","h":"141.70","l":"141.41","v":"812.3","n":57}}"#;
        match parse_message(text) {
            Some(WsEvent::Candle {
                coin,
                interval,
                candle,
            }) => {
                assert_eq!(coin, "xyz:NVDA");
                assert_eq!(interval, Some(Interval::M5));
                assert_eq!(
                    (candle.t, candle.o, candle.h, candle.l, candle.c, candle.n),
                    (1795186500000, 141.5, 141.7, 141.41, 141.62, 57)
                );
            }
            other => panic!("unexpected {other:?}"),
        }
        // A malformed candle is dropped, never half-applied.
        assert_eq!(
            parse_message(
                r#"{"channel":"candle","data":{"t":1,"s":"BTC","i":"1m","o":"1","c":"1","h":"0.5","l":"2"}}"#
            ),
            None
        );
    }
}
