// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A bot's REST reads answered from the desk's shared socket (owner 20.12, RC7 «A»).
//!
//! A library asks the book, the prices and the last candles over and over by REST, each read
//! weighing on the IP address's minute. The desk follows the same streams once on the shared
//! socket ([`hl_core::ws_hub::RawHub`]) and answers from them, in the exchange's REST format:
//!
//! * `l2Book`: the five best levels of each side from the `fast` book (the exchange pushes it twice
//!   a second; served while its last frame is ≤ 1 s old), the levels behind them from the plain
//!   book of 20 levels (pushed by the exchange about every 18 s, so the deeper part is as old as
//!   that stream's last frame);
//! * `allMids`: the stream's last frame while the socket is alive (the exchange pushes it about
//!   every 12 s: a bot on the exchange's own socket has nothing fresher);
//! * candles: the frames of `candle` merged into the desk's copy of the bots' candles
//!   (`core_bot_candles.rs`), so the tail of a history is no read at all.
//!
//! A stream not yet heard, older than its rule or cut by a reconnect gives `None`: the read goes
//! the way it went before (one REST read for every bot waiting on it). The streams are subscribed
//! on first use, dropped after [`IDLE_MS`] unused, and at most [`MAX_HELD`] are held (the least
//! recently used goes first), with at most [`MAX_SUB_MSGS`] subscribe messages a minute — far
//! inside the exchange's 1000 subscriptions and 2000 messages a minute for one address.

use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

/// The `fast` book's last frame may be this old to serve a bot (owner: ≤ 1 s for the book).
pub(crate) const BOOK_FRESH_MS: u64 = 1_000;
/// The plain book of 20 levels is pushed about every 18 s: its last frame within this is current.
pub(crate) const DEPTH_FRESH_MS: u64 = 30_000;
/// `allMids` is pushed about every 12 s and its answer says no time: a read is served from the last frame only this
/// long after it, and otherwise from the one REST read all the bots share.
pub(crate) const MIDS_FRESH_MS: u64 = 2_000;
/// The socket is alive when anything was heard on it within this.
pub(crate) const ALIVE_MS: u64 = 2_000;
/// A stream no bot read for this long is dropped.
pub(crate) const IDLE_MS: u64 = 5 * 60_000;
/// The most streams held for reads (the hub's share is 600; the bots' own sockets use the rest).
pub(crate) const MAX_HELD: usize = 200;
/// The most subscribe and unsubscribe messages a minute sent for reads.
pub(crate) const MAX_SUB_MSGS: usize = 120;
/// The candles kept of one candle stream, by open time.
const CANDLE_ROWS: usize = 120;
/// Levels of a REST book side.
const LEVELS: usize = 20;

struct Held {
    sub: Value,
    used_ms: u64,
    /// the first frame heard since it was subscribed or since the last gap: the stream is whole from here
    since_ms: Option<u64>,
    /// the last frame's data and when it was heard
    last: Option<(u64, Value)>,
    /// candle streams: the rows heard since `since_ms`, by open time
    rows: BTreeMap<u64, Value>,
}

/// What the desk holds for reads on one socket. Pure: the hub is driven from [`streams_for`].
#[derive(Default)]
pub(crate) struct Store {
    held: HashMap<String, Held>,
    msgs: VecDeque<u64>,
    alive_ms: u64,
}

/// What [`Store::want`] asks of the socket.
#[derive(Default, Debug, PartialEq)]
pub(crate) struct Moves {
    pub subscribe: Vec<Value>,
    pub unsubscribe: Vec<Value>,
}

impl Store {
    /// These streams are read now: the new ones are subscribed, the idle and the least recently used dropped.
    pub(crate) fn want(&mut self, subs: &[Value], now: u64) -> Moves {
        let mut moves = Moves::default();
        while self
            .msgs
            .front()
            .is_some_and(|t| now.saturating_sub(*t) > 60_000)
        {
            self.msgs.pop_front();
        }
        let idle: Vec<String> = self
            .held
            .iter()
            .filter(|(_, h)| now.saturating_sub(h.used_ms) > IDLE_MS)
            .map(|(k, _)| k.clone())
            .collect();
        for key in idle {
            if let Some(h) = self.held.remove(&key) {
                self.msgs.push_back(now);
                moves.unsubscribe.push(h.sub);
            }
        }
        for sub in subs {
            let Some(key) = hl_core::ws_hub::sub_key(sub) else {
                continue;
            };
            if let Some(h) = self.held.get_mut(&key) {
                h.used_ms = now;
                continue;
            }
            if self.msgs.len() + 2 > MAX_SUB_MSGS {
                continue;
            }
            if self.held.len() >= MAX_HELD {
                let oldest = self
                    .held
                    .iter()
                    .min_by_key(|(_, h)| h.used_ms)
                    .map(|(k, _)| k.clone());
                if let Some(h) = oldest.and_then(|k| self.held.remove(&k)) {
                    self.msgs.push_back(now);
                    moves.unsubscribe.push(h.sub);
                }
            }
            self.msgs.push_back(now);
            self.held.insert(
                key,
                Held {
                    sub: sub.clone(),
                    used_ms: now,
                    since_ms: None,
                    last: None,
                    rows: BTreeMap::new(),
                },
            );
            moves.subscribe.push(sub.clone());
        }
        moves
    }

    /// A frame of the socket (any stream: it says the socket is alive).
    pub(crate) fn frame(&mut self, key: &str, heard_ms: u64, data: &Value) {
        self.alive_ms = self.alive_ms.max(heard_ms);
        let Some(h) = self.held.get_mut(key) else {
            return;
        };
        h.since_ms.get_or_insert(heard_ms);
        if let Some(t) = key
            .starts_with("candle:")
            .then(|| data.get("t").and_then(Value::as_u64))
            .flatten()
        {
            h.rows.insert(t, data.clone());
            while h.rows.len() > CANDLE_ROWS {
                h.rows.pop_first();
            }
        }
        h.last = Some((heard_ms, data.clone()));
    }

    /// The socket was cut: nothing heard before is whole any more.
    pub(crate) fn gap(&mut self) {
        for h in self.held.values_mut() {
            h.since_ms = None;
            h.last = None;
            h.rows.clear();
        }
    }

    fn alive(&self, now: u64) -> bool {
        now.saturating_sub(self.alive_ms) <= ALIVE_MS
    }

    fn last(&self, key: &str, now: u64, fresh_ms: u64) -> Option<&(u64, Value)> {
        self.held
            .get(key)?
            .last
            .as_ref()
            .filter(|(heard, _)| now.saturating_sub(*heard) <= fresh_ms)
    }

    /// `l2Book` in the REST format: `{coin, time, levels: [bids, asks]}`.
    pub(crate) fn book(&self, coin: &str, now: u64) -> Option<Value> {
        if !self.alive(now) {
            return None;
        }
        let (_, fast) = self.last(&format!("l2Book:{coin}:fast"), now, BOOK_FRESH_MS)?;
        let depth = self
            .last(&format!("l2Book:{coin}"), now, DEPTH_FRESH_MS)
            .map(|(_, d)| d);
        let side = |i: usize, better: fn(f64, f64) -> bool| -> Option<Value> {
            let top = fast["levels"].get(i)?.as_array()?;
            let mut rows: Vec<Value> = top.iter().take(LEVELS).cloned().collect();
            let edge = top.last().and_then(px);
            if let (Some(edge), Some(deep)) = (
                edge,
                depth
                    .and_then(|d| d["levels"].get(i))
                    .and_then(Value::as_array),
            ) {
                rows.extend(
                    deep.iter()
                        .filter(|l| px(l).is_some_and(|p| better(edge, p)))
                        .take(LEVELS.saturating_sub(rows.len()))
                        .cloned(),
                );
            }
            Some(Value::Array(rows))
        };
        let bids = side(0, |edge, p| p < edge)?;
        let asks = side(1, |edge, p| p > edge)?;
        Some(json!({ "coin": coin, "time": fast["time"], "levels": [bids, asks] }))
    }

    /// `allMids` in the REST format: the map of coin to mid.
    pub(crate) fn mids(&self, now: u64) -> Option<Value> {
        if !self.alive(now) {
            return None;
        }
        let (_, data) = self.last("allMids", now, MIDS_FRESH_MS)?;
        data.get("mids").filter(|m| m.is_object()).cloned()
    }

    /// The rows of a candle stream heard since it is whole, and since when; `None` when it is not whole or the socket is silent.
    pub(crate) fn candles(
        &self,
        coin: &str,
        interval: &str,
        now: u64,
    ) -> Option<(u64, Vec<(u64, Value)>)> {
        if !self.alive(now) {
            return None;
        }
        let h = self.held.get(&format!("candle:{coin}:{interval}"))?;
        let since = h.since_ms?;
        Some((since, h.rows.iter().map(|(t, r)| (*t, r.clone())).collect()))
    }

    pub(crate) fn held(&self) -> usize {
        self.held.len()
    }
}

fn px(level: &Value) -> Option<f64> {
    level.get("px")?.as_str()?.parse().ok()
}

/// The subscriptions a REST read is answered from: `None` for a read the socket does not answer.
pub(crate) fn subs_of(body: &Value) -> Option<Vec<Value>> {
    let kind = body.get("type")?.as_str()?;
    match kind {
        "l2Book" => {
            // a grouped book (nSigFigs / mantissa) is another stream: by REST as before
            if ["nSigFigs", "mantissa"]
                .iter()
                .any(|f| body.get(*f).is_some_and(|v| !v.is_null()))
            {
                return None;
            }
            let coin = body.get("coin")?.as_str()?;
            Some(vec![
                json!({ "type": "l2Book", "coin": coin, "fast": true }),
                json!({ "type": "l2Book", "coin": coin }),
            ])
        }
        "allMids" => {
            // the socket's allMids is the main dex's
            let dex = body.get("dex").and_then(Value::as_str).unwrap_or("");
            dex.is_empty().then(|| vec![json!({ "type": "allMids" })])
        }
        "candleSnapshot" => {
            let req = &body["req"];
            let coin = req.get("coin")?.as_str()?;
            let interval = req.get("interval")?.as_str()?;
            Some(vec![
                json!({ "type": "candle", "coin": coin, "interval": interval }),
            ])
        }
        _ => None,
    }
}

// ---- the live part: one store per socket url, fed by the hub ----

type Shared = Arc<Mutex<Store>>;

fn stores() -> &'static Mutex<HashMap<String, Shared>> {
    static STORES: OnceLock<Mutex<HashMap<String, Shared>>> = OnceLock::new();
    STORES.get_or_init(Default::default)
}

/// The store of this socket, its listener started at the first use. `None`: no hub for this url
/// (not the exchange's host, as in tests against a mock): the reads go by REST.
fn streams_for(url: &str) -> Option<(Shared, Arc<hl_core::ws_hub::RawHub>)> {
    let hub = crate::hl_compat::hub_for(url)?;
    let mut all = stores().lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(store) = all.get(url) {
        return Some((store.clone(), hub));
    }
    let store: Shared = Arc::default();
    all.insert(url.to_string(), store.clone());
    if tokio::runtime::Handle::try_current().is_ok() {
        let mut frames = hub.frames();
        let fed = store.clone();
        tokio::spawn(async move {
            use hl_core::ws_hub::HubEvent;
            use tokio::sync::broadcast::error::RecvError;
            loop {
                match frames.recv().await {
                    Ok(HubEvent::Frame(f)) => fed
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .frame(&f.key, f.heard_ms, &f.value["data"]),
                    Ok(HubEvent::Gap { .. }) | Err(RecvError::Lagged(_)) => {
                        fed.lock().unwrap_or_else(PoisonError::into_inner).gap()
                    }
                    Ok(HubEvent::Refused(sub)) => {
                        let key = hl_core::ws_hub::sub_key(&sub).unwrap_or_default();
                        let mut fed = fed.lock().unwrap_or_else(PoisonError::into_inner);
                        fed.held.remove(&key);
                    }
                    Err(RecvError::Closed) => break,
                }
            }
        });
    }
    Some((store, hub))
}

/// Holds the streams this read is answered from (subscribing what is new) and gives the store.
fn follow(url: &str, body: &Value, now: u64) -> Option<Shared> {
    let subs = subs_of(body)?;
    let (store, hub) = streams_for(url)?;
    let moves = store
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .want(&subs, now);
    for sub in &moves.unsubscribe {
        hub.unsubscribe(sub);
    }
    for sub in &moves.subscribe {
        if hub.subscribe(sub).is_err() {
            // the hub's share is spent: not held, the read goes by REST
            store
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .held
                .remove(&hl_core::ws_hub::sub_key(sub).unwrap_or_default());
        }
    }
    Some(store)
}

/// A bot's `l2Book` or `allMids` from the socket; `None`: by REST.
pub(crate) fn answer(url: &str, body: &Value, now: u64) -> Option<Value> {
    let store = follow(url, body, now)?;
    let store = store.lock().unwrap_or_else(PoisonError::into_inner);
    match body.get("type")?.as_str()? {
        "l2Book" => store.book(body.get("coin")?.as_str()?, now),
        "allMids" => store.mids(now),
        _ => None,
    }
}

/// A bot's `candleSnapshot`: the stream of its market and interval is held, and what it heard since it is whole.
pub(crate) fn candles(url: &str, body: &Value, now: u64) -> Option<(u64, Vec<(u64, Value)>)> {
    let store = follow(url, body, now)?;
    let req = &body["req"];
    let store = store.lock().unwrap_or_else(PoisonError::into_inner);
    store.candles(
        req.get("coin")?.as_str()?,
        req.get("interval")?.as_str()?,
        now,
    )
}

/// The streams held for reads on this socket (for `/api/bots`).
pub(crate) fn held(url: &str) -> usize {
    stores()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(url)
        .map(|s| s.lock().unwrap_or_else(PoisonError::into_inner).held())
        .unwrap_or(0)
}

// ---- where the bots' reads went: the socket, REST of the exchange, a read endpoint ----

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Route {
    Stream,
    Rest,
    Endpoint,
}

impl Route {
    fn name(self) -> &'static str {
        match self {
            Route::Stream => "stream",
            Route::Rest => "rest",
            Route::Endpoint => "endpoint",
        }
    }
}

#[derive(Default)]
struct Tally {
    /// (bot, route, kind) -> reads since the desk started
    all: HashMap<(u32, Route, String), u64>,
    /// the reads of the last minute: (time, bot, route, kind)
    minute: VecDeque<(u64, u32, Route, String)>,
}

fn tally() -> &'static Mutex<Tally> {
    static TALLY: OnceLock<Mutex<Tally>> = OnceLock::new();
    TALLY.get_or_init(Default::default)
}

/// A bot's read of the market and the way it was answered.
pub(crate) fn note(bot: u32, route: Route, kind: &str, now: u64) {
    let mut t = tally().lock().unwrap_or_else(PoisonError::into_inner);
    *t.all.entry((bot, route, kind.to_string())).or_default() += 1;
    t.minute.push_back((now, bot, route, kind.to_string()));
    while t
        .minute
        .front()
        .is_some_and(|(at, ..)| now.saturating_sub(*at) > 60_000)
    {
        t.minute.pop_front();
    }
}

fn counts_where(now: u64, of: impl Fn(u32) -> bool) -> Value {
    let t = tally().lock().unwrap_or_else(PoisonError::into_inner);
    let mut all: HashMap<&'static str, u64> = HashMap::new();
    let mut minute: HashMap<&'static str, u64> = HashMap::new();
    let mut kinds: BTreeMap<String, HashMap<&'static str, u64>> = BTreeMap::new();
    for ((bot, route, kind), n) in &t.all {
        if of(*bot) {
            *all.entry(route.name()).or_default() += n;
            *kinds
                .entry(kind.clone())
                .or_default()
                .entry(route.name())
                .or_default() += n;
        }
    }
    for (at, bot, route, _) in &t.minute {
        if of(*bot) && now.saturating_sub(*at) <= 60_000 {
            *minute.entry(route.name()).or_default() += 1;
        }
    }
    let side = |m: &HashMap<&'static str, u64>| {
        json!({ "stream": m.get("stream").copied().unwrap_or(0), "rest": m.get("rest").copied().unwrap_or(0),
            "endpoint": m.get("endpoint").copied().unwrap_or(0) })
    };
    json!({
        "all": side(&all),
        "minute": side(&minute),
        "by_kind": kinds.iter().map(|(k, m)| { let mut v = side(m); v["kind"] = json!(k); v }).collect::<Vec<_>>(),
    })
}

/// One bot's reads by way: `{all: {stream, rest, endpoint}, minute: {...}, by_kind: [...]}`.
pub(crate) fn counts(bot: u32, now: u64) -> Value {
    counts_where(now, |b| b == bot)
}

/// Every bot's reads by way.
pub(crate) fn totals(now: u64) -> Value {
    counts_where(now, |_| true)
}

#[cfg(test)]
#[path = "bot_stream_tests.rs"]
mod tests;
