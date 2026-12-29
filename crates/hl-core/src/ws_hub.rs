// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! One shared connection to the exchange for every bot (T-034).
//!
//! Hyperliquid allows 10 connections and 1000 subscriptions to one IP address. A bot that opens
//! its own socket spends them; ten bots on a desk would spend them all. The desk keeps ONE socket
//! upstream, counts the subscriptions of its bots and subscribes to each distinct one once; every
//! frame it reads is handed to a local broadcast, and each bot's socket takes the frames of its
//! own subscriptions. The last bot to leave a subscription ends it upstream.
//!
//! The frames are passed on as the exchange wrote them, so a bot reads the same bytes as from the
//! exchange. Market channels only: what is about the account is the desk's to say (`core_bots.rs`).

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, mpsc};
use tokio_tungstenite::tungstenite::Message;

const PING_EVERY: Duration = Duration::from_secs(2);
const STALE_AFTER: Duration = Duration::from_secs(6);
const BACKOFF_MIN: Duration = Duration::from_millis(500);
const BACKOFF_MAX: Duration = Duration::from_secs(10);
/// A connection that stood this long starts the pauses between attempts anew. One that is cut at once does not: the
/// exchange allows 30 new connections a minute to one IP address, the desk's own socket among them.
const STEADY_AFTER: Duration = Duration::from_secs(60);
/// The exchange answers a subscription to a market it does not have by cutting the connection, which is every bot's.
/// A subscription that is the first one left without an answer this many times in a row is not sent again.
const CUTS_TO_REFUSE: u32 = 3;
/// A connection cut later than this after a subscription was sent was not cut on it. (Shorter in this file's tests.)
const BLAME_WITHIN: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 10 });
/// How long such a subscription is refused to every bot, before the exchange may be asked again.
const REFUSED_MS: u64 = 10 * 60 * 1_000;
/// The exchange's limit of subscriptions to one IP address, with room left for the desk itself.
pub const MAX_UPSTREAM_SUBS: usize = 600;

/// The subscription types a bot gets from the shared socket (market data, nothing of an account).
pub const MARKET_TYPES: [&str; 6] = [
    "allMids",
    "l2Book",
    "trades",
    "bbo",
    "candle",
    "activeAssetCtx",
];

/// How long the frames of a subscription are kept for a bot that asks what it missed.
pub const HISTORY_MS: u64 = 15 * 60 * 1_000;
/// The most text kept for one subscription (a deep book twice a second fills it before the time does).
const HISTORY_BYTES: usize = 8 * 1024 * 1024;
/// The most text kept for all subscriptions together: past it the oldest frames go first, whichever
/// stream they belong to. A bot sees it as it sees the 15 minutes: the first frame it is given has
/// its own number and time.
const HISTORY_TOTAL_BYTES: usize = 32 * 1024 * 1024;

/// A frame of the exchange as the hub heard it.
#[derive(Debug)]
pub struct HubFrame {
    /// the stream it belongs to: `trades:BTC`, `l2Book:ETH`, `candle:BTC:1m`, `allMids`
    pub key: String,
    /// its number in that stream since the hub started, by one; a reconnect does not reset it
    pub seq: u64,
    /// when the hub heard it (local clock, ms)
    pub heard_ms: u64,
    pub text: Arc<str>,
    pub value: Value,
}

/// What the hub tells the bots' sockets.
#[derive(Debug, Clone)]
pub enum HubEvent {
    Frame(Arc<HubFrame>),
    /// The connection to the exchange was lost: nothing was heard between `from_ms` (the last
    /// frame before it) and `to_ms` (subscribed again).
    Gap {
        from_ms: u64,
        to_ms: u64,
    },
    /// The exchange cuts the connection on this subscription: it is dropped, and nobody follows it any more.
    Refused(Arc<Value>),
}

/// A frame kept for a bot that asks what it missed: its text only. The parsed tree of a frame
/// takes 10 to 24 times its text (a `fast` book: 0.5 KB of text, 10 KB parsed), so it is parsed
/// again when it is asked for instead of being held for every frame of every stream.
#[derive(Debug, Clone)]
pub struct Kept {
    pub seq: u64,
    pub heard_ms: u64,
    pub text: Arc<str>,
}

/// The frames kept of every followed stream, with the text they take: of each and of all.
#[derive(Default)]
struct Streams {
    of: HashMap<String, (VecDeque<Kept>, usize)>,
    total: usize,
}

impl Streams {
    fn forget(&mut self, stream: &str) {
        if let Some((_, bytes)) = self.of.remove(stream) {
            self.total -= bytes;
        }
    }

    /// Lets the oldest frame of all go; `false` when nothing is kept.
    fn drop_oldest(&mut self) -> bool {
        let oldest = self
            .of
            .values_mut()
            .filter(|(frames, _)| !frames.is_empty())
            .min_by_key(|(frames, _)| frames.front().map(|f| f.heard_ms));
        let Some((frames, bytes)) = oldest else {
            return false;
        };
        if let Some(old) = frames.pop_front() {
            *bytes -= old.text.len();
            self.total -= old.text.len();
        }
        true
    }
}

type History = Arc<Mutex<Streams>>;
type Counts = Arc<Mutex<HashMap<String, (Value, usize)>>>;
type Refusals = Arc<Mutex<HashMap<String, u64>>>;

enum Cmd {
    Sub(Value),
    Unsub(Value),
    Shutdown,
}

/// The state a bot's page and `/api/bots` read.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct HubStats {
    pub connected: bool,
    pub upstream_subs: usize,
    pub local_subs: usize,
    pub reconnects: u64,
    pub last_frame_ms: u64,
}

impl HubStats {
    /// `connecting` until the first connection stands, then `connected` or `lost`.
    pub fn state(&self) -> &'static str {
        match (self.connected, self.reconnects) {
            (true, _) => "connected",
            (false, 0) => "connecting",
            (false, _) => "lost",
        }
    }
}

pub struct RawHub {
    commands: mpsc::UnboundedSender<Cmd>,
    frames: broadcast::Sender<HubEvent>,
    history: History,
    /// canonical text of a subscription -> (the subscription, how many bot subscriptions use it)
    counts: Counts,
    /// canonical text of a subscription the exchange cut the connection on -> until when it is refused
    refused: Refusals,
    connected: Arc<AtomicBool>,
    reconnects: Arc<AtomicU64>,
    last_frame: Arc<AtomicU64>,
}

fn canon(sub: &Value) -> String {
    sub.to_string()
}

impl RawHub {
    /// Opens the shared connection (it connects when the first subscription asks). Refuses a host
    /// that is not the exchange's.
    pub fn spawn(url: impl Into<String>) -> crate::Result<Arc<Self>> {
        let url = url.into();
        crate::endpoints::check_url(&url)?;
        Ok(Self::start(url))
    }

    /// Tests only: the same hub against a mock exchange on loopback.
    #[cfg(feature = "test-endpoints")]
    pub fn spawn_test_endpoint(url: impl Into<String>) -> crate::Result<Arc<Self>> {
        let url = url.into();
        crate::endpoints::check_loopback_url(&url)?;
        Ok(Self::start(url))
    }

    fn start(url: String) -> Arc<Self> {
        let (commands, receiver) = mpsc::unbounded_channel();
        let (frames, _) = broadcast::channel(4_096);
        let history: History = Arc::default();
        let hub = Arc::new(RawHub {
            commands,
            frames: frames.clone(),
            history: history.clone(),
            counts: Arc::default(),
            refused: Arc::default(),
            connected: Arc::new(AtomicBool::new(false)),
            reconnects: Arc::new(AtomicU64::new(0)),
            last_frame: Arc::new(AtomicU64::new(0)),
        });
        tokio::spawn(run(
            url,
            receiver,
            frames,
            history,
            hub.connected.clone(),
            hub.reconnects.clone(),
            hub.last_frame.clone(),
            (hub.counts.clone(), hub.refused.clone()),
        ));
        hub
    }

    /// A bot subscribes: the exchange is asked only for the first of each kind. `Err` when the
    /// desk's share of the exchange's subscriptions is spent, or when the exchange would cut the connection on it.
    pub fn subscribe(&self, sub: &Value) -> Result<(), String> {
        if let Some(why) = cut_on(sub) {
            return Err(format!("Invalid subscription {sub}: {why}"));
        }
        let key = canon(sub);
        let refused = self
            .refused
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&key)
            .is_some_and(|until| crate::now_ms() < *until);
        if refused {
            return Err(refusal(sub));
        }
        let mut counts = self.counts.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((_, n)) = counts.get_mut(&key) {
            *n += 1;
            return Ok(());
        }
        // the frames of two groupings do not say which is which
        if grouped(sub)
            && counts
                .values()
                .any(|(other, _)| grouped(other) && sub_key(other) == sub_key(sub))
        {
            return Err("this market's book is already followed with another nSigFigs; KERF passes one grouping of a market at a time".into());
        }
        if counts.len() >= MAX_UPSTREAM_SUBS {
            return Err(format!(
                "the desk's share of the exchange's subscriptions ({MAX_UPSTREAM_SUBS}) is spent"
            ));
        }
        counts.insert(key, (sub.clone(), 1));
        let _ = self.commands.send(Cmd::Sub(sub.clone()));
        Ok(())
    }

    /// A bot leaves a subscription (or its socket closes); the last one out ends it upstream.
    pub fn unsubscribe(&self, sub: &Value) {
        let key = canon(sub);
        let mut counts = self.counts.lock().unwrap_or_else(PoisonError::into_inner);
        let Some((_, n)) = counts.get_mut(&key) else {
            return;
        };
        *n -= 1;
        if *n == 0 {
            counts.remove(&key);
            let _ = self.commands.send(Cmd::Unsub(sub.clone()));
            // nobody follows it: what is kept would go stale without a word
            if let Some(stream) = sub_key(sub) {
                if !counts
                    .values()
                    .any(|(other, _)| sub_key(other).as_deref() == Some(&stream))
                {
                    self.history
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .forget(&stream);
                }
            }
        }
    }

    pub fn frames(&self) -> broadcast::Receiver<HubEvent> {
        self.frames.subscribe()
    }

    /// How many listen to the frames.
    pub fn listeners(&self) -> usize {
        self.frames.receiver_count()
    }

    /// The frames still held because a listener has not read them.
    pub fn waiting(&self) -> usize {
        self.frames.len()
    }

    /// Hands an event to every listener, as the connection does (a test's way in).
    #[doc(hidden)]
    pub fn hand_out(&self, event: HubEvent) {
        let _ = self.frames.send(event);
    }

    /// The frames of a subscription heard since `since_ms`, oldest first: `None` when no bot
    /// follows it (nothing is kept for a stream nobody is subscribed to).
    /// Their texts, not parsed: 15 minutes of one stream parsed at once take tens of megabytes.
    pub fn history(&self, sub: &Value, since_ms: u64) -> Option<Vec<Kept>> {
        let key = sub_key(sub)?;
        let followed = self
            .counts
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .values()
            .any(|(other, _)| sub_key(other).as_deref() == Some(&key));
        if !followed {
            return None;
        }
        let history = self.history.lock().unwrap_or_else(PoisonError::into_inner);
        let kept = history.of.get(&key).into_iter();
        Some(
            kept.flat_map(|(frames, _)| frames)
                .filter(|f| f.heard_ms >= since_ms)
                .cloned()
                .collect(),
        )
    }

    pub fn stats(&self) -> HubStats {
        let counts = self.counts.lock().unwrap_or_else(PoisonError::into_inner);
        HubStats {
            connected: self.connected.load(Ordering::Relaxed),
            upstream_subs: counts.len(),
            local_subs: counts.values().map(|(_, n)| n).sum(),
            reconnects: self.reconnects.load(Ordering::Relaxed),
            last_frame_ms: self.last_frame.load(Ordering::Relaxed),
        }
    }
}

impl Drop for RawHub {
    fn drop(&mut self) {
        let _ = self.commands.send(Cmd::Shutdown);
    }
}

/// A book with its prices grouped (`nSigFigs`): other prices than the plain one.
fn grouped(sub: &Value) -> bool {
    sub.get("nSigFigs").is_some_and(|n| !n.is_null())
}

/// What the exchange cuts the connection on without a word, by the subscription alone (tried on its public socket,
/// 24.12.2026): a grouping it does not have. A market it does not have is the caller's to know.
fn cut_on(sub: &Value) -> Option<&'static str> {
    if sub["type"] != "l2Book" {
        return None;
    }
    let (figs, mantissa) = (&sub["nSigFigs"], &sub["mantissa"]);
    if !figs.is_null() && !figs.as_u64().is_some_and(|n| (2..=5).contains(&n)) {
        return Some("nSigFigs is 2, 3, 4, 5 or null");
    }
    if !mantissa.is_null() && !(*figs == 5 && (*mantissa == 2 || *mantissa == 5)) {
        return Some("mantissa is 2 or 5, and only with nSigFigs 5");
    }
    None
}

/// What a bot is told of a subscription the exchange cuts the connection on.
pub fn refusal(sub: &Value) -> String {
    format!("Invalid subscription {sub}: the exchange closes the connection on it (does this market exist?)")
}

/// Is `echo`, what the exchange says it subscribed, this subscription? It adds the fields left out.
fn echoes(sub: &Value, echo: &Value) -> bool {
    sub.as_object().is_some_and(|fields| {
        fields
            .iter()
            .all(|(name, value)| value.is_null() || echo.get(name) == Some(value))
    })
}

/// The stream a subscription asks for: its type and the key of its data (the coin, the coin and
/// interval of a candle). The three kinds of `l2Book` are three streams: plain (20 levels, a frame in 5 to 18 s), `fast`
/// (5 levels, twice a second) and grouped.
pub fn sub_key(sub: &Value) -> Option<String> {
    let kind = sub.get("type").and_then(Value::as_str)?;
    let coin = || sub.get("coin").and_then(Value::as_str);
    match kind {
        "allMids" => Some(kind.to_string()),
        "l2Book" => Some(format!(
            "{kind}:{}{}",
            coin()?,
            if sub["fast"] == true {
                ":fast"
            } else if grouped(sub) {
                ":grouped"
            } else {
                ""
            }
        )),
        "bbo" | "activeAssetCtx" | "trades" => Some(format!("{kind}:{}", coin()?)),
        "candle" => Some(format!(
            "{kind}:{}:{}",
            coin()?,
            sub.get("interval").and_then(Value::as_str)?
        )),
        _ => None,
    }
}

/// The stream a frame of the exchange belongs to, in the words of `sub_key`.
pub fn frame_key(frame: &Value) -> Option<String> {
    let kind = frame.get("channel").and_then(Value::as_str)?;
    let data = &frame["data"];
    let coin = |v: &Value| v.get("coin").and_then(Value::as_str).map(str::to_string);
    match kind {
        "allMids" => Some(kind.to_string()),
        "l2Book" => Some(format!(
            "{kind}:{}{}",
            coin(data)?,
            if data["fast"] == true {
                ":fast"
            } else if data.get("spread").is_some_and(|s| !s.is_null()) {
                ":grouped"
            } else {
                ""
            }
        )),
        "bbo" | "activeAssetCtx" => Some(format!("{kind}:{}", coin(data)?)),
        "trades" => Some(format!("{kind}:{}", data.get(0).and_then(coin)?)),
        "candle" => Some(format!(
            "{kind}:{}:{}",
            data.get("s").and_then(Value::as_str)?,
            data.get("i").and_then(Value::as_str)?
        )),
        _ => None,
    }
}

/// Does this frame of the exchange belong to this subscription?
pub fn frame_matches(sub: &Value, frame: &Value) -> bool {
    sub_key(sub).is_some_and(|key| frame_key(frame).as_deref() == Some(&key))
}

/// Keeps a frame for the bots that ask what they missed, within the time and the size kept.
fn remember(history: &History, frame: &Arc<HubFrame>) {
    let mut history = history.lock().unwrap_or_else(PoisonError::into_inner);
    let (frames, bytes) = history.of.entry(frame.key.clone()).or_default();
    let before = *bytes;
    *bytes += frame.text.len();
    frames.push_back(Kept {
        seq: frame.seq,
        heard_ms: frame.heard_ms,
        text: frame.text.clone(),
    });
    while frames.front().is_some_and(|old| {
        *bytes > HISTORY_BYTES || frame.heard_ms.saturating_sub(old.heard_ms) > HISTORY_MS
    }) {
        if let Some(old) = frames.pop_front() {
            *bytes -= old.text.len();
        }
    }
    let now = *bytes;
    history.total = history.total - before + now;
    while history.total > HISTORY_TOTAL_BYTES && history.drop_oldest() {}
}

fn wire(method: &str, sub: &Value) -> Message {
    Message::Text(json!({ "method": method, "subscription": sub }).to_string())
}

/// A subscription on this connection: when it was sent, and whether the exchange has answered it.
struct Asked {
    at: Instant,
    answered: bool,
}

impl Asked {
    fn now() -> Asked {
        Asked {
            at: Instant::now(),
            answered: false,
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run(
    url: String,
    mut commands: mpsc::UnboundedReceiver<Cmd>,
    frames: broadcast::Sender<HubEvent>,
    history: History,
    connected: Arc<AtomicBool>,
    reconnects: Arc<AtomicU64>,
    last_frame: Arc<AtomicU64>,
    (counts, refused): (Counts, Refusals),
) {
    let mut subs: Vec<Value> = Vec::new();
    // how many connections in a row were cut with this subscription the first one not answered
    let mut cuts: HashMap<String, u32> = HashMap::new();
    let mut backoff = BACKOFF_MIN;
    // the number of the last frame of each stream, kept across reconnects
    let mut seqs: HashMap<String, u64> = HashMap::new();
    // when the connection was lost (the last frame heard before it), until the bots are told
    let mut lost_ms: Option<u64> = None;
    // nothing to listen to until the first bot asks: no idle socket
    loop {
        if subs.is_empty() {
            match commands.recv().await {
                None | Some(Cmd::Shutdown) => return,
                Some(Cmd::Sub(s)) => subs.push(s),
                Some(Cmd::Unsub(_)) => continue,
            }
        }
        let attempt = tokio::time::timeout(
            Duration::from_secs(10),
            tokio_tungstenite::connect_async(url.as_str()),
        )
        .await;
        if let Ok(Ok((stream, _))) = attempt {
            let since = Instant::now();
            connected.store(true, Ordering::Relaxed);
            let (mut write, mut read) = stream.split();
            let mut failed = false;
            // the suspected ones last: the others are answered before the connection is cut
            subs.sort_by_key(|s| cuts.get(&canon(s)).copied().unwrap_or(0));
            let mut asked: Vec<Asked> = subs.iter().map(|_| Asked::now()).collect();
            let mut cut = false;
            for s in &subs {
                if write.send(wire("subscribe", s)).await.is_err() {
                    failed = true;
                    break;
                }
            }
            if let (false, Some(from_ms)) = (failed, lost_ms.take()) {
                // the bots' sockets fill what they can of the gap and say what they could not
                let _ = frames.send(HubEvent::Gap {
                    from_ms,
                    to_ms: crate::now_ms(),
                });
            }
            let mut ping = tokio::time::interval(PING_EVERY);
            ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            let mut last_rx = Instant::now();
            while !failed {
                tokio::select! {
                    command = commands.recv() => match command {
                        None | Some(Cmd::Shutdown) => { connected.store(false, Ordering::Relaxed); return; }
                        Some(Cmd::Sub(s)) => {
                            if !subs.contains(&s) {
                                failed = write.send(wire("subscribe", &s)).await.is_err();
                                subs.push(s);
                                asked.push(Asked::now());
                            }
                        }
                        Some(Cmd::Unsub(s)) => {
                            if let Some(at) = subs.iter().position(|x| *x == s) {
                                subs.remove(at);
                                asked.remove(at);
                                failed = write.send(wire("unsubscribe", &s)).await.is_err();
                            }
                        }
                    },
                    incoming = read.next() => match incoming {
                        Some(Ok(Message::Text(text))) => {
                            last_rx = Instant::now();
                            let text: &str = text.as_ref();
                            // the pong and the exchange's own answers are the hub's, not the bots'
                            if text.contains("\"subscriptionResponse\"") {
                                let echo = serde_json::from_str::<Value>(text).unwrap_or_default();
                                let echo = &echo["data"]["subscription"];
                                for (sub, asked) in subs.iter().zip(asked.iter_mut()) {
                                    if !asked.answered && echoes(sub, echo) {
                                        asked.answered = true;
                                        cuts.remove(&canon(sub));
                                    }
                                }
                                continue;
                            }
                            if text.contains("\"pong\"") {
                                continue;
                            }
                            let Ok(value) = serde_json::from_str::<Value>(text) else { continue };
                            let Some(key) = frame_key(&value) else { continue };
                            // a frame of the stream is an answer too: the echo may leave out a field the bot wrote
                            for (sub, asked) in subs.iter().zip(asked.iter_mut()) {
                                if !asked.answered && sub_key(sub).as_ref() == Some(&key) {
                                    asked.answered = true;
                                    cuts.remove(&canon(sub));
                                }
                            }
                            let heard_ms = crate::now_ms();
                            last_frame.store(heard_ms, Ordering::Relaxed);
                            let seq = seqs.entry(key.clone()).or_insert(0);
                            *seq += 1;
                            let frame = Arc::new(HubFrame { key, seq: *seq, heard_ms, text: Arc::from(text), value });
                            remember(&history, &frame);
                            let _ = frames.send(HubEvent::Frame(frame));
                        }
                        Some(Ok(Message::Ping(p))) => {
                            last_rx = Instant::now();
                            let _ = write.send(Message::Pong(p)).await;
                        }
                        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => (failed, cut) = (true, true),
                        Some(Ok(_)) => last_rx = Instant::now(),
                    },
                    _ = ping.tick() => {
                        if last_rx.elapsed() > STALE_AFTER
                            || write.send(Message::Text(r#"{"method":"ping"}"#.to_string())).await.is_err()
                        {
                            failed = true;
                        }
                    }
                }
            }
            if since.elapsed() >= STEADY_AFTER {
                backoff = BACKOFF_MIN;
            }
            // one the connection stood with is not what cuts it, answered or not
            for (sub, asked) in subs.iter().zip(&asked) {
                if asked.at.elapsed() >= BLAME_WITHIN {
                    cuts.remove(&canon(sub));
                }
            }
            // Only when another one was answered on this connection: a line that drops by itself accuses nobody.
            let others = asked.iter().any(|a| a.answered);
            let suspect = asked
                .iter()
                .position(|a| !a.answered && a.at.elapsed() < BLAME_WITHIN);
            if let Some(at) = suspect.filter(|_| cut && others) {
                let key = canon(&subs[at]);
                let times = cuts.entry(key.clone()).or_insert(0);
                *times += 1;
                if *times >= CUTS_TO_REFUSE {
                    let sub = subs.remove(at);
                    cuts.remove(&key);
                    tracing::warn!(
                        "the exchange cuts the bots' connection on {sub}: it is not sent again"
                    );
                    counts
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .remove(&key);
                    let now = crate::now_ms();
                    let mut until = refused.lock().unwrap_or_else(PoisonError::into_inner);
                    until.retain(|_, until| *until > now);
                    until.insert(key, now + REFUSED_MS);
                    drop(until);
                    let _ = frames.send(HubEvent::Refused(Arc::new(sub)));
                }
            }
            // counted first: a lost connection never reads as one not made yet
            reconnects.fetch_add(1, Ordering::SeqCst);
            connected.store(false, Ordering::SeqCst);
            if lost_ms.is_none() {
                let heard = last_frame.load(Ordering::Relaxed);
                lost_ms = Some(if heard > 0 { heard } else { crate::now_ms() });
            }
        }
        let wait = tokio::time::sleep(backoff);
        tokio::pin!(wait);
        loop {
            tokio::select! {
                _ = &mut wait => break,
                command = commands.recv() => match command {
                    None | Some(Cmd::Shutdown) => return,
                    Some(Cmd::Sub(s)) => { if !subs.contains(&s) { subs.push(s); } }
                    Some(Cmd::Unsub(s)) => subs.retain(|x| *x != s),
                },
            }
        }
        backoff = (backoff * 2).min(BACKOFF_MAX);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn one_grouping_of_a_market_at_a_time() {
        let hub = RawHub::start("ws://127.0.0.1:1".into());
        let book = |n: u64| json!({ "type": "l2Book", "coin": "ETH", "nSigFigs": n });
        assert!(hub.subscribe(&book(5)).is_ok() && hub.subscribe(&book(5)).is_ok());
        assert!(hub.subscribe(&book(4)).is_err());
        assert!(hub
            .subscribe(&json!({ "type": "l2Book", "coin": "ETH" }))
            .is_ok());
        hub.unsubscribe(&book(5));
        hub.unsubscribe(&book(5));
        assert!(hub.subscribe(&book(4)).is_ok());
    }

    #[test]
    fn a_frame_goes_to_the_subscription_of_its_market_only() {
        let eth = json!({ "type": "l2Book", "coin": "ETH" });
        let book = json!({ "channel": "l2Book", "data": { "coin": "ETH", "levels": [[], []] } });
        assert!(frame_matches(&eth, &book));
        assert!(!frame_matches(
            &json!({ "type": "l2Book", "coin": "BTC" }),
            &book
        ));
        assert!(!frame_matches(
            &json!({ "type": "bbo", "coin": "ETH" }),
            &book
        ));
        let trades = json!({ "channel": "trades", "data": [{ "coin": "BTC", "px": "1" }] });
        assert!(frame_matches(
            &json!({ "type": "trades", "coin": "BTC" }),
            &trades
        ));
        assert!(!frame_matches(
            &json!({ "type": "trades", "coin": "ETH" }),
            &trades
        ));
        let candle = json!({ "channel": "candle", "data": { "s": "BTC", "i": "1m" } });
        assert!(frame_matches(
            &json!({ "type": "candle", "coin": "BTC", "interval": "1m" }),
            &candle
        ));
        assert!(!frame_matches(
            &json!({ "type": "candle", "coin": "BTC", "interval": "5m" }),
            &candle
        ));
        // three kinds of book, three streams: a grouped price never reaches a bot that follows the plain book
        let kinds = [json!({}), json!({ "fast": true }), json!({ "nSigFigs": 5 })];
        let frames = [
            json!({}),
            json!({ "fast": true }),
            json!({ "spread": "1.0" }),
        ];
        for (i, kind) in kinds.iter().enumerate() {
            let mut sub = json!({ "type": "l2Book", "coin": "ETH", "mantissa": null });
            sub.as_object_mut()
                .unwrap()
                .extend(kind.as_object().unwrap().clone());
            for (j, extra) in frames.iter().enumerate() {
                let mut data = json!({ "coin": "ETH", "levels": [[], []] });
                data.as_object_mut()
                    .unwrap()
                    .extend(extra.as_object().unwrap().clone());
                let frame = json!({ "channel": "l2Book", "data": data });
                assert_eq!(frame_matches(&sub, &frame), i == j, "{sub} {frame}");
            }
        }
        let mids = json!({ "channel": "allMids", "data": { "mids": {} } });
        assert!(frame_matches(&json!({ "type": "allMids" }), &mids));
    }

    #[tokio::test]
    async fn the_exchange_is_asked_once_per_subscription_and_left_by_the_last() {
        let hub = Arc::new(RawHub {
            commands: mpsc::unbounded_channel().0,
            frames: broadcast::channel(4).0,
            history: Arc::default(),
            counts: Arc::default(),
            refused: Arc::default(),
            connected: Arc::new(AtomicBool::new(false)),
            reconnects: Arc::new(AtomicU64::new(0)),
            last_frame: Arc::new(AtomicU64::new(0)),
        });
        let sub = json!({ "type": "l2Book", "coin": "ETH" });
        hub.subscribe(&sub).unwrap();
        hub.subscribe(&sub).unwrap();
        let s = hub.stats();
        assert_eq!((s.upstream_subs, s.local_subs), (1, 2));
        assert_eq!(s.state(), "connecting", "never connected is not lost");
        let after = |connected, reconnects| {
            HubStats {
                connected,
                reconnects,
                ..s
            }
            .state()
        };
        assert_eq!((after(true, 0), after(false, 1)), ("connected", "lost"));
        hub.unsubscribe(&sub);
        assert_eq!(hub.stats().upstream_subs, 1);
        hub.unsubscribe(&sub);
        assert_eq!((hub.stats().upstream_subs, hub.stats().local_subs), (0, 0));
    }

    /// A mock of the exchange's socket on loopback: every connection gets a `trades` frame of BTC
    /// every 20 ms, numbered by `tid`; a connection is cut when `cut` is notified.
    async fn mock_exchange(
        cut: Arc<tokio::sync::Notify>,
        down_ms: u64,
    ) -> (String, Arc<AtomicU64>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let tid = Arc::new(AtomicU64::new(0));
        let counter = tid.clone();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let Ok(mut socket) = tokio_tungstenite::accept_async(stream).await else {
                    continue;
                };
                let mut every = tokio::time::interval(Duration::from_millis(20));
                loop {
                    tokio::select! {
                        _ = cut.notified() => break,
                        _ = every.tick() => {
                            let n = counter.fetch_add(1, Ordering::Relaxed) + 1;
                            let frame = json!({ "channel": "trades", "data": [{ "coin": "BTC", "px": "1", "sz": "1", "time": crate::now_ms(), "tid": n }] });
                            if socket.send(Message::Text(frame.to_string())).await.is_err() { break; }
                        }
                        incoming = socket.next() => if !matches!(incoming, Some(Ok(_))) { break },
                    }
                }
                drop(socket);
                // the exchange is away for a while: the trades go on without the hub
                let until = Instant::now() + Duration::from_millis(down_ms);
                while Instant::now() < until {
                    counter.fetch_add(1, Ordering::Relaxed);
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            }
        });
        (url, tid)
    }

    /// A mock that answers subscriptions as the exchange does: with its echo, and one for a market it does not have by
    /// cutting the connection. `mute`: it cuts every connection before any answer.
    async fn mock_that_cuts(mute: bool) -> (String, Arc<AtomicU64>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let connections = Arc::new(AtomicU64::new(0));
        let counter = connections.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let Ok(mut socket) = tokio_tungstenite::accept_async(stream).await else {
                    continue;
                };
                counter.fetch_add(1, Ordering::Relaxed);
                while let Some(Ok(Message::Text(text))) = socket.next().await {
                    let asked: Value = serde_json::from_str(&text).unwrap();
                    if mute || asked["subscription"]["coin"] == "NOPE" {
                        break;
                    }
                    if asked["method"] != "subscribe" {
                        continue;
                    }
                    let mut echo = asked.clone();
                    echo["subscription"]["fast"] = json!(false);
                    let coin = &asked["subscription"]["coin"];
                    for frame in [
                        json!({ "channel": "subscriptionResponse", "data": echo }),
                        json!({ "channel": "bbo", "data": { "coin": coin, "time": 1, "bbo": [] } }),
                    ] {
                        let _ = socket.send(Message::Text(frame.to_string())).await;
                    }
                }
            }
        });
        (url, connections)
    }

    /// (24.12.2026, on the running program) One bot asked for the book of a market that does not exist, and every bot
    /// lost its prices for minutes: the exchange cuts the connection on it, and the hub sent it again each time.
    #[tokio::test]
    async fn a_subscription_the_exchange_cuts_the_connection_on_is_dropped_and_the_others_go_on() {
        let (url, connections) = mock_that_cuts(false).await;
        let hub = RawHub::start(url);
        let mut events = hub.frames();
        let bbo = |coin: &str| json!({ "type": "bbo", "coin": coin });
        for coin in ["ETH", "NOPE", "BTC"] {
            hub.subscribe(&bbo(coin)).unwrap();
        }
        let refused = loop {
            match tokio::time::timeout(Duration::from_secs(20), events.recv()).await {
                Ok(Ok(HubEvent::Refused(sub))) => break sub,
                Ok(Ok(_)) => {}
                other => panic!("the refusal, not {other:?}"),
            }
        };
        assert_eq!(*refused, bbo("NOPE"));
        let why = hub.subscribe(&bbo("NOPE")).unwrap_err();
        assert!(why.contains("does this market exist"), "{why}");
        assert_eq!(hub.stats().upstream_subs, 2, "the others stay");
        // both are heard on the next connection, and that one stands
        let mut heard = std::collections::BTreeSet::new();
        while heard.len() < 2 {
            match tokio::time::timeout(Duration::from_secs(20), events.recv()).await {
                Ok(Ok(HubEvent::Frame(f))) => drop(heard.insert(f.key.clone())),
                Ok(Ok(_)) => {}
                other => panic!("frames, not {other:?}"),
            }
        }
        let made = connections.load(Ordering::Relaxed);
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        assert_eq!(connections.load(Ordering::Relaxed), made);
        assert!(hub.stats().connected);
    }

    /// A line that drops by itself before any answer accuses no subscription, and the attempts get rarer.
    #[tokio::test]
    async fn a_line_that_drops_by_itself_costs_no_bot_its_subscription() {
        let (url, connections) = mock_that_cuts(true).await;
        let hub = RawHub::start(url);
        let mut events = hub.frames();
        for coin in ["ETH", "BTC"] {
            hub.subscribe(&json!({ "type": "bbo", "coin": coin }))
                .unwrap();
        }
        tokio::time::sleep(Duration::from_secs(8)).await;
        let made = connections.load(Ordering::Relaxed);
        assert!((3..=6).contains(&made), "{made} connections in 8 s");
        assert_eq!(hub.stats().upstream_subs, 2);
        while let Ok(event) = events.try_recv() {
            assert!(!matches!(event, HubEvent::Refused(_)), "{event:?}");
        }
    }

    /// (the second auditor, 24.12.2026) The exchange's echo may leave out a field the bot wrote, and then nothing answers
    /// that subscription. A line that drops now and then, long after it was sent, does not make it the one to blame.
    #[tokio::test]
    async fn a_subscription_the_connection_stood_with_is_not_blamed_when_it_drops() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let connections = Arc::new(AtomicU64::new(0));
        let counter = connections.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let Ok(mut socket) = tokio_tungstenite::accept_async(stream).await else {
                    continue;
                };
                counter.fetch_add(1, Ordering::Relaxed);
                let stands = BLAME_WITHIN + Duration::from_millis(300);
                let _ = tokio::time::timeout(stands, async {
                    while let Some(Ok(Message::Text(text))) = socket.next().await {
                        let mut echo: Value = serde_json::from_str(&text).unwrap();
                        if let Some(fields) = echo["subscription"].as_object_mut() {
                            fields.remove("note");
                        }
                        let answer = json!({ "channel": "subscriptionResponse", "data": echo });
                        let _ = socket.send(Message::Text(answer.to_string())).await;
                    }
                })
                .await;
            }
        });
        let hub = RawHub::start(url);
        let mut events = hub.frames();
        hub.subscribe(&json!({ "type": "bbo", "coin": "ETH", "note": 1 }))
            .unwrap();
        hub.subscribe(&json!({ "type": "bbo", "coin": "BTC" }))
            .unwrap();
        let started = Instant::now();
        while connections.load(Ordering::Relaxed) < 5 {
            assert!(
                started.elapsed() < Duration::from_secs(60),
                "it connects again"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(hub.stats().upstream_subs, 2, "nobody lost its stream");
        while let Ok(event) = events.try_recv() {
            assert!(!matches!(event, HubEvent::Refused(_)), "{event:?}");
        }
    }

    #[tokio::test]
    async fn a_grouping_the_exchange_does_not_have_never_reaches_it() {
        let hub = RawHub::start("ws://127.0.0.1:1".into());
        let book = |figs: Value, mantissa: Value| json!({ "type": "l2Book", "coin": "ETH", "nSigFigs": figs, "mantissa": mantissa });
        let none = Value::Null;
        for bad in [
            book(json!(1), none.clone()),
            book(json!(6), none.clone()),
            book(json!(0), none.clone()),
            book(json!("5"), none.clone()),
            book(json!(5), json!(1)),
            book(json!(4), json!(2)),
            book(none.clone(), json!(2)),
        ] {
            let why = hub.subscribe(&bad).unwrap_err();
            assert!(why.starts_with("Invalid subscription"), "{why}");
        }
        for good in [
            book(none.clone(), none.clone()),
            book(json!(5), json!(2)),
            book(json!(5), json!(5)),
            book(json!(2), none.clone()),
        ] {
            hub.subscribe(&good).unwrap();
            hub.unsubscribe(&good);
        }
    }

    /// What is kept for 15 minutes is the text: the parsed frame goes once the sockets have read it
    /// (it is 10 to 24 times the text, and a bot reading many books held hundreds of megabytes).
    #[test]
    fn a_kept_frame_holds_its_text_and_not_the_parsed_tree() {
        let history: History = Arc::default();
        let text = r#"{"channel":"trades","data":[{"coin":"BTC","px":"1.50","tid":7}]}"#;
        let frame = Arc::new(HubFrame {
            key: "trades:BTC".into(),
            seq: 1,
            heard_ms: 1_000,
            text: Arc::from(text),
            value: serde_json::from_str(text).unwrap(),
        });
        let parsed = Arc::downgrade(&frame);
        remember(&history, &frame);
        drop(frame);
        assert!(parsed.upgrade().is_none(), "the parsed frame is let go");
        let kept = history.lock().unwrap();
        let (frames, bytes) = &kept.of["trades:BTC"];
        assert_eq!((frames.len(), *bytes), (1, text.len()));
        assert_eq!(&*frames[0].text, text);
    }

    /// Many streams together keep no more than the hub's own limit: the oldest frames go first,
    /// whichever stream they belong to, and a stream nobody follows gives its share back.
    #[test]
    fn all_streams_together_stay_within_the_hubs_limit() {
        let history: History = Arc::default();
        let megabyte: Arc<str> = Arc::from("x".repeat(1024 * 1024));
        let (streams, each) = (20_u64, 5_u64);
        for n in 0..streams * each {
            remember(
                &history,
                &Arc::new(HubFrame {
                    key: format!("l2Book:C{}", n % streams),
                    seq: n / streams + 1,
                    heard_ms: 1_000 + n,
                    text: megabyte.clone(),
                    value: Value::Null,
                }),
            );
        }
        let mut kept = history.lock().unwrap();
        assert_eq!(kept.total, HISTORY_TOTAL_BYTES);
        let left: usize = kept.of.values().map(|(frames, _)| frames.len()).sum();
        assert_eq!(left, 32, "100 MB came in, 32 MB is kept");
        let oldest = kept.of.values().flat_map(|(f, _)| f).map(|f| f.heard_ms);
        assert_eq!(oldest.min(), Some(1_000 + 68), "the 68 oldest frames went");
        let share = kept.of["l2Book:C0"].1;
        kept.forget("l2Book:C0");
        assert_eq!(kept.total, HISTORY_TOTAL_BYTES - share);
    }

    #[tokio::test]
    async fn a_cut_of_the_connection_is_told_as_a_gap_and_the_numbers_of_a_stream_go_on() {
        let cut = Arc::new(tokio::sync::Notify::new());
        let (url, _tid) = mock_exchange(cut.clone(), 300).await;
        let hub = RawHub::start(url);
        let sub = json!({ "type": "trades", "coin": "BTC" });
        let mut events = hub.frames();
        hub.subscribe(&sub).unwrap();
        let mut before = Vec::new();
        while before.len() < 5 {
            match tokio::time::timeout(Duration::from_secs(10), events.recv()).await {
                Ok(Ok(HubEvent::Frame(f))) => before.push(f),
                other => panic!("a frame, not {other:?}"),
            }
        }
        assert_eq!(before[0].key, "trades:BTC");
        let seqs: Vec<u64> = before.iter().map(|f| f.seq).collect();
        assert_eq!(seqs, vec![1, 2, 3, 4, 5]);
        let asked = crate::now_ms();
        cut.notify_one();
        // frames already on their way may still come; then the gap, then frames again
        let mut last = before.last().unwrap().clone();
        let (from_ms, to_ms) = loop {
            match tokio::time::timeout(Duration::from_secs(15), events.recv()).await {
                Ok(Ok(HubEvent::Frame(f))) => last = f,
                Ok(Ok(HubEvent::Gap { from_ms, to_ms })) => break (from_ms, to_ms),
                other => panic!("the gap, not {other:?}"),
            }
        };
        assert_eq!(
            from_ms, last.heard_ms,
            "the gap starts at the last frame heard"
        );
        assert!(
            to_ms >= asked + 300,
            "the exchange was away for 300 ms: {from_ms}..{to_ms}"
        );
        let after = match tokio::time::timeout(Duration::from_secs(10), events.recv()).await {
            Ok(Ok(HubEvent::Frame(f))) => f,
            other => panic!("a frame after the gap, not {other:?}"),
        };
        assert_eq!(
            after.seq,
            last.seq + 1,
            "the hub's numbers have no hole of their own"
        );
        let (tid_before, tid_after) = (
            last.value["data"][0]["tid"].as_u64().unwrap(),
            after.value["data"][0]["tid"].as_u64().unwrap(),
        );
        assert!(
            tid_after > tid_before + 5,
            "trades went by while the hub was away: {tid_before} -> {tid_after}"
        );
        // what was heard is kept for the bot that asks, on both sides of the gap
        let kept = hub.history(&sub, 0).expect("the stream is followed");
        assert!(kept.len() > 5 && kept.windows(2).all(|w| w[1].seq == w[0].seq + 1));
        assert!(hub
            .history(&sub, to_ms)
            .unwrap()
            .iter()
            .all(|f| f.heard_ms >= to_ms));
        assert!(hub
            .history(&json!({ "type": "trades", "coin": "ETH" }), 0)
            .is_none());
        hub.unsubscribe(&sub);
        assert!(
            hub.history(&sub, 0).is_none(),
            "nothing is kept for a stream nobody follows"
        );
    }
}
