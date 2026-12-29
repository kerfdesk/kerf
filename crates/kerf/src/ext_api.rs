// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Local automation API: `/api/ext/v1/*` (REST plus a WebSocket event stream).
//!
//! For scripts on this machine (a signal bot, a TradingView bridge, a screener, a Telegram or
//! Discord notifier): read the radar and the desk's state, start KERF's own engines, receive live
//! events. `kerf.exe` itself still talks to nothing but Hyperliquid.
//!
//! * off until switched on in Setup (`[extensions] enabled`); while off it answers `404`;
//! * served on the desk's own loopback listener only (`127.0.0.1`), behind its Host / Origin check;
//! * every request needs `Authorization: Bearer <token>`, or it gets `401`. There are two
//!   independent random 256-bit tokens, generated on this machine and kept next to the config:
//!   - Read-Only (`kerf-ext-read.token`): every `GET` (capabilities, radar, state, markets,
//!     scorecard, candles) and the event stream. Any `POST` answers `403 insufficient_scope`;
//!   - Trade (`kerf-ext.token`): everything;
//! * CORS deny-all: a request with an `Origin` or any `Sec-Fetch-*` header (every browser sends
//!   them) is refused with `403`;
//! * a request bucket per scope answers `429` with `Retry-After` when a script runs away;
//! * a task from an extension takes the same path as the button in the UI (certified fee path,
//!   rate guard, stale-data guard, HIP-3 Guard, FLATTEN ALL), after the extension order cap
//!   (`max_order_usd`) and the optional list of markets extensions may trade (`allowed_coins`);
//! * `POST /signals` is idempotent: a `signal_id` seen in the last 10 minutes never starts a
//!   second task, and the first answer comes back with `deduplicated: true`;
//! * every error is `{"ok": false, "error": {"code", "message", "hint"}}` with an exact status;
//! * the last 20 requests (allowed or refused, and why) show in Setup -> API Activity Log.

// Handlers return `Result<_, Response>` so a refusal is built where it is found. The cost is one
// small allocation per refused request.
#![allow(clippy::result_large_err)]

use crate::api::Shared;
use crate::config::{Config, ExecMode};
use crate::core::{
    ApiRequest, ChaseParams, CoreHandle, ExtFlags, ExtLink, ExtTx, IntentTag, LadderParams,
    PairParams, RiskParams, TwapParams, EXT_CAP,
};
use crate::extensions::{default_dirs, ExtensionSet};
use axum::body::{Body, Bytes};
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, Request, State};
use axum::http::header::{AUTHORIZATION, HOST, ORIGIN, RETRY_AFTER, WWW_AUTHENTICATE};
use axum::http::{HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use hl_core::candles::Interval;
use hl_core::{now_ms, Network};
use hl_engines::bracket::BracketConfig;
use hl_engines::hip3_guard::GuardProfile;
use hl_engines::ladder::Profile;
use hl_engines::passive_twap::SliceMode;
use hl_engines::radar::{RadarClass, RadarFilter};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::{Duration, Instant};
use tokio::sync::broadcast::error::RecvError;

#[path = "ext_hook.rs"]
pub mod hook;
pub use hook::{hook_router, HookRuntime};
/// `POST /intents`, the pause and the UI's side of the BOTS chip
#[path = "ext_intents.rs"]
pub(crate) mod intents;

/// Version of the API's schema (also the path prefix).
pub const SCHEMA: &str = "kerf.ext.v1";
/// Events published on `/api/ext/v1/stream` (the topics a client can filter on).
pub const EVENTS: [&str; 9] = [
    "fill",
    "markout",
    "toxic_retreat",
    "guard_trip",
    "radar_signal",
    "funding_flip",
    "alert",
    "intent",
    "bots",
];
/// Requests shown in Setup -> API Activity Log.
const ACTIVITY_KEEP: usize = 20;
/// `signal_id`s are remembered this long (a repeat inside the window never trades twice)...
pub const SIGNAL_TTL_MS: u64 = 600_000;
/// ...and at most this many at once (the oldest are forgotten first): more than the rate limits of the token and the
/// webhook let through in that time (4_215).
const SIGNAL_MAX: usize = 8_192;
/// Concurrent stream connections.
const MAX_STREAMS: usize = 16;
/// The stream's heartbeat: a WebSocket ping and a `heartbeat` message this often.
pub const HEARTBEAT_MS: u64 = 15_000;
/// A stream client that cannot take a message for this long is disconnected (it never holds
/// anyone else up: events are broadcast, a slow client only skips them).
const SEND_TIMEOUT_MS: u64 = 10_000;
/// Request buckets: sustained requests per second and burst, per scope.
pub const READ_BUCKET: (f64, f64) = (20.0, 40.0);
pub const TRADE_BUCKET: (f64, f64) = (5.0, 10.0);
/// A script may name itself for the activity log (`/signals` also takes a `source` field).
const SOURCE_HEADER: &str = "x-kerf-source";
/// Bodies of refused requests up to this size are read before the answer (see `drain_small_body`)...
const DRAIN_LIMIT: usize = 64 * 1024;
/// ...if they arrive within this time.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(5);
/// The handlers' body limit: axum's default, which their `Bytes` extractor enforces.
const BODY_LIMIT: u64 = 2 * 1024 * 1024;
/// A body over the limit is read and thrown away before the 413 (piece by piece, never kept) if
/// its `Content-Length` is at most this; a bigger one is answered without reading it.
const OVERSIZE_DRAIN_LIMIT: u64 = 16 * 1024 * 1024;
/// WebSocket close code for a stream whose token was rotated or whose API was switched off.
const CLOSE_REVOKED: u16 = 1008;

/// What a token may do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    /// `GET` endpoints and the event stream only.
    Read,
    /// Everything, tasks and emergency controls included.
    Trade,
}

/// One line of the API Activity Log.
#[derive(Debug, Clone, Serialize)]
pub struct Activity {
    pub t_ms: u64,
    pub method: String,
    pub path: String,
    pub source: Option<String>,
    pub scope: Option<Scope>,
    pub status: u16,
    /// why it was refused (`code: message`), for anything but a success
    pub reason: Option<String>,
}

/// Why a response was refused, carried to the activity log.
#[derive(Clone)]
struct Reason(String);
/// The `source` a handler learned from the request body.
#[derive(Clone)]
struct SourceTag(String);
/// The token a request was let in with: a stream checks it again for as long as it lives.
#[derive(Clone)]
struct Presented(String);

/// A token bucket: `rate` requests a second, up to `burst` at once.
pub(crate) struct Bucket {
    tokens: f64,
    rate: f64,
    burst: f64,
    last: Instant,
}

impl Bucket {
    pub(crate) fn new((rate, burst): (f64, f64)) -> Self {
        Bucket {
            tokens: burst,
            rate,
            burst,
            last: Instant::now(),
        }
    }

    /// Takes one request, or says how long until the next one is allowed (ms).
    pub(crate) fn take(&mut self, now: Instant) -> Result<(), u64> {
        let elapsed = now.saturating_duration_since(self.last).as_secs_f64();
        self.last = now;
        self.tokens = (self.tokens + elapsed * self.rate).min(self.burst);
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            Ok(())
        } else {
            Err((((1.0 - self.tokens) / self.rate) * 1000.0).ceil() as u64)
        }
    }
}

/// The idempotency book of `/signals`.
#[derive(Default)]
struct SignalBook {
    entries: HashMap<String, SignalEntry>,
    /// arrival order, for expiry and the size bound
    order: VecDeque<(u64, String)>,
}

struct SignalEntry {
    fingerprint: u64,
    at_ms: u64,
    /// `None` while the first request is still being executed
    answer: Option<Value>,
}

enum Begin {
    /// never seen (or forgotten): execute it
    Fresh,
    /// executed already: here is the answer it got
    Replay { answer: Value, first_ms: u64 },
    /// the first request with this id is still running
    InFlight,
    /// the id was used for a different signal
    Conflict,
}

impl SignalBook {
    fn prune(&mut self, now: u64) {
        while let Some((at, id)) = self.order.front().cloned() {
            let expired = now.saturating_sub(at) > SIGNAL_TTL_MS;
            if !expired && self.order.len() <= SIGNAL_MAX {
                break;
            }
            self.order.pop_front();
            if self.entries.get(&id).is_some_and(|e| e.at_ms == at) {
                self.entries.remove(&id);
            }
        }
    }

    fn begin(&mut self, id: &str, fingerprint: u64, now: u64) -> Begin {
        self.prune(now);
        match self.entries.get(id) {
            Some(entry) if entry.fingerprint != fingerprint => Begin::Conflict,
            Some(SignalEntry {
                answer: Some(answer),
                at_ms,
                ..
            }) => Begin::Replay {
                answer: answer.clone(),
                first_ms: *at_ms,
            },
            Some(_) => Begin::InFlight,
            None => {
                self.entries.insert(
                    id.to_string(),
                    SignalEntry {
                        fingerprint,
                        at_ms: now,
                        answer: None,
                    },
                );
                self.order.push_back((now, id.to_string()));
                Begin::Fresh
            }
        }
    }

    /// Remembers what a fresh signal did; a refused one is forgotten so it can be sent again.
    fn finish(&mut self, id: &str, answer: Option<Value>) {
        match answer {
            Some(answer) => {
                if let Some(entry) = self.entries.get_mut(id) {
                    entry.answer = Some(answer);
                }
            }
            None => {
                self.entries.remove(id);
                // its place too: refused signals would push executed ones out before their time
                self.order.retain(|(_, known)| known != id);
            }
        }
    }

    fn len(&self) -> usize {
        self.entries.len()
    }
}

/// The extension layer's runtime state (part of the app state).
pub struct ExtRuntime {
    /// the Trade token (full access)
    pub token: RwLock<Option<String>>,
    /// the Read-Only token
    pub read_token: RwLock<Option<String>>,
    pub set: RwLock<Arc<ExtensionSet>>,
    /// open stream connections
    pub clients: AtomicUsize,
    /// authenticated requests this session
    pub requests: AtomicU64,
    /// refused requests this session (any reason)
    pub refused: AtomicU64,
    pub tx: ExtTx,
    /// Bumped when a token is rotated or the API is switched off: open streams check their token.
    pub revoked: tokio::sync::watch::Sender<u64>,
    activity: Mutex<VecDeque<Activity>>,
    signals: Mutex<SignalBook>,
    /// request buckets: [read, trade]
    buckets: Mutex<[Bucket; 2]>,
    /// the signed webhook (`ext_hook`)
    pub hook: HookRuntime,
    /// what the core shares with this layer: PAUSE BOTS, the API being on, intent numbers
    pub flags: Arc<ExtFlags>,
    /// the desk was started with `--api`: the API is on for this run whatever kerf.toml says,
    /// and the page cannot switch it off
    run_api: std::sync::atomic::AtomicBool,
}

impl ExtRuntime {
    pub fn new(cfg: &Config) -> Self {
        let set = ExtensionSet::load(&default_dirs(&cfg.path), &cfg.extensions.disabled);
        // The API may be switched on while one token is missing (older installs have only the
        // Trade token): create what is missing, so both scopes work.
        let mut trade = cfg.load_ext_token();
        let mut read = cfg.load_ext_read_token();
        if cfg.extensions.enabled
            && cfg
                .path
                .parent()
                .is_some_and(|dir| dir.as_os_str().is_empty() || dir.exists())
        {
            if trade.is_none() {
                trade = cfg
                    .rotate_ext_token()
                    .map_err(|e| {
                        tracing::warn!("could not create the extension Trade token: {e:#}")
                    })
                    .ok();
            }
            if read.is_none() {
                read = cfg
                    .rotate_ext_read_token()
                    .map_err(|e| {
                        tracing::warn!("could not create the extension Read-Only token: {e:#}")
                    })
                    .ok();
            }
        }
        let mut hook_secret = cfg.load_hook_secret();
        if cfg.extensions.enabled && cfg.extensions.webhook && hook_secret.is_none() {
            hook_secret = cfg
                .rotate_hook_secret()
                .map_err(|e| tracing::warn!("could not create the webhook secret: {e:#}"))
                .ok();
        }
        let flags = Arc::new(ExtFlags::default());
        flags.api_on.store(cfg.extensions.enabled, Ordering::SeqCst);
        ExtRuntime {
            flags,
            run_api: std::sync::atomic::AtomicBool::new(false),
            hook: HookRuntime::new(hook_secret, now_ms()),
            token: RwLock::new(trade),
            read_token: RwLock::new(read),
            set: RwLock::new(Arc::new(set)),
            clients: AtomicUsize::new(0),
            requests: AtomicU64::new(0),
            refused: AtomicU64::new(0),
            tx: tokio::sync::broadcast::channel(1_024).0,
            revoked: tokio::sync::watch::channel(0).0,
            activity: Mutex::new(VecDeque::with_capacity(ACTIVITY_KEEP)),
            signals: Mutex::new(SignalBook::default()),
            buckets: Mutex::new([Bucket::new(READ_BUCKET), Bucket::new(TRADE_BUCKET)]),
        }
    }

    /// What a (new) core needs from the extension layer.
    pub fn link(&self) -> ExtLink {
        let set = self.set.read().map(|s| s.clone()).unwrap_or_default();
        ExtLink {
            tx: self.tx.clone(),
            set,
            flags: self.flags.clone(),
        }
    }

    /// Whether the API answers: switched on in kerf.toml (Setup), or by `--api` for this run.
    pub fn enabled(&self, cfg: &Config) -> bool {
        cfg.extensions.enabled || self.run_api.load(Ordering::SeqCst)
    }

    /// `kerf run --api`: the API is on for this run, kerf.toml untouched. The tokens are made
    /// next to the config if they are not there yet (both scopes), as when Setup switches it on.
    pub fn force_on(&self, cfg: &Config) -> Result<(), String> {
        for (slot, make) in [
            (
                &self.token,
                Config::rotate_ext_token as fn(&Config) -> anyhow::Result<String>,
            ),
            (&self.read_token, Config::rotate_ext_read_token),
        ] {
            let missing = slot.read().map(|t| t.is_none()).unwrap_or(true);
            if missing {
                let token = make(cfg).map_err(|e| format!("could not create a token: {e:#}"))?;
                if let Ok(mut slot) = slot.write() {
                    *slot = Some(token);
                }
            }
        }
        self.run_api.store(true, Ordering::SeqCst);
        self.flags.api_on.store(true, Ordering::SeqCst);
        Ok(())
    }

    /// The API was on for this run by the start option.
    pub fn forced(&self) -> bool {
        self.run_api.load(Ordering::SeqCst)
    }

    fn record(&self, entry: Activity) {
        if let Ok(mut log) = self.activity.lock() {
            if log.len() >= ACTIVITY_KEEP {
                log.pop_front();
            }
            log.push_back(entry);
        }
    }

    /// The API Activity Log, newest first.
    pub fn activity(&self) -> Vec<Activity> {
        self.activity
            .lock()
            .map(|log| log.iter().rev().cloned().collect())
            .unwrap_or_default()
    }

    /// Tells the open streams to check their token again (rotation, API switched off).
    fn revoke_streams(&self) {
        self.revoked
            .send_modify(|generation| *generation = generation.wrapping_add(1));
    }

    /// Which scope a presented token has (both compared in constant time).
    fn scope_of(&self, presented: &str) -> Option<Scope> {
        let matches = |slot: &RwLock<Option<String>>| {
            slot.read()
                .ok()
                .and_then(|t| t.clone())
                .is_some_and(|t| constant_time_eq(t.as_bytes(), presented.as_bytes()))
        };
        let trade = matches(&self.token);
        let read = matches(&self.read_token);
        if trade {
            Some(Scope::Trade)
        } else if read {
            Some(Scope::Read)
        } else {
            None
        }
    }
}

/// Byte-by-byte comparison whose time does not depend on where the first difference is.
pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// A refused request never reaches its handler, so nothing reads its body. Read (and drop) a
/// small one first: up to 64 KiB, `Content-Length` or chunked, if it arrives within 5 s. Closing a
/// socket with unread bytes makes the OS send a reset that can destroy the answer, and the script
/// would see "connection reset" instead of its 401, 403 or 429.
pub(crate) async fn drain_small_body(request: Request) -> Request {
    let headers = request.headers();
    let length = content_length(&request);
    let chunked = headers
        .get(axum::http::header::TRANSFER_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));
    let drain = match length {
        Some(length) => length > 0 && length <= DRAIN_LIMIT as u64,
        None => chunked,
    };
    if !drain {
        return request;
    }
    let (parts, body) = request.into_parts();
    let _ = tokio::time::timeout(DRAIN_TIMEOUT, axum::body::to_bytes(body, DRAIN_LIMIT)).await;
    Request::from_parts(parts, Body::empty())
}

/// Reads a body over the limit and throws it away (up to 16 MiB, within 5 s) before the 413, for
/// the same reason as above: with those bytes unread the close turns into a reset, and the script
/// sees "connection reset" instead of its 413.
async fn discard_oversized(request: Request) {
    if content_length(&request).is_none_or(|length| length > OVERSIZE_DRAIN_LIMIT) {
        return;
    }
    use futures_util::StreamExt as _;
    let mut chunks = request.into_body().into_data_stream();
    let _ = tokio::time::timeout(DRAIN_TIMEOUT, async {
        while let Some(Ok(_)) = chunks.next().await {}
    })
    .await;
}

fn content_length(request: &Request) -> Option<u64> {
    request
        .headers()
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok())
}

/// A `source` tag as shown in the execution log: letters, digits and `._:-`, at most 32.
fn clean_source(text: &str) -> Option<String> {
    let text = text.trim();
    let ok = !text.is_empty()
        && text.len() <= 32
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._:-".contains(c));
    ok.then(|| text.to_string())
}

/// `{"ok": false, "error": {"code", "message", "hint"}}` with an exact status code.
fn error(status: StatusCode, code: &str, message: impl Into<String>, hint: &str) -> Response {
    error_with(status, code, message, hint, None)
}

/// [`error`] with what was done all the same (`data`): a refusal that is not "nothing happened".
fn error_with(
    status: StatusCode,
    code: &str,
    message: impl Into<String>,
    hint: &str,
    data: Option<Value>,
) -> Response {
    let message = message.into();
    let reason = format!("{code}: {message}");
    let mut body =
        json!({ "ok": false, "error": { "code": code, "message": message, "hint": hint } });
    if let Some(data) = data {
        body["data"] = data;
    }
    let mut response = (status, Json(body)).into_response();
    response.extensions_mut().insert(Reason(reason));
    response
}

fn ok(data: Value) -> Response {
    Json(json!({ "ok": true, "data": data })).into_response()
}

fn bad_request(message: impl Into<String>, hint: &str) -> Response {
    error(StatusCode::BAD_REQUEST, "bad_request", message, hint)
}

const DOCS_HINT: &str = "docs/extensions.md and docs/openapi.yaml describe every endpoint";

/// What the desk answered: the data, or its refusal with the right status.
fn answer(result: Result<Value, String>) -> Response {
    match result {
        Ok(data) => ok(data),
        Err(message) => refused(message),
    }
}

/// The same for a request that went through [`ext`], whose refusal is an answer already.
fn ran(result: Result<Value, Response>) -> Response {
    result.map(ok).unwrap_or_else(|refusal| refusal)
}

fn refused(message: String) -> Response {
    if message.starts_with(EXT_CAP) {
        error(
            StatusCode::FORBIDDEN,
            "extension_cap",
            message,
            "send a smaller task, or raise Max Order USD in Setup -> Extensions & API",
        )
    } else if message.starts_with(crate::core::BOTS_PAUSED) {
        error(
            StatusCode::CONFLICT,
            "bots_paused",
            message.trim_start_matches("bots_paused: "),
            "POST /api/ext/v1/resume (or RESUME BOTS on the desk's page) lets new intents in again, after CANCEL ALL or FLATTEN ALL only RESUME BOTS on the page does; cancels, closes and FLATTEN ALL are never held",
        )
    } else if message.starts_with(crate::core::PERSON_ONLY) {
        error(
            StatusCode::FORBIDDEN,
            "person_only",
            message.trim_start_matches("person_only: "),
            "press RESUME BOTS on the desk's page: what CANCEL ALL or FLATTEN ALL holds is let go by a person, not with a token; cancels, closes and FLATTEN ALL are never held",
        )
    } else if message.starts_with(crate::core::STARTING_UP) {
        error(
            StatusCode::SERVICE_UNAVAILABLE,
            "starting_up",
            message.trim_start_matches("starting_up: "),
            "send it again in a second: GET /api/ext/v1/intents carries `startup` - `pending` with what it waits for, then what the check found; cancels, closes and FLATTEN ALL are never held",
        )
    } else if message.starts_with(crate::core::PANIC_BARRIER) {
        error(
            StatusCode::CONFLICT,
            "panic_barrier",
            message.trim_start_matches("panic_barrier: "),
            "the kill switch was pressed while this request was on its way: nothing was sent; send it again if it is still wanted (after RESUME BOTS when the API is paused)",
        )
    } else if message.starts_with(DESK_CHANGED) {
        error(
            StatusCode::CONFLICT,
            DESK_CHANGED,
            message.trim_start_matches("desk_changed: "),
            DESK_CHANGED_HINT,
        )
    } else if message.starts_with(crate::core::CLIENT_ID_CONFLICT) {
        error(
            StatusCode::CONFLICT,
            "client_id_conflict",
            message.trim_start_matches("client_id_conflict: "),
            "a new intent needs a new client_id; a retry must repeat the same body",
        )
    } else if message == crate::core::NO_SUCH_INTENT {
        error(
            StatusCode::NOT_FOUND,
            "intent_not_found",
            "no intent with that id or client_id (finished ones are kept for ten minutes)",
            "GET /api/ext/v1/intents lists the intents of this session",
        )
    } else if message.starts_with("unknown market") {
        error(
            StatusCode::NOT_FOUND,
            "unknown_market",
            message,
            "GET /api/ext/v1/markets lists every market by its exact name (HIP-3: dex:SYMBOL)",
        )
    } else if message.contains("rate guard") {
        let retry = retry_seconds(&message);
        let mut response = error(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            message,
            "the desk's rate guard holds new entries back for a moment; retry later",
        );
        if let Some(value) = retry.and_then(|s| HeaderValue::from_str(&s.to_string()).ok()) {
            response.headers_mut().insert(RETRY_AFTER, value);
        }
        response
    } else {
        error(
            StatusCode::CONFLICT,
            "refused",
            message,
            "the desk refused this exactly as it would refuse the same click in the UI (stale data, HIP-3 Guard, no position, $10 minimum)",
        )
    }
}

/// Whole seconds for Retry-After from "... retry in 4 s" or "... retry in 996 ms".
fn retry_seconds(message: &str) -> Option<u64> {
    let rest = &message[message.find("retry in ")? + "retry in ".len()..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    let n: u64 = digits.parse().ok()?;
    let unit = rest[digits.len()..].trim_start();
    Some(if unit.starts_with("ms") {
        n.div_ceil(1000).max(1)
    } else {
        n.max(1)
    })
}

/// The raw body, or the envelope for a body that could not be read (413 above the 2 MiB limit).
fn read_body(
    body: Result<Bytes, axum::extract::rejection::BytesRejection>,
) -> Result<Bytes, Response> {
    body.map_err(|rejection| {
        if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE {
            too_large()
        } else {
            error(
                StatusCode::BAD_REQUEST,
                "bad_request",
                format!("the body could not be read: {}", rejection.body_text()),
                DOCS_HINT,
            )
        }
    })
}

fn too_large() -> Response {
    error(
        StatusCode::PAYLOAD_TOO_LARGE,
        "payload_too_large",
        "the body is larger than 2 MiB",
        "a signal or a task is a few hundred bytes of JSON",
    )
}

/// Parses a JSON body (any content type; an empty body is `{}`), with a structured `400`.
fn parse_json(body: &Bytes) -> Result<Value, Response> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return Ok(json!({}));
    }
    serde_json::from_slice::<Value>(body).map_err(|e| {
        bad_request(
            format!("the body is not valid JSON: {e}"),
            "send a JSON object, e.g. {\"coin\": \"BTC\", ...}",
        )
    })
}

fn parse_body<T: DeserializeOwned>(body: &Bytes, hint: &str) -> Result<T, Response> {
    let value = parse_json(body)?;
    serde_json::from_value(value).map_err(|e| bad_request(format!("invalid request: {e}"), hint))
}

fn with_source(mut response: Response, source: Option<&str>) -> Response {
    if let Some(source) = source {
        response
            .extensions_mut()
            .insert(SourceTag(source.to_string()));
    }
    response
}

/// `/api/ext/v1/*`, behind the gate (merged into the desk's router).
pub fn router(state: Shared) -> Router<Shared> {
    // Every request, a wrong method included, passes the gate first (token check, activity log)
    // and every error is the same JSON envelope.
    Router::new()
        .route(
            "/api/ext/v1/capabilities",
            get(capabilities).fallback(method_not_allowed),
        )
        .route("/api/ext/v1/radar", get(radar).fallback(method_not_allowed))
        .route(
            "/api/ext/v1/state",
            get(desk_state).fallback(method_not_allowed),
        )
        .route(
            "/api/ext/v1/markets",
            get(markets).fallback(method_not_allowed),
        )
        .route(
            "/api/ext/v1/scorecard",
            get(scorecard).fallback(method_not_allowed),
        )
        .route(
            "/api/ext/v1/candles",
            get(candles).fallback(method_not_allowed),
        )
        .route(
            "/api/ext/v1/signals",
            post(signals).fallback(method_not_allowed),
        )
        .route(
            "/api/ext/v1/tasks/maker",
            post(task_maker).fallback(method_not_allowed),
        )
        .route(
            "/api/ext/v1/tasks/twap",
            post(task_twap).fallback(method_not_allowed),
        )
        .route(
            "/api/ext/v1/tasks/ladder",
            post(task_ladder).fallback(method_not_allowed),
        )
        .route(
            "/api/ext/v1/tasks/pair",
            post(task_pair).fallback(method_not_allowed),
        )
        .route(
            "/api/ext/v1/tasks/guard",
            post(task_guard).fallback(method_not_allowed),
        )
        .route(
            "/api/ext/v1/intents",
            get(intents::list)
                .post(intents::create)
                .fallback(method_not_allowed),
        )
        .route(
            "/api/ext/v1/intents/:id",
            get(intents::one)
                .delete(intents::cancel)
                .fallback(method_not_allowed),
        )
        .route(
            "/api/ext/v1/pause",
            post(intents::pause).fallback(method_not_allowed),
        )
        .route(
            "/api/ext/v1/resume",
            post(intents::resume).fallback(method_not_allowed),
        )
        .route(
            "/api/ext/v1/emergency/cancel-all",
            post(cancel_all).fallback(method_not_allowed),
        )
        .route(
            "/api/ext/v1/emergency/flatten-all",
            post(flatten_all).fallback(method_not_allowed),
        )
        .route(
            "/api/ext/v1/stream",
            get(stream).fallback(method_not_allowed),
        )
        .route("/api/ext/v1/*rest", axum::routing::any(not_found))
        .layer(middleware::from_fn_with_state(state, gate))
}

async fn method_not_allowed(method: Method) -> Response {
    error(
        StatusCode::METHOD_NOT_ALLOWED,
        "method_not_allowed",
        format!("{method} is not allowed here"),
        "reads are GET, trading commands are POST - see docs/openapi.yaml",
    )
}

/// A query string that does not parse: the same envelope as every other error.
fn bad_query(rejection: axum::extract::rejection::QueryRejection) -> Response {
    bad_request(
        format!("invalid query string: {}", rejection.body_text()),
        DOCS_HINT,
    )
}

enum Verdict {
    Browser,
    Disabled,
    Unauthorized,
    ReadOnly,
    Limited(u64),
    Pass(Scope),
}

/// The key a request of a program came with.
#[derive(Clone)]
enum Key {
    Token(String),
    /// the secret that the webhook's signature was made with
    Webhook(String),
}

/// The lock of the desk (`AppState::core`), a [`tokio::sync::RwLock`] that also says which desk is open: a request that
/// finds the desk locked learns from it whether another desk was opened under the lock ([`admit`]).
pub struct DeskLock {
    lock: tokio::sync::RwLock<CoreHandle>,
    /// The panic epoch of the open desk, its identity. Written down by whoever gets the lock, a switch before it puts
    /// another desk in place, so while the desk is locked this is the one that was open. It keeps no closed desk alive.
    open: Mutex<Weak<AtomicU64>>,
}

impl DeskLock {
    pub fn new(core: CoreHandle) -> Self {
        DeskLock {
            open: Mutex::new(Arc::downgrade(&core.epoch)),
            lock: tokio::sync::RwLock::new(core),
        }
    }

    pub async fn read(&self) -> tokio::sync::RwLockReadGuard<'_, CoreHandle> {
        let core = self.lock.read().await;
        self.note(&core);
        core
    }

    pub async fn write(&self) -> tokio::sync::RwLockWriteGuard<'_, CoreHandle> {
        let core = self.lock.write().await;
        self.note(&core);
        core
    }

    pub fn try_read(
        &self,
    ) -> Result<tokio::sync::RwLockReadGuard<'_, CoreHandle>, tokio::sync::TryLockError> {
        let core = self.lock.try_read()?;
        self.note(&core);
        Ok(core)
    }

    #[cfg(test)]
    pub fn try_write(
        &self,
    ) -> Result<tokio::sync::RwLockWriteGuard<'_, CoreHandle>, tokio::sync::TryLockError> {
        self.lock.try_write()
    }

    fn note(&self, core: &CoreHandle) {
        let mut open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        if open.as_ptr() != Arc::as_ptr(&core.epoch) {
            *open = Arc::downgrade(&core.epoch);
        }
    }

    /// The desk that is open, or was when the lock was taken.
    fn open(&self) -> Weak<AtomicU64> {
        self.open.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

/// What let a request in: the desk of that moment, its panic epoch and the key. The request may then wait, for the rest
/// of its body or up to 5 s for a price, and a person may do anything meanwhile: [`ext`] looks at all of it again.
#[derive(Clone)]
struct Admitted {
    /// the desk itself: no two cores share their panic epoch, so a switch of the mode, the network or the account is seen
    desk: Arc<AtomicU64>,
    epoch: u64,
    exec_mode: ExecMode,
    network: Network,
    /// it came while the desk was being switched: which desk it was meant for is not known
    in_switch: bool,
    key: Key,
}

tokio::task_local! {
    /// Set at the two doors (the gate of the tokens, the webhook) for all that a request does.
    static ADMITTED: Admitted;
}

/// Lets a request in at the desk that is open now.
async fn admit(state: &Shared, key: Key) -> Admitted {
    // The desk is locked while it is switched, and for a moment when an account is saved. After the first there is
    // another desk than the one this request was sent to.
    let was = state.core.open();
    let (core, in_switch) = match state.core.try_read() {
        Ok(core) => (core, false),
        Err(_) => {
            let core = state.core.read().await;
            let same = was.as_ptr() == Arc::as_ptr(&core.epoch);
            (core, !same)
        }
    };
    Admitted {
        desk: core.epoch.clone(),
        epoch: core.epoch(),
        exec_mode: core.exec_mode,
        network: core.network,
        in_switch,
        key,
    }
}

impl Key {
    /// Whether the person still lets this key trade.
    fn still_trades(&self, state: &Shared) -> Result<(), Response> {
        let on = |webhook: bool| {
            state
                .cfg
                .read()
                .is_ok_and(|c| state.ext.enabled(&c) && (!webhook || c.extensions.webhook))
        };
        match self {
            Key::Token(_) if !on(false) => Err(api_off()),
            Key::Token(token) if state.ext.scope_of(token) != Some(Scope::Trade) => {
                Err(token_unknown(
                    "the token was changed while this request was on its way: nothing was sent",
                ))
            }
            Key::Webhook(_) if !on(true) => Err(hook::off()),
            Key::Webhook(secret) if !state.ext.hook.is_secret(secret) => {
                Err(hook::secret_changed())
            }
            _ => Ok(()),
        }
    }
}

impl Admitted {
    /// The door this request came in by.
    fn here() -> Result<Admitted, Response> {
        ADMITTED.try_with(Admitted::clone).map_err(|_| {
            error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "this request was let in by no door: nothing was sent",
                "",
            )
        })
    }

    /// Whether the desk that is open now is the one the request was sent to.
    fn meant(&self, core: &CoreHandle) -> bool {
        Arc::ptr_eq(&core.epoch, &self.desk) && !self.in_switch
    }
}

fn desk_name(mode: ExecMode, network: Network) -> String {
    let mode = if mode == ExecMode::Live {
        "LIVE"
    } else {
        "PAPER"
    };
    format!("{mode} on the {network}")
}

/// Asks the desk this request was sent to, and lets go of it before it answers. A desk opened meanwhile is not asked:
/// "no position" or "no such intent" from it says nothing of the desk before.
async fn ask_admitted(state: &Shared, request: ApiRequest) -> Result<Value, Response> {
    let admitted = Admitted::here()?;
    let answer = {
        let core = state.core.read().await;
        if !admitted.meant(&core) {
            return Err(desk_changed(&admitted, &core, &request));
        }
        core.send(request).map_err(refused)?
    };
    answer.await.map_err(refused)
}

/// Why a request that was let in at one desk is not carried out at the one that is open now.
fn desk_changed(admitted: &Admitted, now: &CoreHandle, request: &ApiRequest) -> Response {
    let was = desk_name(admitted.exec_mode, admitted.network);
    let is = desk_name(now.exec_mode, now.network);
    let what = if admitted.in_switch {
        format!("the desk was being switched when this request came (it is {is} now)")
    } else if was == is {
        format!("the desk was switched to another account while this request was on its way ({is})")
    } else {
        format!("the desk was switched while this request was on its way: it came to {was}, the desk is {is} now")
    };
    // a person or a bot that wanted out must not take the refusal for done
    let (nothing, hint) = match request {
        ApiRequest::FlattenAll { .. } => (
            "nothing was cancelled or closed, what was open is still open",
            DESK_CHANGED_CLOSE_HINT,
        ),
        // the position is asked for by an exit only
        ApiRequest::ClosePosition { .. }
        | ApiRequest::ChaseExit(_)
        | ApiRequest::ExtPosition { .. } => (
            "nothing was closed, the position stays as it is",
            DESK_CHANGED_CLOSE_HINT,
        ),
        ApiRequest::ExtCancel { .. } => ("nothing was cancelled", DESK_CHANGED_HINT),
        ApiRequest::ExtTask { .. } | ApiRequest::ExtTasks { .. } => (
            "the intents of the desk before were not read",
            DESK_CHANGED_HINT,
        ),
        _ => ("nothing was sent", DESK_CHANGED_HINT),
    };
    error(
        StatusCode::CONFLICT,
        DESK_CHANGED,
        format!("{what}: {nothing}"),
        hint,
    )
}

pub(crate) const DESK_CHANGED: &str = "desk_changed";
const DESK_CHANGED_HINT: &str = "GET /api/ext/v1/capabilities names the mode and the network of the desk now; send the request again only if it is meant for this desk";
const DESK_CHANGED_CLOSE_HINT: &str = "look at the positions of the desk that is open now (GET /api/ext/v1/state) and send this again if they are the ones to close, or press FLATTEN ALL in KERF; to close what the desk before holds, switch back to it";

fn api_off() -> Response {
    error(
        StatusCode::NOT_FOUND,
        "disabled",
        "the local automation API is off",
        "switch it on in Setup -> Extensions & API",
    )
}

fn token_unknown(message: &str) -> Response {
    let mut response = error(
        StatusCode::UNAUTHORIZED,
        "unauthorized",
        message,
        "send Authorization: Bearer <token> - copy the Read-Only or the Trade token in Setup -> Extensions & API",
    );
    response
        .headers_mut()
        .insert(WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    response
}

async fn gate(State(state): State<Shared>, request: Request, next: Next) -> Response {
    let method = request.method().clone();
    let path = request.uri().path().to_string();
    let header_source = request
        .headers()
        .get(SOURCE_HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(clean_source);
    let (verdict, scope, presented) = {
        let headers = request.headers();
        // CORS deny-all: browsers always send Origin and/or Sec-Fetch-*, so no web page gets in
        if headers.contains_key(ORIGIN)
            || headers.keys().any(|k| k.as_str().starts_with("sec-fetch-"))
        {
            (Verdict::Browser, None, None)
        } else if !state
            .cfg
            .read()
            .map(|c| state.ext.enabled(&c))
            .unwrap_or(false)
        {
            (Verdict::Disabled, None, None)
        } else {
            // `Bearer <token>`; the scheme is case-insensitive (RFC 7235), the token is not.
            let presented = headers
                .get(AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.trim().split_once(' '))
                .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
                .map(|(_, token)| token.trim().to_string());
            match presented
                .as_deref()
                .and_then(|token| state.ext.scope_of(token))
            {
                None => (Verdict::Unauthorized, None, None),
                // Read-Only means reads only (GET, HEAD): every POST is a trading or emergency command.
                Some(Scope::Read) if method != Method::GET && method != Method::HEAD => {
                    (Verdict::ReadOnly, Some(Scope::Read), None)
                }
                Some(scope) => {
                    let slot =
                        if scope == Scope::Trade && method != Method::GET && method != Method::HEAD
                        {
                            1
                        } else {
                            0
                        };
                    let taken = state
                        .ext
                        .buckets
                        .lock()
                        .map(|mut b| b[slot].take(Instant::now()))
                        .unwrap_or(Ok(()));
                    match taken {
                        Ok(()) => (Verdict::Pass(scope), Some(scope), presented),
                        Err(retry_ms) => (Verdict::Limited(retry_ms), Some(scope), None),
                    }
                }
            }
        }
    };
    let mut request = if matches!(verdict, Verdict::Pass(_)) {
        request
    } else {
        drain_small_body(request).await
    };
    let response = match verdict {
        Verdict::Browser => error(
            StatusCode::FORBIDDEN,
            "browser_refused",
            "requests from web pages are refused: the automation API is for local programs only (CORS deny-all)",
            "call it from a script or a local program, never from a browser page",
        ),
        Verdict::Disabled => api_off(),
        Verdict::Unauthorized => token_unknown("missing or unknown token"),
        Verdict::ReadOnly => error(
            StatusCode::FORBIDDEN,
            "insufficient_scope",
            "this token is read-only: it can read and stream, never trade",
            "use the Trade token (Setup -> Extensions & API) for signals, tasks and emergency commands",
        ),
        Verdict::Limited(retry_ms) => {
            let mut response = error(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
                format!("too many requests: retry in {retry_ms} ms"),
                "read endpoints allow 20 requests a second (bursts of 40), trading ones 5 (bursts of 10); use the stream instead of polling",
            );
            let seconds = retry_ms.div_ceil(1000).max(1);
            if let Ok(value) = HeaderValue::from_str(&seconds.to_string()) {
                response.headers_mut().insert(RETRY_AFTER, value);
            }
            response
        }
        Verdict::Pass(scope) => {
            state.ext.requests.fetch_add(1, Ordering::Relaxed);
            if content_length(&request).is_some_and(|length| length > BODY_LIMIT) {
                // Refused here, before a handler buffers 2 MiB of it.
                discard_oversized(request).await;
                too_large()
            } else {
                request.extensions_mut().insert(scope);
                let token = presented.unwrap_or_default();
                request.extensions_mut().insert(Presented(token.clone()));
                let admitted = admit(&state, Key::Token(token)).await;
                ADMITTED.scope(admitted, next.run(request)).await
            }
        }
    };
    let status = response.status().as_u16();
    if status >= 400 {
        state.ext.refused.fetch_add(1, Ordering::Relaxed);
    }
    let source = response
        .extensions()
        .get::<SourceTag>()
        .map(|s| s.0.clone())
        .or(header_source);
    let reason = response.extensions().get::<Reason>().map(|r| r.0.clone());
    state.ext.record(Activity {
        t_ms: now_ms(),
        method: method.to_string(),
        path,
        source,
        scope,
        status,
        reason,
    });
    response
}

async fn not_found() -> Response {
    error(
        StatusCode::NOT_FOUND,
        "not_found",
        "no such endpoint in kerf.ext.v1",
        DOCS_HINT,
    )
}

/// A script cannot "select" a market first, as the desk does. Subscribe the markets' books and
/// wait (up to 5 s) for fresh data, so the stale-data guard judges live data. The task is still
/// refused if the data does not come. Once the desk is another one there is nothing to wait for.
async fn warm(state: &Shared, coins: Vec<String>) {
    let desk = ADMITTED.try_with(|admitted| admitted.desk.clone()).ok();
    for _ in 0..25 {
        let answer = {
            let core = state.core.read().await;
            if !desk.as_ref().is_some_and(|d| Arc::ptr_eq(d, &core.epoch)) {
                return;
            }
            core.send(ApiRequest::Warm {
                coins: coins.clone(),
            })
        };
        let Ok(answer) = answer else { return };
        match answer.await {
            Ok(value) if value["fresh"].as_bool() == Some(false) => {
                tokio::time::sleep(Duration::from_millis(200)).await
            }
            _ => return,
        }
    }
}

/// The extension cap in force. One that is not an amount of dollars (kerf.toml is checked when it
/// loads; this is the second line) refuses every sized task: the cap fails closed.
pub(crate) fn ext_cap(state: &Shared) -> f64 {
    let cap = state
        .cfg
        .read()
        .map(|c| c.extensions.max_order_usd)
        .unwrap_or(0.0);
    // "none" is held as infinity: no task is above it
    if !cap.is_nan() && cap >= 0.0 {
        cap
    } else {
        0.0
    }
}

/// Runs a request on the core as an extension request (cap first, then the desk's own path).
async fn ext(
    state: &Shared,
    label: String,
    inner: ApiRequest,
    source: Option<String>,
) -> Result<Value, Response> {
    send_admitted(state, label, inner, source, None).await
}

/// The markets a request trades and whether it may split over other deployers: what Allowed Markets is asked about.
fn trades(request: &ApiRequest) -> (Vec<&str>, bool) {
    match request {
        ApiRequest::ChaseStart(p) => (vec![&p.coin], p.split),
        ApiRequest::TwapStart(p) => (vec![&p.coin], p.split),
        ApiRequest::LadderStart(p) => (vec![&p.coin], false),
        ApiRequest::PairStart(p) => (vec![&p.leg_a, &p.leg_b], false),
        ApiRequest::ChaseExit(p) => (vec![&p.coin], false),
        ApiRequest::ClosePosition { coin, .. } => (vec![coin], false),
        _ => (Vec::new(), false),
    }
}

/// The one way from a door to the core. All that was checked when the request was let in is checked here again, at the
/// moment it goes: the desk, the key, the markets, the limit. What a panic, PAUSE BOTS or the engine's own rules say
/// the core sees for itself, by the epoch the request carries and in the order things reach it.
async fn send_admitted(
    state: &Shared,
    label: String,
    inner: ApiRequest,
    source: Option<String>,
    tag: Option<IntentTag>,
) -> Result<Value, Response> {
    let admitted = Admitted::here()?;
    let (answer, elsewhere) = {
        let core = state.core.read().await;
        let closes = crate::api::reduces_risk(&inner);
        // Same rule as the desk's `ask`: during shutdown only cancels and closes go through.
        if state.stopping.load(Ordering::SeqCst) && !closes {
            return Err(refused("KERF is shutting down: nothing new starts".into()));
        }
        // What came during a switch was not sent to the desk that was opened: no order, no close, no FLATTEN ALL. Only
        // CANCEL ALL goes on (it trades nothing), and its answer says which desk it was.
        let strays = admitted.in_switch && matches!(inner, ApiRequest::CancelAll);
        if !admitted.meant(&core) && !strays {
            return Err(desk_changed(&admitted, &core, &inner));
        }
        let elsewhere = strays.then(|| {
            let desk = desk_name(core.exec_mode, core.network);
            (desk, core.send(ApiRequest::DeskSummary))
        });
        admitted.key.still_trades(state)?;
        let (coins, split) = trades(&inner);
        check_coins(state, &coins)?;
        check_split(state, split)?;
        let (cap_usd, inner) = (ext_cap(state), Box::new(inner));
        let request = match tag {
            None => ApiRequest::Ext {
                label,
                cap_usd,
                inner,
                source,
            },
            Some(tag) => ApiRequest::ExtIntent {
                tag,
                label,
                cap_usd,
                inner,
                source,
            },
        };
        let answer = core.send(ApiRequest::Stamped {
            epoch: admitted.epoch,
            inner: Box::new(request),
        });
        (answer.map_err(refused)?, elsewhere)
    };
    // the desk is let go: a switch does not wait for what the exchange answers
    let mut done = answer.await.map_err(refused)?;
    if let Some((mut desk, summary)) = elsewhere {
        if let Ok(summary) = summary {
            if let Some(account) = summary.await.unwrap_or_default()["account"].as_str() {
                desk = format!("{desk}, account {account}");
            }
        }
        done["message"] = json!(format!("the desk was being switched when this request came: cancelled at the desk that is open now ({desk}). The engines and orders of the desk before were not touched; to stop them, switch back to it and cancel there"));
    }
    Ok(done)
}

/// The extension cap, checked before waiting for market data when the size is already known. The
/// desk checks it again on its own path; this only answers sooner.
fn precheck_cap(state: &Shared, notional: Option<f64>) -> Result<(), Response> {
    let cap = ext_cap(state);
    match notional {
        // a sum that is no number of dollars is above every limit, "none" too
        Some(usd) if !usd.is_finite() || usd > cap + 1e-9 => Err(refused(format!(
            "{EXT_CAP}: this task is worth ${usd:.2}, above the ${cap:.2} limit for extensions (Setup -> Extensions & API)"
        ))),
        _ => Ok(()),
    }
}

/// Markets extensions may trade (Setup -> Allowed Markets; empty = all).
fn check_coins(state: &Shared, coins: &[&str]) -> Result<(), Response> {
    let cfg = state.cfg.read().map_err(|_| {
        error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            "config lock poisoned",
            "",
        )
    })?;
    match coins.iter().find(|c| !cfg.extensions.coin_allowed(c)) {
        None => Ok(()),
        Some(coin) => Err(error(
            StatusCode::FORBIDDEN,
            "coin_not_allowed",
            format!("{coin} is not in the markets extensions may trade ({})", cfg.extensions.allowed_coins.join(", ")),
            "add it under Allowed Markets in Setup -> Extensions & API, or leave the list empty to allow every market",
        )),
    }
}

async fn capabilities(
    State(state): State<Shared>,
    scope: Option<axum::Extension<Scope>>,
) -> Response {
    let (network, exec_mode) = {
        let core = state.core.read().await;
        (core.network, core.exec_mode)
    };
    let (max_order_usd, allowed_coins) = state
        .cfg
        .read()
        .map(|c| {
            (
                c.extensions.max_order_usd,
                c.extensions.allowed_coins.clone(),
            )
        })
        .unwrap_or_default();
    let bind = state.addr;
    let modules = state
        .ext
        .set
        .read()
        .map(|s| s.active_ids())
        .unwrap_or_default();
    ok(json!({
        "schema": SCHEMA,
        "version": env!("CARGO_PKG_VERSION"),
        "network": network,
        "exec_mode": exec_mode,
        "scope": scope.map(|s| s.0),
        "modules": modules,
        "events": EVENTS,
        "limits": {
            "max_order_usd": max_order_usd,
            "allowed_coins": allowed_coins,
            "read_per_s": READ_BUCKET.0, "read_burst": READ_BUCKET.1,
            "trade_per_s": TRADE_BUCKET.0, "trade_burst": TRADE_BUCKET.1,
            "max_streams": MAX_STREAMS,
            "signal_ttl_s": SIGNAL_TTL_MS / 1000,
        },
        "heartbeat_ms": HEARTBEAT_MS,
        "base_url": format!("http://{bind}/api/ext/v1"),
        "intents": ["smart_maker", "chase_exit", "scaled_ladder", "twap"],
        "paused": state.ext.flags.is_paused(),
        "endpoints": [
            "GET capabilities", "GET radar", "GET state", "GET markets", "GET scorecard", "GET candles", "WS stream",
            "POST signals", "POST tasks/maker", "POST tasks/twap", "POST tasks/ladder", "POST tasks/pair", "POST tasks/guard",
            "POST intents", "GET intents", "GET intents/{id}", "DELETE intents/{id}", "POST pause", "POST resume",
            "POST emergency/cancel-all", "POST emergency/flatten-all"
        ],
    }))
}

#[derive(Deserialize)]
struct RadarQuery {
    /// all | hip3 | crypto
    #[serde(default)]
    class: Option<RadarClass>,
    #[serde(default)]
    min_volume_usd: Option<f64>,
}

async fn radar(
    State(state): State<Shared>,
    query: Result<Query<RadarQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    let query = match query {
        Ok(Query(query)) => query,
        Err(rejection) => return bad_query(rejection),
    };
    let filter = RadarFilter {
        class: query.class.unwrap_or_default(),
        min_volume_usd: query
            .min_volume_usd
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(0.0),
    };
    answer(
        state
            .core
            .read()
            .await
            .request(ApiRequest::ExtRadar(filter))
            .await,
    )
}

async fn desk_state(State(state): State<Shared>) -> Response {
    answer(state.core.read().await.request(ApiRequest::ExtState).await)
}

#[derive(Deserialize)]
struct MarketsQuery {
    #[serde(default)]
    coin: Option<String>,
    #[serde(default)]
    class: Option<RadarClass>,
    /// `perp` (the default), `spot` or `all`
    #[serde(default, rename = "type")]
    kind: Option<crate::core::MarketsKind>,
}

/// Tick and lot sizes, leverage, growth mode, ISO/ADL, fees. Served from the local cache, so the
/// script makes no Hyperliquid request of its own.
async fn markets(
    State(state): State<Shared>,
    query: Result<Query<MarketsQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    let query = match query {
        Ok(Query(query)) => query,
        Err(rejection) => return bad_query(rejection),
    };
    let coin = query.coin.filter(|c| !c.trim().is_empty());
    let request = ApiRequest::ExtMarkets {
        coin: coin.clone(),
        class: query.class.unwrap_or_default(),
        kind: query.kind.unwrap_or_default(),
    };
    let result = state.core.read().await.request(request).await;
    match (result, coin) {
        (Ok(data), Some(coin)) if data["markets"].as_array().is_some_and(|m| m.is_empty()) => {
            refused(format!("unknown market {coin}"))
        }
        (result, _) => answer(result),
    }
}

async fn scorecard(State(state): State<Shared>) -> Response {
    answer(
        state
            .core
            .read()
            .await
            .request(ApiRequest::ExtScorecard)
            .await,
    )
}

#[derive(Deserialize)]
struct CandlesQuery {
    coin: Option<String>,
    #[serde(default)]
    interval: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

async fn candles(
    State(state): State<Shared>,
    query: Result<Query<CandlesQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    let query = match query {
        Ok(Query(query)) => query,
        Err(rejection) => return bad_query(rejection),
    };
    let Some(coin) = query.coin.filter(|c| !c.trim().is_empty()) else {
        return bad_request(
            "coin is required",
            "e.g. GET /api/ext/v1/candles?coin=BTC&interval=5m&limit=200",
        );
    };
    let text = query.interval.unwrap_or_else(|| "1m".into());
    let Some(interval) = Interval::parse(&text) else {
        return bad_request(
            format!("unknown interval {text}"),
            "interval is one of 1m, 5m, 15m, 30m, 1h, 4h, 1d",
        );
    };
    let limit = query.limit.unwrap_or(200);
    answer(crate::api::candles_of(&state, coin, interval, limit).await)
}

// Signals: one idempotent entry point for external strategies

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum SignalAction {
    MakerBuy,
    MakerSell,
    PassiveTwap,
    Ladder,
    PairOpen,
    ClosePosition,
    CancelAll,
    FlattenAll,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Side {
    Buy,
    Sell,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Direction {
    Long,
    Short,
}

/// `POST /signals`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Signal {
    signal_id: String,
    action: SignalAction,
    #[serde(default)]
    coin: Option<String>,
    #[serde(default)]
    size_usd: Option<f64>,
    #[serde(default)]
    max_risk_usd: Option<f64>,
    /// exchange stop (and, with `max_risk_usd`, the sizing stop), % from the entry
    #[serde(default)]
    sl_pct: Option<f64>,
    #[serde(default)]
    tp_pct: Option<f64>,
    /// maker and passive_twap: a take-profit ladder on the exchange stop, instead of `tp_pct`
    #[serde(default, deserialize_with = "crate::strict::parts")]
    tp_ladder: Option<Vec<hl_engines::tp_ladder::TpRung>>,
    #[serde(default)]
    source: Option<String>,
    /// ladder: buy or sell
    #[serde(default)]
    side: Option<Side>,
    /// pair_open: leg B and the spread direction (long = long A / short B)
    #[serde(default)]
    leg_b: Option<String>,
    #[serde(default)]
    direction: Option<Direction>,
    /// close_position: share of the position (default 1) and how (default: as a maker)
    #[serde(default)]
    fraction: Option<f64>,
    #[serde(default)]
    maker: Option<bool>,
    /// ladder shape (defaults: 6 orders from 10 to 80 bps, flat)
    #[serde(default)]
    orders: Option<u32>,
    #[serde(default)]
    start_bps: Option<f64>,
    #[serde(default)]
    end_bps: Option<f64>,
    #[serde(default)]
    profile: Option<Profile>,
    /// Smart Maker tuning
    #[serde(default)]
    offset_ticks: Option<i32>,
    #[serde(default)]
    slice_usd: Option<f64>,
    #[serde(default)]
    stealth: Option<bool>,
    #[serde(default)]
    shield: Option<bool>,
    /// Strict Zero-Overfill (maker only)
    #[serde(default)]
    zero_overfill: Option<bool>,
    /// Smart Maker: passive (default), normal, urgent or now
    #[serde(default)]
    urgency: Option<hl_engines::urgency::Urgency>,
    /// passive_twap: duration, slicing and guards (see `tasks/twap`)
    #[serde(default)]
    duration_min: Option<f64>,
    #[serde(default)]
    slice_interval_s: Option<f64>,
    #[serde(default)]
    randomize: Option<bool>,
    #[serde(default)]
    price_guard: Option<f64>,
    #[serde(default)]
    mode: Option<SliceMode>,
    #[serde(default)]
    max_spread_bps: Option<f64>,
    #[serde(default)]
    split: Option<bool>,
}

const SIGNAL_HINT: &str = "e.g. {\"signal_id\": \"tv-42\", \"action\": \"maker_buy\", \"coin\": \"BTC\", \"size_usd\": 250, \"sl_pct\": 1.5, \"source\": \"tv-strategy\"}";

fn positive(value: Option<f64>) -> bool {
    value.is_some_and(|v| v.is_finite() && v > 0.0)
}

impl Signal {
    /// Field checks before anything reaches the desk (each a precise `400`).
    fn validate(&self) -> Result<(), Response> {
        let id = &self.signal_id;
        if id.is_empty()
            || id.len() > 128
            || !id
                .chars()
                .all(|c| c.is_ascii_graphic() && c != '"' && c != '\\')
        {
            return Err(bad_request(
                "signal_id must be 1-128 visible ASCII characters",
                "use the alert's own id, e.g. \"tv-BTC-long-2026-11-22T10:00\"",
            ));
        }
        if let Some(source) = &self.source {
            if clean_source(source).is_none() {
                return Err(bad_request(
                    "source must be 1-32 letters, digits or ._:-",
                    "e.g. \"tv-strategy\" - it is shown in the execution log",
                ));
            }
        }
        let needs_coin = !matches!(
            self.action,
            SignalAction::CancelAll | SignalAction::FlattenAll
        );
        if needs_coin && self.coin.as_deref().is_none_or(|c| c.trim().is_empty()) {
            return Err(bad_request(
                format!("{:?} needs a coin", self.action).to_lowercase(),
                SIGNAL_HINT,
            ));
        }
        let numbers = [
            ("size_usd", self.size_usd),
            ("max_risk_usd", self.max_risk_usd),
            ("sl_pct", self.sl_pct),
            ("tp_pct", self.tp_pct),
            ("slice_usd", self.slice_usd),
            ("duration_min", self.duration_min),
            ("slice_interval_s", self.slice_interval_s),
            ("price_guard", self.price_guard),
            ("max_spread_bps", self.max_spread_bps),
        ];
        for (name, value) in numbers {
            if value.is_some() && !positive(value) {
                return Err(bad_request(
                    format!("{name} must be a positive number"),
                    SIGNAL_HINT,
                ));
            }
        }
        if self.sl_pct.is_some_and(|s| s >= 50.0) {
            return Err(bad_request(
                "sl_pct must be below 50",
                "the stop distance is in percent of the entry price",
            ));
        }
        // a short's take-profit 100% away would sit at or below zero
        let short_side = matches!(self.action, SignalAction::MakerSell)
            || (matches!(
                self.action,
                SignalAction::Ladder | SignalAction::PassiveTwap
            ) && self.side == Some(Side::Sell));
        if short_side && self.tp_pct.is_some_and(|t| t >= 100.0) {
            return Err(bad_request(
                "tp_pct must be below 100 for a short",
                "the take-profit distance is in percent of the entry price",
            ));
        }
        if self
            .tp_ladder
            .as_ref()
            .is_some_and(|rungs| !rungs.is_empty())
        {
            const LADDER_HINT: &str = "e.g. \"sl_pct\": 1.5, \"tp_ladder\": [{\"pct\": 1, \"share_pct\": 50}, {\"pct\": 2, \"share_pct\": 50}]";
            let on_stop = matches!(
                self.action,
                SignalAction::MakerBuy | SignalAction::MakerSell | SignalAction::PassiveTwap
            );
            if !on_stop {
                return Err(bad_request(
                    "tp_ladder goes with maker_buy, maker_sell and passive_twap (the rungs of their exchange stop)",
                    LADDER_HINT,
                ));
            }
            if self.sl_pct.is_none() {
                return Err(bad_request(
                    "tp_ladder needs sl_pct: the rungs are part of the exchange stop",
                    LADDER_HINT,
                ));
            }
            if self.tp_pct.is_some() {
                return Err(bad_request(
                    "set tp_pct or tp_ladder, not both",
                    LADDER_HINT,
                ));
            }
        }
        // the take-profit is part of the exchange stop there: without a stop it was dropped without a word
        if matches!(
            self.action,
            SignalAction::MakerBuy | SignalAction::MakerSell | SignalAction::PassiveTwap
        ) && self.tp_pct.is_some()
            && self.sl_pct.is_none()
        {
            return Err(bad_request(
                "tp_pct needs sl_pct here: the take-profit is part of the exchange stop",
                "e.g. \"sl_pct\": 1.5, \"tp_pct\": 3 - or leave tp_pct out",
            ));
        }
        let sized = matches!(
            self.action,
            SignalAction::MakerBuy
                | SignalAction::MakerSell
                | SignalAction::PassiveTwap
                | SignalAction::Ladder
                | SignalAction::PairOpen
        );
        if sized {
            match (self.size_usd, self.max_risk_usd) {
                (Some(_), Some(_)) => return Err(bad_request("give size_usd or max_risk_usd, not both", SIGNAL_HINT)),
                (None, None) => return Err(bad_request("give size_usd (notional) or max_risk_usd (loss at the stop)", SIGNAL_HINT)),
                (None, Some(_)) if self.sl_pct.is_none() => {
                    return Err(bad_request("max_risk_usd needs sl_pct: the size is what loses max_risk_usd at that stop, fees included", SIGNAL_HINT))
                }
                _ => {}
            }
        }
        if self.action == SignalAction::Ladder && self.side.is_none() {
            return Err(bad_request(
                "a ladder needs side: \"buy\" or \"sell\"",
                SIGNAL_HINT,
            ));
        }
        if self.action == SignalAction::PassiveTwap
            && (self.side.is_none() || self.duration_min.is_none())
        {
            return Err(bad_request(
                "passive_twap needs side (\"buy\" or \"sell\") and duration_min",
                TWAP_SIGNAL_HINT,
            ));
        }
        if let Some(orders) = self.orders {
            if !(hl_engines::ladder::MIN_ORDERS..=hl_engines::ladder::MAX_ORDERS).contains(&orders)
            {
                return Err(bad_request(
                    format!(
                        "orders must be between {} and {}",
                        hl_engines::ladder::MIN_ORDERS,
                        hl_engines::ladder::MAX_ORDERS
                    ),
                    "a ladder places 2 to 20 post-only orders",
                ));
            }
        }
        if self.action == SignalAction::PairOpen
            && self.leg_b.as_deref().is_none_or(|c| c.trim().is_empty())
        {
            return Err(bad_request("pair_open needs leg_b (coin is leg A)", "e.g. {\"action\": \"pair_open\", \"coin\": \"xyz:NVDA\", \"leg_b\": \"km:NVDA\", \"direction\": \"long\", \"size_usd\": 500}"));
        }
        if let Some(fraction) = self.fraction {
            if !(fraction > 0.0 && fraction <= 1.0) {
                return Err(bad_request(
                    "fraction must be in (0, 1]",
                    "1 closes the whole position, 0.5 half of it",
                ));
            }
        }
        Ok(())
    }

    fn exchange_stop(&self) -> Option<BracketConfig> {
        self.sl_pct.map(|sl| BracketConfig {
            stop_pct: Some(sl),
            stop_px: None,
            tp_pct: self.tp_pct,
            tp_px: None,
            tp_ladder: self.tp_ladder.clone().unwrap_or_default(),
        })
    }
}

/// A stable fingerprint of a signal's content (everything but its id).
fn fingerprint(raw: &Value) -> u64 {
    let mut content = raw.clone();
    if let Some(object) = content.as_object_mut() {
        object.remove("signal_id");
    }
    // serde_json objects are sorted maps: the text is canonical.
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    content.to_string().hash(&mut hasher);
    hasher.finish()
}

/// Sizes a task from a dollar risk at the signal's stop (fees included), like the desk's form.
async fn risk_size(
    state: &Shared,
    coin: &str,
    is_buy: bool,
    risk_usd: f64,
    stop_pct: f64,
    leg_b: Option<String>,
) -> Result<Value, Response> {
    let params = RiskParams {
        coin: coin.to_string(),
        is_buy,
        risk_usd,
        stop_pct,
        leverage: None,
        maker: true,
        leg_b,
        beta: None,
    };
    ask_admitted(state, ApiRequest::Risk(params)).await
}

async fn execute_signal(state: &Shared, signal: &Signal) -> Result<Value, Response> {
    let source = signal.source.as_deref().and_then(clean_source);
    let coin = signal.coin.clone().unwrap_or_default().trim().to_string();
    let tag = |label: String| format!("{label} · signal {}", signal.signal_id);
    match signal.action {
        SignalAction::MakerBuy | SignalAction::MakerSell => {
            check_coins(state, &[&coin])?;
            precheck_cap(state, signal.size_usd)?;
            let is_buy = signal.action == SignalAction::MakerBuy;
            let (usd, size) = match (signal.size_usd, signal.max_risk_usd) {
                (Some(usd), _) => (Some(usd), None),
                (None, Some(risk)) => {
                    let sized = risk_size(
                        state,
                        &coin,
                        is_buy,
                        risk,
                        signal.sl_pct.unwrap_or_default(),
                        None,
                    )
                    .await?;
                    (
                        None,
                        sized["size"].as_str().and_then(|s| s.parse::<f64>().ok()),
                    )
                }
                (None, None) => (None, None),
            };
            let side = if is_buy { "BUY" } else { "SELL" };
            let shown = usd
                .map(|u| format!("${u:.2}"))
                .or_else(|| {
                    size.map(|s| {
                        format!(
                            "{s} (max risk ${:.2})",
                            signal.max_risk_usd.unwrap_or_default()
                        )
                    })
                })
                .unwrap_or_default();
            let params = ChaseParams {
                coin: coin.clone(),
                is_buy,
                usd,
                size,
                offset_ticks: signal.offset_ticks.unwrap_or(0),
                max_chase_bps: 50.0,
                slice_usd: signal.slice_usd,
                reduce_only: false,
                min_requote_ms: None,
                shield_enabled: signal.shield,
                exchange_stop: signal.exchange_stop(),
                stealth: signal.stealth.unwrap_or(false),
                split: false,
                zero_overfill: signal.zero_overfill.unwrap_or(false),
                toxicity: None,
                urgency: signal.urgency,
                join_best: false,
                from_bot: false,
                limit_px: None,
            };
            warm(state, vec![coin.clone()]).await;
            ext(
                state,
                tag(format!("Smart Maker {side} {shown} {coin}")),
                ApiRequest::ChaseStart(params),
                source,
            )
            .await
        }
        SignalAction::PassiveTwap => {
            check_coins(state, &[&coin])?;
            check_split(state, signal.split.unwrap_or(false))?;
            precheck_cap(state, signal.size_usd)?;
            let is_buy = signal.side == Some(Side::Buy);
            let (usd, size) = match (signal.size_usd, signal.max_risk_usd) {
                (Some(usd), _) => (Some(usd), None),
                (None, Some(risk)) => {
                    let sized = risk_size(
                        state,
                        &coin,
                        is_buy,
                        risk,
                        signal.sl_pct.unwrap_or_default(),
                        None,
                    )
                    .await?;
                    (
                        None,
                        sized["size"].as_str().and_then(|s| s.parse::<f64>().ok()),
                    )
                }
                (None, None) => (None, None),
            };
            let duration_min = signal.duration_min.unwrap_or_default();
            let params = TwapParams {
                far_px: None,
                leave_rest: false,
                coin: coin.clone(),
                is_buy,
                usd,
                size,
                duration_min,
                slice_interval_s: signal.slice_interval_s,
                randomize: signal.randomize.unwrap_or(true),
                price_guard: signal.price_guard,
                mode: signal.mode.unwrap_or_default(),
                max_spread_bps: signal.max_spread_bps,
                split: signal.split.unwrap_or(false),
                offset_ticks: signal.offset_ticks.unwrap_or(0),
                max_chase_bps: 50.0,
                shield_enabled: signal.shield,
                exchange_stop: signal.exchange_stop(),
                adaptive: None,
            };
            let side = if is_buy { "BUY" } else { "SELL" };
            let shown = usd
                .map(|u| format!("${u:.2}"))
                .or_else(|| {
                    size.map(|s| {
                        format!(
                            "{s} (max risk ${:.2})",
                            signal.max_risk_usd.unwrap_or_default()
                        )
                    })
                })
                .unwrap_or_default();
            warm(state, vec![coin.clone()]).await;
            ext(
                state,
                tag(format!(
                    "Passive TWAP {side} {shown} {coin} over {duration_min} min"
                )),
                ApiRequest::TwapStart(params),
                source,
            )
            .await
        }
        SignalAction::Ladder => {
            check_coins(state, &[&coin])?;
            precheck_cap(state, signal.size_usd)?;
            let is_buy = signal.side == Some(Side::Buy);
            let params = LadderParams {
                coin: coin.clone(),
                is_buy,
                total_usd: signal.size_usd.unwrap_or(0.0),
                orders: signal.orders.unwrap_or(6),
                start_bps: signal.start_bps.unwrap_or(10.0),
                end_bps: signal.end_bps.unwrap_or(80.0),
                start_px: None,
                end_px: None,
                profile: signal.profile.unwrap_or(Profile::Flat),
                skew: 3.0,
                tp_bps: signal.tp_pct.map(|p| p * 100.0),
                exchange_stop: signal.sl_pct.map(|sl| BracketConfig {
                    stop_pct: Some(sl),
                    stop_px: None,
                    tp_pct: None,
                    tp_px: None,
                    tp_ladder: Vec::new(),
                }),
                max_total_usd: None,
                risk_usd: signal.max_risk_usd,
                limit: false,
            };
            let side = if is_buy { "BUY" } else { "SELL" };
            warm(state, vec![coin.clone()]).await;
            ext(
                state,
                tag(format!("Scaled Ladder {side} {coin} x {}", params.orders)),
                ApiRequest::LadderStart(params),
                source,
            )
            .await
        }
        SignalAction::PairOpen => {
            let leg_b = signal.leg_b.clone().unwrap_or_default().trim().to_string();
            check_coins(state, &[&coin, &leg_b])?;
            // both legs at beta 1
            precheck_cap(state, signal.size_usd.map(|usd| usd * 2.0))?;
            let long_spread = signal.direction != Some(Direction::Short);
            let usd_per_leg = match (signal.size_usd, signal.max_risk_usd) {
                (Some(usd), _) => usd,
                (None, Some(risk)) => {
                    let sized = risk_size(
                        state,
                        &coin,
                        long_spread,
                        risk,
                        signal.sl_pct.unwrap_or_default(),
                        Some(leg_b.clone()),
                    )
                    .await?;
                    sized["usd_per_leg"].as_f64().unwrap_or(0.0)
                }
                (None, None) => 0.0,
            };
            let params = PairParams {
                entry: hl_engines::pairs_engine::PairEntry::Passive,
                hedge: hl_engines::pair_stats::PairHedge::Beta,
                leg_a: coin.clone(),
                leg_b: leg_b.clone(),
                long_spread,
                usd_per_leg,
                beta: 1.0,
                tp_pct: signal.tp_pct,
                sl_pct: signal.sl_pct,
                hedge_slippage_bps: 10.0,
                offset_ticks: signal.offset_ticks.unwrap_or(0),
                max_chase_bps: 50.0,
                slice_usd: signal.slice_usd,
                close_mode: None,
                shield_enabled: signal.shield,
                funding_guard: None,
                kind: Default::default(),
            };
            warm(state, vec![coin.clone(), leg_b.clone()]).await;
            let label = format!(
                "Pair {} {coin} / {leg_b} ${usd_per_leg:.2} per leg",
                if long_spread { "LONG" } else { "SHORT" }
            );
            ext(state, tag(label), ApiRequest::PairStart(params), source).await
        }
        SignalAction::ClosePosition => {
            check_coins(state, &[&coin])?;
            let fraction = signal.fraction.unwrap_or(1.0);
            let maker = signal.maker.unwrap_or(true);
            let label = format!(
                "close {:.0}% of {coin} {}",
                fraction * 100.0,
                if maker { "as a maker" } else { "at market" }
            );
            ext(
                state,
                tag(label),
                ApiRequest::ClosePosition {
                    coin,
                    fraction,
                    maker,
                },
                source,
            )
            .await
        }
        SignalAction::CancelAll => {
            let label = tag("CANCEL ALL".into());
            ext(state, label, ApiRequest::CancelAll, source).await
        }
        SignalAction::FlattenAll => flatten_pressed(state, tag("FLATTEN ALL".into()), source).await,
    }
}

async fn signals(
    State(state): State<Shared>,
    body: Result<Bytes, axum::extract::rejection::BytesRejection>,
) -> Response {
    let body = match read_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let raw = match parse_json(&body) {
        Ok(raw) => raw,
        Err(response) => return response,
    };
    run_signal(&state, raw).await
}

/// A signal once its body is read (from `/signals` or the webhook): checked, deduplicated by its
/// `signal_id`, executed in a task of its own.
async fn run_signal(state: &Shared, raw: Value) -> Response {
    let declared_source = raw["source"].as_str().and_then(clean_source);
    let signal: Signal = match serde_json::from_value(raw.clone()) {
        Ok(signal) => signal,
        Err(e) => {
            return with_source(
                bad_request(format!("invalid signal: {e}"), SIGNAL_HINT),
                declared_source.as_deref(),
            )
        }
    };
    if let Err(response) = signal.validate() {
        return with_source(response, declared_source.as_deref());
    }
    let source = signal.source.as_deref().and_then(clean_source);
    let now = now_ms();
    let begin = match state.ext.signals.lock() {
        Ok(mut book) => book.begin(&signal.signal_id, fingerprint(&raw), now),
        Err(_) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "signal book lock poisoned",
                "",
            )
        }
    };
    match begin {
        Begin::Replay {
            mut answer,
            first_ms,
        } => {
            answer["deduplicated"] = json!(true);
            answer["first_seen_ms"] = json!(first_ms);
            let mut response = ok(answer);
            response.extensions_mut().insert(Reason(format!(
                "deduplicated: signal_id {} was executed {} s ago",
                signal.signal_id,
                now.saturating_sub(first_ms) / 1000
            )));
            return with_source(response, source.as_deref());
        }
        Begin::InFlight => {
            return with_source(
                error(
                    StatusCode::CONFLICT,
                    "signal_in_progress",
                    format!("signal {} is being executed right now", signal.signal_id),
                    "wait for its answer: the same signal_id never trades twice",
                ),
                source.as_deref(),
            );
        }
        Begin::Conflict => {
            return with_source(
                error(
                    StatusCode::CONFLICT,
                    "signal_id_conflict",
                    format!(
                        "signal_id {} was used in the last 10 minutes for a different signal",
                        signal.signal_id
                    ),
                    "a new signal needs a new signal_id; a retry must repeat the same body",
                ),
                source.as_deref(),
            );
        }
        Begin::Fresh => {}
    }
    // The execution runs in its own task. A client that gives up (HTTP timeout, closed connection)
    // drops this handler but not the execution, so the outcome is always recorded: a retry gets
    // the first answer, or runs again if the first was refused.
    let id = signal.signal_id.clone();
    let reply_source = source.clone();
    let task_state = state.clone();
    // a task of its own does not know what its request was let in with, unless it is told
    let admitted = ADMITTED.try_with(Admitted::clone);
    let run = tokio::spawn(async move {
        let run = execute_signal(&task_state, &signal);
        let executed = match admitted {
            Ok(admitted) => ADMITTED.scope(admitted, run).await,
            Err(_) => run.await,
        };
        match executed {
            Ok(result) => {
                let data = json!({
                    "signal_id": signal.signal_id,
                    "action": signal.action,
                    "status": "accepted",
                    "deduplicated": false,
                    "received_ms": now,
                    "task_id": result.get("id"),
                    "source": source,
                    "result": result,
                });
                if let Ok(mut book) = task_state.ext.signals.lock() {
                    book.finish(&signal.signal_id, Some(data.clone()));
                }
                ok(data)
            }
            Err(response) => {
                if let Ok(mut book) = task_state.ext.signals.lock() {
                    book.finish(&signal.signal_id, None);
                }
                response
            }
        }
    });
    let response = match run.await {
        Ok(response) => response,
        // A panic inside the execution: the id stays "in progress" until it expires, rather than
        // risk a second run of a signal that may already have started a task.
        Err(_) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            format!("signal {id} failed inside KERF"),
            "see kerf.log; this signal_id is refused for 10 minutes",
        ),
    };
    with_source(response, reply_source.as_deref())
}

const TWAP_SIGNAL_HINT: &str = "e.g. {\"signal_id\": \"tv-43\", \"action\": \"passive_twap\", \"coin\": \"BTC\", \"side\": \"buy\", \"size_usd\": 2000, \"duration_min\": 30}";

/// A split order may trade the other deployers of the contract, which an Allowed Markets list
/// cannot name ahead of time: with a list set, a script names one market.
fn check_split(state: &Shared, split: bool) -> Result<(), Response> {
    let cfg = state.cfg.read().map_err(|_| {
        error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            "config lock poisoned",
            "",
        )
    })?;
    if split && !cfg.extensions.allowed_coins.is_empty() {
        return Err(error(
            StatusCode::FORBIDDEN,
            "coin_not_allowed",
            "split routing can trade other deployers of the contract, and Allowed Markets is set",
            "leave split off, or clear Allowed Markets in Setup -> Extensions & API",
        ));
    }
    Ok(())
}

/// `POST tasks/twap`: a Passive TWAP in USD.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TwapTask {
    coin: String,
    side: Side,
    usd: f64,
    duration_min: f64,
    slice_interval_s: Option<f64>,
    #[serde(default = "yes")]
    randomize: bool,
    price_guard: Option<f64>,
    #[serde(default)]
    mode: SliceMode,
    max_spread_bps: Option<f64>,
    #[serde(default)]
    split: bool,
    #[serde(default)]
    offset_ticks: i32,
    max_chase_bps: Option<f64>,
    shield: Option<bool>,
    #[serde(default, deserialize_with = "crate::strict::part")]
    exchange_stop: Option<BracketConfig>,
    #[serde(default)]
    source: Option<String>,
}

const TWAP_HINT: &str =
    "e.g. {\"coin\": \"BTC\", \"side\": \"buy\", \"usd\": 2000, \"duration_min\": 30}";

async fn task_twap(
    State(state): State<Shared>,
    body: Result<Bytes, axum::extract::rejection::BytesRejection>,
) -> Response {
    let body = match read_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let task: TwapTask = match parse_body(&body, TWAP_HINT) {
        Ok(task) => task,
        Err(response) => return response,
    };
    if task
        .source
        .as_deref()
        .is_some_and(|s| clean_source(s).is_none())
    {
        return bad_request(
            "source must be 1-32 letters, digits or ._:-",
            "e.g. \"my-bot\" - it is shown in the execution log",
        );
    }
    let source = task.source.as_deref().and_then(clean_source);
    for (name, value) in [
        ("usd", Some(task.usd)),
        ("duration_min", Some(task.duration_min)),
        ("slice_interval_s", task.slice_interval_s),
        ("price_guard", task.price_guard),
        ("max_spread_bps", task.max_spread_bps),
    ] {
        if value.is_some() && !positive(value) {
            return with_source(
                bad_request(format!("{name} must be a positive number"), TWAP_HINT),
                source.as_deref(),
            );
        }
    }
    let checks = check_coins(&state, &[&task.coin])
        .and_then(|()| check_split(&state, task.split))
        .and_then(|()| precheck_cap(&state, Some(task.usd)));
    if let Err(response) = checks {
        return with_source(response, source.as_deref());
    }
    let side = if task.side == Side::Buy {
        "BUY"
    } else {
        "SELL"
    };
    let label = format!(
        "Passive TWAP {side} ${:.2} {} over {} min",
        task.usd, task.coin, task.duration_min
    );
    let params = TwapParams {
        far_px: None,
        leave_rest: false,
        coin: task.coin,
        is_buy: task.side == Side::Buy,
        usd: Some(task.usd),
        size: None,
        duration_min: task.duration_min,
        slice_interval_s: task.slice_interval_s,
        randomize: task.randomize,
        price_guard: task.price_guard,
        mode: task.mode,
        max_spread_bps: task.max_spread_bps,
        split: task.split,
        offset_ticks: task.offset_ticks,
        max_chase_bps: task.max_chase_bps.unwrap_or(50.0),
        shield_enabled: task.shield,
        exchange_stop: task.exchange_stop,
        adaptive: None,
    };
    warm(&state, vec![params.coin.clone()]).await;
    let response = ran(ext(&state, label, ApiRequest::TwapStart(params), source.clone()).await);
    with_source(response, source.as_deref())
}

/// `POST tasks/maker`: a Smart Maker task in USD.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MakerTask {
    coin: String,
    side: Side,
    usd: f64,
    #[serde(default)]
    offset_ticks: i32,
    max_chase_bps: Option<f64>,
    slice_usd: Option<f64>,
    #[serde(default)]
    reduce_only: bool,
    shield: Option<bool>,
    #[serde(default)]
    stealth: bool,
    /// Strict Zero-Overfill
    #[serde(default)]
    zero_overfill: bool,
    /// passive (default: it never takes), normal, urgent or now
    #[serde(default)]
    urgency: Option<hl_engines::urgency::Urgency>,
    #[serde(default, deserialize_with = "crate::strict::part")]
    exchange_stop: Option<BracketConfig>,
    #[serde(default)]
    source: Option<String>,
}

const MAKER_HINT: &str = "e.g. {\"coin\": \"BTC\", \"side\": \"buy\", \"usd\": 250}";

async fn task_maker(
    State(state): State<Shared>,
    body: Result<Bytes, axum::extract::rejection::BytesRejection>,
) -> Response {
    let body = match read_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let task: MakerTask = match parse_body(&body, MAKER_HINT) {
        Ok(task) => task,
        Err(response) => return response,
    };
    if task
        .source
        .as_deref()
        .is_some_and(|s| clean_source(s).is_none())
    {
        return bad_request(
            "source must be 1-32 letters, digits or ._:-",
            "e.g. \"my-bot\" - it is shown in the execution log",
        );
    }
    let source = task.source.as_deref().and_then(clean_source);
    if !task.usd.is_finite() || task.usd <= 0.0 {
        return bad_request("usd must be a positive number", MAKER_HINT);
    }
    if let Err(response) =
        check_coins(&state, &[&task.coin]).and_then(|()| precheck_cap(&state, Some(task.usd)))
    {
        return with_source(response, source.as_deref());
    }
    let side = if task.side == Side::Buy {
        "BUY"
    } else {
        "SELL"
    };
    let label = format!("Smart Maker {side} ${:.2} {}", task.usd, task.coin);
    let params = ChaseParams {
        coin: task.coin,
        is_buy: task.side == Side::Buy,
        usd: Some(task.usd),
        size: None,
        offset_ticks: task.offset_ticks,
        max_chase_bps: task.max_chase_bps.unwrap_or(50.0),
        slice_usd: task.slice_usd,
        reduce_only: task.reduce_only,
        min_requote_ms: None,
        shield_enabled: task.shield,
        exchange_stop: task.exchange_stop,
        stealth: task.stealth,
        split: false,
        zero_overfill: task.zero_overfill,
        toxicity: None,
        urgency: task.urgency,
        join_best: false,
        from_bot: false,
        limit_px: None,
    };
    warm(&state, vec![params.coin.clone()]).await;
    let response = ran(ext(
        &state,
        label,
        ApiRequest::ChaseStart(params),
        source.clone(),
    )
    .await);
    with_source(response, source.as_deref())
}

async fn task_ladder(
    State(state): State<Shared>,
    body: Result<Bytes, axum::extract::rejection::BytesRejection>,
) -> Response {
    let body = match read_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let params: LadderParams = match parse_body(&body, "e.g. {\"coin\": \"BTC\", \"is_buy\": true, \"total_usd\": 600, \"orders\": 6, \"start_bps\": 10, \"end_bps\": 80, \"profile\": \"flat\"}") {
        Ok(params) => params,
        Err(response) => return response,
    };
    let known_size = params.risk_usd.is_none().then_some(params.total_usd);
    if let Err(response) =
        check_coins(&state, &[&params.coin]).and_then(|()| precheck_cap(&state, known_size))
    {
        return response;
    }
    let side = if params.is_buy { "BUY" } else { "SELL" };
    let size = match params.risk_usd {
        Some(risk) => format!("max risk ${risk:.2}"),
        None => format!("${:.2}", params.total_usd),
    };
    let label = format!(
        "Scaled Ladder {side} {} x {} orders, {size}",
        params.coin, params.orders
    );
    warm(&state, vec![params.coin.clone()]).await;
    ran(ext(&state, label, ApiRequest::LadderStart(params), None).await)
}

async fn task_pair(
    State(state): State<Shared>,
    body: Result<Bytes, axum::extract::rejection::BytesRejection>,
) -> Response {
    let body = match read_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let params: PairParams = match parse_body(&body, "e.g. {\"leg_a\": \"xyz:NVDA\", \"leg_b\": \"km:NVDA\", \"long_spread\": true, \"usd_per_leg\": 500}") {
        Ok(params) => params,
        Err(response) => return response,
    };
    let both_legs = params.both_legs_usd();
    if let Err(response) = check_coins(&state, &[&params.leg_a, &params.leg_b])
        .and_then(|()| precheck_cap(&state, Some(both_legs)))
    {
        return response;
    }
    let label = format!(
        "Pair {} {} / {} ${:.2} per leg",
        if params.long_spread { "LONG" } else { "SHORT" },
        params.leg_a,
        params.leg_b,
        params.usd_per_leg
    );
    warm(&state, vec![params.leg_a.clone(), params.leg_b.clone()]).await;
    ran(ext(&state, label, ApiRequest::PairStart(params), None).await)
}

/// `POST tasks/guard`: watch (or stop watching) a market with the HIP-3 Guard, optionally with
/// one of the built-in profiles.
#[derive(Deserialize)]
struct GuardTask {
    coin: String,
    #[serde(default = "yes")]
    on: bool,
    profile: Option<GuardProfile>,
}

fn yes() -> bool {
    true
}

async fn task_guard(
    State(state): State<Shared>,
    body: Result<Bytes, axum::extract::rejection::BytesRejection>,
) -> Response {
    let body = match read_body(body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let task: GuardTask = match parse_body(
        &body,
        "e.g. {\"coin\": \"xyz:NVDA\", \"on\": true, \"profile\": \"weekend_strict\"}",
    ) {
        Ok(task) => task,
        Err(response) => return response,
    };
    // An unknown market is refused before anything changes (a profile is a global setting).
    let known = state
        .core
        .read()
        .await
        .request(ApiRequest::ExtMarkets {
            coin: Some(task.coin.clone()),
            class: RadarClass::All,
            kind: crate::core::MarketsKind::Perp,
        })
        .await;
    if known
        .as_ref()
        .is_ok_and(|data| data["markets"].as_array().is_some_and(|m| m.is_empty()))
    {
        return refused(format!("unknown market {}", task.coin));
    }
    if let Some(profile) = task.profile {
        let chosen = |own: &hl_engines::hip3_guard::GuardConfig| {
            hl_engines::hip3_guard::weekend::choose_profile(own, profile)
        };
        match crate::api::apply_guard(&state, chosen).await {
            Ok(_) => {}
            Err(crate::api::GuardChange::Refused(message)) => return answer(Err(message)),
            Err(crate::api::GuardChange::NotSaved(message)) => {
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal",
                    message,
                    "kerf.toml could not be written: check that it and its folder are writable",
                )
            }
        }
    }
    let label = format!(
        "HIP-3 Guard {} {}",
        if task.on { "watch" } else { "unwatch" },
        task.coin
    );
    ran(ext(
        &state,
        label,
        ApiRequest::GuardWatch {
            coin: task.coin,
            on: task.on,
        },
        None,
    )
    .await)
}

async fn cancel_all(State(state): State<Shared>) -> Response {
    ran(ext(&state, "CANCEL ALL".into(), ApiRequest::CancelAll, None).await)
}

/// (v1.2.2) Answers with what the run found (`crate::api::flatten_answer`): `state` `closing`,
/// `flat` or `positions_open` with the closes sent. When Hyperliquid has not answered the
/// account read in time the answer is **503 `account_unread`**, never a plain "taken": the
/// orders are cancelled and the run stays open, but what the account holds is unknown - `data`
/// carries the same fields as a success.
async fn flatten_all(State(state): State<Shared>) -> Response {
    match flatten_pressed(&state, "FLATTEN ALL".into(), None).await {
        Ok(summary) => ok(summary),
        Err(response) => response,
    }
}

/// FLATTEN ALL by the automation API (the endpoint and the `flatten_all` signal): the press, then
/// what the run found.
async fn flatten_pressed(
    state: &Shared,
    label: String,
    source: Option<String>,
) -> Result<Value, Response> {
    let pressed = ext(
        state,
        label,
        ApiRequest::FlattenAll { sell_spot: None },
        source,
    )
    .await?;
    let summary = crate::api::flatten_answer(state, pressed).await;
    if summary["state"] == "unverified" {
        let message = summary["message"].as_str().unwrap_or_default().to_string();
        return Err(error_with(
            StatusCode::SERVICE_UNAVAILABLE,
            "account_unread",
            message,
            "do not take the account for flat: poll GET /api/ext/v1/state (`flatten.running`, then `flatten.last`) and the positions, or ask Hyperliquid; a second POST is allowed and starts the run again",
            Some(summary),
        ));
    }
    Ok(summary)
}

#[derive(Deserialize)]
struct StreamQuery {
    /// comma-separated subset of [`EVENTS`] (default: all); `events` is an alias
    topics: Option<String>,
    events: Option<String>,
}

async fn stream(
    State(state): State<Shared>,
    presented: Option<axum::Extension<Presented>>,
    query: Result<Query<StreamQuery>, axum::extract::rejection::QueryRejection>,
    upgrade: Result<WebSocketUpgrade, axum::extract::ws::rejection::WebSocketUpgradeRejection>,
) -> Response {
    let query = match query {
        Ok(Query(query)) => query,
        Err(rejection) => return bad_query(rejection),
    };
    let upgrade = match upgrade {
        Ok(upgrade) => upgrade,
        Err(rejection) => {
            return bad_request(
                format!("this endpoint is a WebSocket: {}", rejection.body_text()),
                "connect with a WebSocket client to ws://127.0.0.1:<port>/api/ext/v1/stream (Authorization header on the upgrade request)",
            )
        }
    };
    let wanted: Option<Vec<String>> = query
        .topics
        .or(query.events)
        .map(|list| {
            list.split(',')
                .map(|e| e.trim().to_string())
                .filter(|e| !e.is_empty())
                .collect::<Vec<_>>()
        })
        .filter(|list| !list.is_empty());
    if let Some(unknown) = wanted
        .as_ref()
        .and_then(|list| list.iter().find(|t| !EVENTS.contains(&t.as_str())))
    {
        return bad_request(format!("unknown topic {unknown}"), "topics are fill, markout, toxic_retreat, guard_trip, radar_signal, funding_flip, alert, intent, bots (comma-separated)");
    }
    // The slot is taken in one atomic step and given back when the connection ends or the upgrade
    // fails (`ClientSlot` is dropped with the callback), so concurrent upgrades cannot pass the
    // cap together.
    if !reserve_stream(&state.ext.clients) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "too_many_streams",
            format!("{MAX_STREAMS} stream connections are open already"),
            "share one connection between your tools",
        );
    }
    let slot = ClientSlot(state.clone());
    let token = presented
        .map(|axum::Extension(Presented(token))| token)
        .unwrap_or_default();
    // A client only ever sends pings: anything large is refused (the default would buffer up to
    // 64 MiB per message, per connection).
    upgrade
        .max_message_size(MAX_CLIENT_MESSAGE)
        .max_frame_size(MAX_CLIENT_MESSAGE)
        .on_upgrade(move |socket| stream_session(state, socket, wanted, slot, token))
}

/// Largest message a stream client may send (pings and `{"type":"ping"}` are a few bytes).
pub const MAX_CLIENT_MESSAGE: usize = 64 * 1024;

/// Takes one of the `MAX_STREAMS` slots, if one is free (compare-and-swap: never more).
fn reserve_stream(clients: &AtomicUsize) -> bool {
    let mut open = clients.load(Ordering::SeqCst);
    loop {
        if open >= MAX_STREAMS {
            return false;
        }
        match clients.compare_exchange_weak(open, open + 1, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(_) => return true,
            Err(actual) => open = actual,
        }
    }
}

/// Counts an open stream connection for as long as it lives.
struct ClientSlot(Shared);

impl Drop for ClientSlot {
    fn drop(&mut self) {
        self.0.ext.clients.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Sends one message, or gives up on a client that cannot take it within the timeout (the desk's
/// own WebSocket uses it too).
pub(crate) async fn send(socket: &mut WebSocket, message: Message) -> bool {
    matches!(
        tokio::time::timeout(Duration::from_millis(SEND_TIMEOUT_MS), socket.send(message)).await,
        Ok(Ok(()))
    )
}

/// Whether a stream opened with `token` may go on: the API is on and the token still valid.
fn still_authorized(state: &Shared, token: &str) -> bool {
    state
        .cfg
        .read()
        .map(|c| state.ext.enabled(&c))
        .unwrap_or(false)
        && state.ext.scope_of(token).is_some()
}

/// At most one `lagged` note a second per stream; `skipped` is the total since the last one.
const LAG_NOTE_EVERY_MS: u64 = 1_000;

async fn send_lagged(socket: &mut WebSocket, skipped: u64) -> bool {
    let note = json!({ "type": "lagged", "t_ms": now_ms(), "skipped": skipped, "hint": "this client read too slowly: the oldest events were dropped (KERF never waits for a client)" });
    send(socket, Message::Text(note.to_string())).await
}

/// Ends a stream whose token was rotated or whose API was switched off.
async fn close_revoked(socket: &mut WebSocket) {
    let frame = CloseFrame {
        code: CLOSE_REVOKED,
        reason: "the token was rotated or the API switched off".into(),
    };
    let _ = send(socket, Message::Close(Some(frame))).await;
}

async fn stream_session(
    state: Shared,
    mut socket: WebSocket,
    wanted: Option<Vec<String>>,
    slot: ClientSlot,
    token: String,
) {
    let _slot = slot;
    // A broadcast receiver: a client that falls behind skips events (bounded memory, nobody
    // waits for it) and is told how many with a `lagged` message.
    let mut feed = state.ext.tx.subscribe();
    // Rotating the token or switching the API off ends the stream at once, not just new requests.
    let mut revoked = state.ext.revoked.subscribe();
    let (network, exec_mode) = {
        let core = state.core.read().await;
        (core.network, core.exec_mode)
    };
    let topics: Vec<String> = wanted
        .clone()
        .unwrap_or_else(|| EVENTS.iter().map(|e| e.to_string()).collect());
    let hello = json!({ "type": "hello", "schema": SCHEMA, "network": network, "exec_mode": exec_mode, "events": EVENTS, "topics": topics, "heartbeat_ms": HEARTBEAT_MS });
    if !send(&mut socket, Message::Text(hello.to_string())).await {
        return;
    }
    let mut beat = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_millis(HEARTBEAT_MS),
        Duration::from_millis(HEARTBEAT_MS),
    );
    beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // A burst can make a filtering client lag many times in a row; it gets one `lagged` note a
    // second with the total, not one per episode (a note per episode buries its own pongs).
    let mut lag_pending: u64 = 0;
    let mut lag_noted: Option<tokio::time::Instant> = None;
    loop {
        tokio::select! {
            message = feed.recv() => match message {
                Ok(text) => {
                    if let Some(wanted) = &wanted {
                        let kind = serde_json::from_str::<Value>(&text).ok().and_then(|v| v["type"].as_str().map(String::from)).unwrap_or_default();
                        // `session` (network / mode switched) is a control message, never filtered.
                        if kind != "session" && !wanted.contains(&kind) {
                            continue;
                        }
                    }
                    if !still_authorized(&state, &token) {
                        close_revoked(&mut socket).await;
                        break;
                    }
                    if !send(&mut socket, Message::Text(text.to_string())).await {
                        break;
                    }
                }
                Err(RecvError::Lagged(skipped)) => {
                    lag_pending = lag_pending.saturating_add(skipped);
                    if lag_noted.is_none_or(|at| at.elapsed() >= Duration::from_millis(LAG_NOTE_EVERY_MS)) {
                        if !send_lagged(&mut socket, lag_pending).await {
                            break;
                        }
                        lag_pending = 0;
                        lag_noted = Some(tokio::time::Instant::now());
                    }
                }
                Err(RecvError::Closed) => break,
            },
            changed = revoked.changed() => {
                if changed.is_err() || !still_authorized(&state, &token) {
                    close_revoked(&mut socket).await;
                    break;
                }
            }
            _ = beat.tick() => {
                if !still_authorized(&state, &token) {
                    close_revoked(&mut socket).await;
                    break;
                }
                if lag_pending > 0 {
                    if !send_lagged(&mut socket, lag_pending).await {
                        break;
                    }
                    lag_pending = 0;
                    lag_noted = Some(tokio::time::Instant::now());
                }
                if !send(&mut socket, Message::Ping(b"kerf".to_vec())).await {
                    break;
                }
                let heartbeat = json!({ "type": "heartbeat", "t_ms": now_ms(), "clients": state.ext.clients.load(Ordering::Relaxed) });
                if !send(&mut socket, Message::Text(heartbeat.to_string())).await {
                    break;
                }
            }
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                // An application-level ping from the client: `ping` or {"type": "ping"}.
                Some(Ok(Message::Text(text))) => {
                    let ping = text.trim() == "ping" || serde_json::from_str::<Value>(&text).ok().is_some_and(|v| v["type"] == "ping");
                    if ping && !send(&mut socket, Message::Text(json!({ "type": "pong", "t_ms": now_ms() }).to_string())).await {
                        break;
                    }
                }
                Some(Ok(_)) => {}
            },
        }
    }
}

// Setup -> Extensions & API (the desk's own UI; local-only like every desk endpoint)

pub fn ui_router() -> Router<Shared> {
    Router::new()
        .route("/api/extensions/status", post(ui_status))
        .route("/api/extensions/config", post(ui_config))
        .route("/api/extensions/rotate-token", post(ui_rotate))
        .route("/api/extensions/rotate-hook-secret", post(ui_rotate_hook))
        .route("/api/extensions/reload", post(ui_reload))
        .route("/api/extensions/module", post(ui_module))
        .route("/api/extensions/self-test", post(ui_self_test))
        .route("/api/bots/pause", post(intents::ui_pause))
        .route("/api/bots/resume", post(intents::ui_resume))
        .route("/api/bots/cancel", post(intents::ui_cancel))
}

fn status_of(state: &Shared) -> Value {
    let (enabled, max_order_usd, allowed_coins, trade_file, read_file) = state
        .cfg
        .read()
        .map(|c| {
            (
                state.ext.enabled(&c),
                c.extensions.max_order_usd,
                c.extensions.allowed_coins.clone(),
                c.ext_token_path().display().to_string(),
                c.ext_read_token_path().display().to_string(),
            )
        })
        .unwrap_or_default();
    let (webhook, window_s, hook_file) = state
        .cfg
        .read()
        .map(|c| {
            (
                c.extensions.webhook,
                c.extensions.webhook_window_s,
                c.hook_secret_path().display().to_string(),
            )
        })
        .unwrap_or((false, hook::DEFAULT_WINDOW_S, String::new()));
    let hook_secret = state.ext.hook.secret.read().ok().and_then(|s| s.clone());
    let bind = state.addr.to_string();
    let trade = state.ext.token.read().ok().and_then(|t| t.clone());
    let read = state.ext.read_token.read().ok().and_then(|t| t.clone());
    let modules = state.ext.set.read().map(|s| s.view()).unwrap_or_default();
    let signals = state.ext.signals.lock().map(|b| b.len()).unwrap_or(0);
    json!({
        "enabled": enabled,
        "forced": state.ext.forced(),
        "paused": state.ext.flags.is_paused(),
        "listening": bind,
        "max_order_usd": max_order_usd,
        "allowed_coins": allowed_coins,
        "trade_token": trade,
        "read_token": read,
        "trade_token_file": trade_file,
        "read_token_file": read_file,
        "base_url": format!("http://{bind}/api/ext/v1"),
        "clients": state.ext.clients.load(Ordering::Relaxed),
        "requests": state.ext.requests.load(Ordering::Relaxed),
        "refused": state.ext.refused.load(Ordering::Relaxed),
        "signals_remembered": signals,
        "schema": SCHEMA,
        "events": EVENTS,
        "limits": {
            "read_per_s": READ_BUCKET.0, "read_burst": READ_BUCKET.1,
            "trade_per_s": TRADE_BUCKET.0, "trade_burst": TRADE_BUCKET.1,
            "max_streams": MAX_STREAMS, "signal_ttl_s": SIGNAL_TTL_MS / 1000, "heartbeat_ms": HEARTBEAT_MS,
        },
        "activity": state.ext.activity(),
        "extensions": modules,
        "webhook": {
            "enabled": webhook,
            "url": format!("http://{bind}{}", hook::HOOK_PATH),
            "secret": hook_secret,
            "secret_file": hook_file,
            "window_s": window_s,
            "window_range_s": [hook::WINDOW_RANGE_S.start(), hook::WINDOW_RANGE_S.end()],
            "per_s": hook::HOOK_BUCKET.0, "burst": hook::HOOK_BUCKET.1,
            "body_limit": hook::HOOK_BODY_LIMIT,
            "accepted": state.ext.hook.accepted.load(Ordering::Relaxed),
            "refused": state.ext.hook.refused.load(Ordering::Relaxed),
        },
    })
}

fn ui_ok(data: Value) -> Response {
    Json(json!({ "ok": true, "data": data })).into_response()
}

fn ui_bad(message: impl Into<String>) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "ok": false, "error": message.into() })),
    )
        .into_response()
}

async fn ui_status(State(state): State<Shared>) -> Response {
    ui_ok(status_of(&state))
}

#[derive(Deserialize)]
struct ConfigBody {
    enabled: Option<bool>,
    /// dollars, or "none" (or null) for no cap
    max_order_usd: Option<Value>,
    /// "BTC, xyz:NVDA" or ["BTC", "xyz:NVDA"]; empty = every market
    allowed_coins: Option<Value>,
    /// the signed webhook (`/api/hook/v1/signals`)
    webhook: Option<bool>,
    webhook_window_s: Option<u64>,
}

/// Normalizes the Allowed Markets field: names split on commas / whitespace, de-duplicated.
fn parse_allowed(value: &Value) -> Result<Vec<String>, String> {
    let items: Vec<String> = match value {
        Value::String(text) => text
            .split([',', ' ', '\n', '\t', ';'])
            .map(str::to_string)
            .collect(),
        Value::Array(list) => list
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect(),
        Value::Null => Vec::new(),
        _ => return Err("Allowed Markets: a comma-separated list of market names".into()),
    };
    let mut out: Vec<String> = Vec::new();
    for item in items.iter().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let valid = item.len() <= 40
            && item
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || ":._-".contains(c));
        if !valid {
            return Err(format!(
                "Allowed Markets: \"{item}\" is not a market name (e.g. BTC, xyz:NVDA)"
            ));
        }
        if !out.iter().any(|known| known.eq_ignore_ascii_case(item)) {
            out.push(item.to_string());
        }
    }
    if out.len() > 64 {
        return Err("Allowed Markets: at most 64 markets".into());
    }
    Ok(out)
}

async fn ui_config(State(state): State<Shared>, Json(body): Json<ConfigBody>) -> Response {
    let saved = (|| -> Result<(), String> {
        let mut cfg = state.cfg.write().map_err(|_| "config lock poisoned")?;
        // Checked and saved on a copy first, so a refused or unsaved change leaves what is in
        // force untouched.
        let mut next = cfg.clone();
        if let Some(asked) = &body.max_order_usd {
            let usd = match asked {
                Value::Null => f64::INFINITY,
                Value::String(word) if word.trim().eq_ignore_ascii_case("none") => f64::INFINITY,
                other => match other.as_f64() {
                    Some(usd) if usd.is_finite() && (10.0..=10_000_000.0).contains(&usd) => usd,
                    _ => {
                        return Err("Max Extension Order USD must be between $10 and $10,000,000, or none for no cap".into())
                    }
                },
            };
            next.extensions.max_order_usd = usd;
        }
        if let Some(allowed) = &body.allowed_coins {
            next.extensions.allowed_coins = parse_allowed(allowed)?;
        }
        if let Some(window) = body.webhook_window_s {
            if !hook::WINDOW_RANGE_S.contains(&window) {
                return Err(format!(
                    "the webhook window must be between {} and {} seconds",
                    hook::WINDOW_RANGE_S.start(),
                    hook::WINDOW_RANGE_S.end()
                ));
            }
            next.extensions.webhook_window_s = window;
        }
        let mut hook_secret = None;
        if let Some(on) = body.webhook {
            next.extensions.webhook = on;
            // Switching it on for the first time creates the secret.
            if on
                && state
                    .ext
                    .hook
                    .secret
                    .read()
                    .map(|s| s.is_none())
                    .unwrap_or(true)
            {
                hook_secret = Some(next.rotate_hook_secret().map_err(|e| format!("{e:#}"))?);
            }
        }
        let (mut trade, mut read) = (None, None);
        if body.enabled == Some(false) && state.ext.forced() {
            return Err(
                "the API is on for this run (kerf run --api): stop the desk to switch it off"
                    .into(),
            );
        }
        if let Some(on) = body.enabled {
            next.extensions.enabled = on;
            // Switching it on for the first time creates both tokens.
            if on && state.ext.token.read().map(|t| t.is_none()).unwrap_or(true) {
                trade = Some(next.rotate_ext_token().map_err(|e| format!("{e:#}"))?);
            }
            if on
                && state
                    .ext
                    .read_token
                    .read()
                    .map(|t| t.is_none())
                    .unwrap_or(true)
            {
                read = Some(next.rotate_ext_read_token().map_err(|e| format!("{e:#}"))?);
            }
        }
        next.save().map_err(|e| format!("{e:#}"))?;
        *cfg = next;
        state
            .ext
            .flags
            .api_on
            .store(state.ext.enabled(&cfg), Ordering::SeqCst);
        for (token, slot) in [
            (trade, &state.ext.token),
            (read, &state.ext.read_token),
            (hook_secret, &state.ext.hook.secret),
        ] {
            if let Some(token) = token {
                *slot.write().map_err(|_| "token lock poisoned")? = Some(token);
            }
        }
        Ok(())
    })();
    match saved {
        Ok(()) => {
            // Streams opened while the API was on end when it is switched off.
            state.ext.revoke_streams();
            ui_ok(status_of(&state))
        }
        Err(error) => ui_bad(error),
    }
}

#[derive(Deserialize)]
struct RotateBody {
    #[serde(default)]
    scope: Option<Scope>,
}

async fn ui_rotate(State(state): State<Shared>, body: Bytes) -> Response {
    let scope = serde_json::from_slice::<RotateBody>(&body)
        .ok()
        .and_then(|b| b.scope)
        .unwrap_or(Scope::Trade);
    let rotated = (|| -> Result<(), String> {
        // The file and the token in force change in one critical section (config lock, then the
        // token's): two rotations at once cannot leave the file and KERF disagreeing.
        let cfg = state.cfg.read().map_err(|_| "config lock poisoned")?;
        let slot = match scope {
            Scope::Trade => &state.ext.token,
            Scope::Read => &state.ext.read_token,
        };
        let mut slot = slot.write().map_err(|_| "token lock poisoned")?;
        let token = match scope {
            Scope::Trade => cfg.rotate_ext_token(),
            Scope::Read => cfg.rotate_ext_read_token(),
        }
        .map_err(|e| format!("{e:#}"))?;
        *slot = Some(token);
        Ok(())
    })();
    match rotated {
        Ok(()) => {
            // Streams opened with the old token end now, as its requests do.
            state.ext.revoke_streams();
            ui_ok(status_of(&state))
        }
        Err(error) => ui_bad(error),
    }
}

/// A new webhook secret; requests signed with the old one are refused at once.
async fn ui_rotate_hook(State(state): State<Shared>) -> Response {
    let rotated = (|| -> Result<(), String> {
        let cfg = state.cfg.read().map_err(|_| "config lock poisoned")?;
        let mut slot = state
            .ext
            .hook
            .secret
            .write()
            .map_err(|_| "secret lock poisoned")?;
        *slot = Some(cfg.rotate_hook_secret().map_err(|e| format!("{e:#}"))?);
        Ok(())
    })();
    match rotated {
        Ok(()) => ui_ok(status_of(&state)),
        Err(error) => ui_bad(error),
    }
}

/// Re-reads the `extensions/` folders and hands the result to the core.
pub async fn reload(state: &Shared) -> Result<Value, String> {
    let set = {
        let cfg = state.cfg.read().map_err(|_| "config lock poisoned")?;
        Arc::new(ExtensionSet::load(
            &default_dirs(&cfg.path),
            &cfg.extensions.disabled,
        ))
    };
    if let Ok(mut slot) = state.ext.set.write() {
        *slot = set.clone();
    }
    state
        .core
        .read()
        .await
        .request(ApiRequest::SetExtensions(set))
        .await?;
    Ok(status_of(state))
}

async fn ui_reload(State(state): State<Shared>) -> Response {
    match reload(&state).await {
        Ok(status) => ui_ok(status),
        Err(error) => ui_bad(error),
    }
}

#[derive(Deserialize)]
struct ModuleBody {
    id: String,
    on: bool,
}

async fn ui_module(State(state): State<Shared>, Json(body): Json<ModuleBody>) -> Response {
    let saved = (|| -> Result<(), String> {
        let mut cfg = state.cfg.write().map_err(|_| "config lock poisoned")?;
        cfg.extensions.disabled.retain(|id| id != &body.id);
        if !body.on {
            cfg.extensions.disabled.push(body.id.clone());
        }
        cfg.save().map_err(|e| format!("{e:#}"))
    })();
    if let Err(error) = saved {
        return ui_bad(error);
    }
    match reload(&state).await {
        Ok(status) => ui_ok(status),
        Err(error) => ui_bad(error),
    }
}

/// One request through the desk's full router (Host check, gate, handler), inside this process and
/// without opening a socket.
async fn internal_request(
    state: &Shared,
    method: Method,
    path: &str,
    headers: &[(&str, String)],
    body: &str,
) -> (u16, Value) {
    use tower::ServiceExt;
    let mut builder = axum::http::Request::builder()
        .method(method)
        .uri(path)
        .header(HOST, state.addr.to_string())
        .header(SOURCE_HEADER, "self-test");
    for (name, value) in headers {
        builder = builder.header(*name, value.as_str());
    }
    let Ok(request) = builder.body(Body::from(body.to_string())) else {
        return (0, Value::Null);
    };
    match crate::api::router(state.clone()).oneshot(request).await {
        Ok(response) => {
            let status = response.status().as_u16();
            let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
                .await
                .unwrap_or_default();
            (
                status,
                serde_json::from_slice(&bytes).unwrap_or(Value::Null),
            )
        }
        Err(_) => (0, Value::Null),
    }
}

/// Setup -> Test API Connection: the gateway, both tokens, the scopes and the browser lock,
/// checked through the real request path; plus stream clients and loaded modules.
async fn ui_self_test(State(state): State<Shared>) -> Response {
    let started = Instant::now();
    let enabled = state
        .cfg
        .read()
        .map(|c| state.ext.enabled(&c))
        .unwrap_or_default();
    let bind = state.addr.to_string();
    let read = state.ext.read_token.read().ok().and_then(|t| t.clone());
    let trade = state.ext.token.read().ok().and_then(|t| t.clone());
    let modules = state.ext.set.read().map(|s| s.view()).unwrap_or_default();
    let module_list = modules["modules"].as_array().cloned().unwrap_or_default();
    let summary = json!({
        "loaded": module_list.len(),
        "enabled": module_list.iter().filter(|m| m["enabled"] == true && m["error"].is_null()).count(),
        "errors": module_list.iter().filter(|m| !m["error"].is_null()).count(),
    });
    let clients = state.ext.clients.load(Ordering::Relaxed);
    if !enabled {
        return ui_ok(json!({
            "ok": false, "status": "OFF", "listening": bind, "clients": clients, "modules": summary,
            "checks": [{ "name": "Gateway", "ok": false, "detail": "the API is off - switch it on above" }],
        }));
    }
    let bearer = |token: &Option<String>| {
        vec![(
            AUTHORIZATION.as_str(),
            format!("Bearer {}", token.clone().unwrap_or_default()),
        )]
    };
    let mut checks = Vec::new();
    let mut check = |name: &str, passed: bool, detail: String| {
        checks.push(json!({ "name": name, "ok": passed, "detail": detail }))
    };
    if read.is_none() {
        check(
            "Read-Only token",
            false,
            "no Read-Only token yet - press Rotate next to it to create one".into(),
        );
    }
    if trade.is_none() {
        check(
            "Trade token",
            false,
            "no Trade token yet - press Rotate next to it to create one".into(),
        );
    }

    let (status, body) = internal_request(
        &state,
        Method::GET,
        "/api/ext/v1/capabilities",
        &bearer(&read),
        "",
    )
    .await;
    let schema_ok = body["data"]["schema"] == SCHEMA;
    check(
        "Gateway + capabilities",
        status == 200 && schema_ok,
        format!(
            "GET /capabilities with the Read-Only token -> {status} {}",
            if schema_ok {
                format!(
                    "{SCHEMA} v{}",
                    body["data"]["version"].as_str().unwrap_or("?")
                )
            } else {
                body["error"]["code"].as_str().unwrap_or("").to_string()
            }
        ),
    );
    let (status, _) =
        internal_request(&state, Method::GET, "/api/ext/v1/state", &bearer(&read), "").await;
    check(
        "Read-Only token reads",
        status == 200,
        format!("GET /state -> {status}"),
    );
    let (status, body) = internal_request(
        &state,
        Method::POST,
        "/api/ext/v1/signals",
        &bearer(&read),
        r#"{"signal_id":"self-test","action":"cancel_all"}"#,
    )
    .await;
    let code = body["error"]["code"].as_str().unwrap_or("").to_string();
    check(
        "Read-Only token cannot trade",
        status == 403 && code == "insufficient_scope",
        format!("POST /signals with the Read-Only token -> {status} {code}"),
    );
    let (status, body) = internal_request(
        &state,
        Method::GET,
        "/api/ext/v1/capabilities",
        &bearer(&trade),
        "",
    )
    .await;
    check(
        "Trade token",
        status == 200 && body["data"]["scope"] == "trade",
        format!(
            "GET /capabilities with the Trade token -> {status} (scope {})",
            body["data"]["scope"].as_str().unwrap_or("?")
        ),
    );
    let (status, _) =
        internal_request(&state, Method::GET, "/api/ext/v1/capabilities", &[], "").await;
    check(
        "No token -> 401",
        status == 401,
        format!("GET /capabilities without a token -> {status}"),
    );
    let (status, _) = internal_request(
        &state,
        Method::GET,
        "/api/ext/v1/capabilities",
        &[(ORIGIN.as_str(), format!("http://{bind}"))],
        "",
    )
    .await;
    check(
        "Browser pages locked out",
        status == 403,
        format!("GET /capabilities with an Origin header -> {status}"),
    );
    let all_ok = checks.iter().all(|c| c["ok"] == true);
    ui_ok(json!({
        "ok": all_ok,
        "status": "LISTENING",
        "listening": bind,
        "base_url": format!("http://{bind}/api/ext/v1"),
        "clients": clients,
        "modules": summary,
        "checks": checks,
        "duration_ms": started.elapsed().as_secs_f64() * 1000.0,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api;
    use crate::config::DEFAULT_CONFIG_FILE;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const READ: &str = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
    const AUTH: (&str, &str) = (
        "Authorization",
        "Bearer 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    );
    const AUTH_READ: (&str, &str) = (
        "Authorization",
        "Bearer fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
    );
    const UPGRADE: [(&str, &str); 4] = [
        ("Upgrade", "websocket"),
        ("Connection", "Upgrade"),
        ("Sec-WebSocket-Version", "13"),
        ("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ=="),
    ];

    async fn serve_with(
        enabled: bool,
        max_order_usd: f64,
        allowed: &[&str],
    ) -> (Shared, std::net::SocketAddr, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "kerf-ext-api-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cfg = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        cfg.extensions.enabled = enabled;
        cfg.extensions.max_order_usd = max_order_usd;
        cfg.extensions.allowed_coins = allowed.iter().map(|c| c.to_string()).collect();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let state = api::offline_state(cfg, addr);
        *state.ext.token.write().unwrap() = Some(TOKEN.to_string());
        *state.ext.read_token.write().unwrap() = Some(READ.to_string());
        let router = api::router(state.clone());
        tokio::spawn(async move { axum::serve(listener, router).await });
        (state, addr, dir)
    }

    async fn serve(
        enabled: bool,
        max_order_usd: f64,
    ) -> (Shared, std::net::SocketAddr, std::path::PathBuf) {
        serve_with(enabled, max_order_usd, &[]).await
    }

    /// Strict Zero-Overfill is a field of `tasks/maker` and of a maker signal (both refuse an
    /// unknown field); left out, it is off.
    #[test]
    fn maker_task_and_signal_take_zero_overfill() {
        let task: MakerTask =
            serde_json::from_str(r#"{"coin":"BTC","side":"buy","usd":20,"zero_overfill":true}"#)
                .unwrap();
        assert!(task.zero_overfill);
        let task: MakerTask =
            serde_json::from_str(r#"{"coin":"BTC","side":"buy","usd":20}"#).unwrap();
        assert!(!task.zero_overfill);
        let signal: Signal = serde_json::from_str(r#"{"signal_id":"s-1","action":"maker_buy","coin":"BTC","size_usd":20,"zero_overfill":true}"#).unwrap();
        assert_eq!(signal.zero_overfill, Some(true));
        assert!(signal.validate().is_ok());
    }

    #[test]
    fn task_and_signal_carry_a_ladder() {
        let task: MakerTask = serde_json::from_str(
            r#"{"coin":"BTC","side":"buy","usd":200,"exchange_stop":{"stop_pct":1.5,"tp_ladder":[{"pct":1,"share_pct":50},{"px":70000,"share_pct":50}]}}"#,
        )
        .unwrap();
        let stop = task.exchange_stop.unwrap();
        assert_eq!(
            stop.tp_ladder,
            [
                hl_engines::tp_ladder::TpRung::at_pct(1.0, 50.0),
                hl_engines::tp_ladder::TpRung::at_px(70_000.0, 50.0)
            ]
        );
        // the fields an older script sends mean what they always did
        let old: MakerTask = serde_json::from_str(
            r#"{"coin":"BTC","side":"buy","usd":200,"exchange_stop":{"stop_pct":1.5,"tp_pct":3}}"#,
        )
        .unwrap();
        let old = old.exchange_stop.unwrap();
        assert_eq!((old.tp_pct, old.tp_ladder.len()), (Some(3.0), 0));
        let signal = |extra: &str| -> Signal {
            serde_json::from_str(&format!(
                r#"{{"signal_id":"s-2","action":"maker_buy","coin":"BTC","size_usd":200{extra}}}"#
            ))
            .unwrap()
        };
        let rungs = r#","tp_ladder":[{"pct":1,"share_pct":50},{"pct":2,"share_pct":50}]"#;
        let laddered = signal(&format!(r#","sl_pct":1.5{rungs}"#));
        assert!(laddered.validate().is_ok());
        assert_eq!(laddered.exchange_stop().unwrap().tp_ladder.len(), 2);
        assert!(signal(rungs).validate().is_err(), "needs sl_pct");
        assert!(signal(&format!(r#","sl_pct":1.5,"tp_pct":2{rungs}"#))
            .validate()
            .is_err());
        let ladder: Signal = serde_json::from_str(&format!(
            r#"{{"signal_id":"s-3","action":"ladder","side":"buy","coin":"BTC","size_usd":200,"sl_pct":1.5{rungs}}}"#
        ))
        .unwrap();
        assert!(
            ladder.validate().is_err(),
            "a grid ladder has take-profits of its own"
        );
    }

    /// A raw HTTP/1.1 request; returns the status code, the headers and the body.
    async fn http_full(
        addr: std::net::SocketAddr,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: Option<&str>,
    ) -> (u16, String, String) {
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let mut request =
            format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n");
        for (name, value) in headers {
            request.push_str(&format!("{name}: {value}\r\n"));
        }
        if let Some(body) = body {
            request.push_str(&format!(
                "Content-Type: application/json\r\nContent-Length: {}\r\n",
                body.len()
            ));
        }
        request.push_str("\r\n");
        request.push_str(body.unwrap_or_default());
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = Vec::new();
        let _ = tokio::time::timeout(
            crate::test_timing::fuse_secs(10),
            stream.read_to_end(&mut response),
        )
        .await;
        let text = String::from_utf8_lossy(&response).to_string();
        let status = text
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let (head, body) = text
            .split_once("\r\n\r\n")
            .map(|(h, b)| (h.to_string(), b.to_string()))
            .unwrap_or_default();
        (status, head, body)
    }

    async fn http(
        addr: std::net::SocketAddr,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: Option<&str>,
    ) -> (u16, String) {
        let (status, _, body) = http_full(addr, method, path, headers, body).await;
        (status, body)
    }

    fn code_of(body: &str) -> String {
        serde_json::from_str::<Value>(body)
            .ok()
            .and_then(|v| v["error"]["code"].as_str().map(String::from))
            .unwrap_or_default()
    }

    fn data_of(body: &str) -> Value {
        serde_json::from_str::<Value>(body)
            .map(|v| v["data"].clone())
            .unwrap_or(Value::Null)
    }

    /// Opens a WebSocket on the stream with a raw handshake; returns the socket and the status.
    async fn ws_connect(
        addr: std::net::SocketAddr,
        path: &str,
        headers: &[(&str, &str)],
    ) -> (tokio::net::TcpStream, u16) {
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let mut request = format!("GET {path} HTTP/1.1\r\nHost: {addr}\r\n");
        for (name, value) in UPGRADE.iter().chain(headers) {
            request.push_str(&format!("{name}: {value}\r\n"));
        }
        request.push_str("\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
        // Read the handshake answer (up to the blank line) byte by byte.
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            let mut byte = [0u8; 1];
            match tokio::time::timeout(crate::test_timing::fuse_secs(5), stream.read(&mut byte))
                .await
            {
                Ok(Ok(1)) => head.push(byte[0]),
                _ => break,
            }
        }
        let status = String::from_utf8_lossy(&head)
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        (stream, status)
    }

    /// Reads one server frame (servers never mask); returns (opcode, payload).
    async fn ws_frame(stream: &mut tokio::net::TcpStream) -> Option<(u8, Vec<u8>)> {
        ws_frame_within(stream, crate::test_timing::fuse_secs(10)).await
    }

    /// `ws_frame`, waiting up to `limit` for the frame to start.
    async fn ws_frame_within(
        stream: &mut tokio::net::TcpStream,
        limit: Duration,
    ) -> Option<(u8, Vec<u8>)> {
        let mut head = [0u8; 2];
        tokio::time::timeout(
            crate::test_timing::fuse(limit),
            stream.read_exact(&mut head),
        )
        .await
        .ok()?
        .ok()?;
        let opcode = head[0] & 0x0f;
        let mut len = (head[1] & 0x7f) as u64;
        if len == 126 {
            let mut ext = [0u8; 2];
            stream.read_exact(&mut ext).await.ok()?;
            len = u16::from_be_bytes(ext) as u64;
        } else if len == 127 {
            let mut ext = [0u8; 8];
            stream.read_exact(&mut ext).await.ok()?;
            len = u64::from_be_bytes(ext);
        }
        let mut payload = vec![0u8; len as usize];
        stream.read_exact(&mut payload).await.ok()?;
        Some((opcode, payload))
    }

    /// The next text frame's JSON (skipping pings).
    async fn ws_json(stream: &mut tokio::net::TcpStream) -> Option<Value> {
        ws_json_within(stream, Duration::from_secs(10)).await
    }

    /// `ws_json`, waiting up to `limit` for each frame.
    async fn ws_json_within(stream: &mut tokio::net::TcpStream, limit: Duration) -> Option<Value> {
        loop {
            let (opcode, payload) = ws_frame_within(stream, limit).await?;
            match opcode {
                0x1 => return serde_json::from_slice(&payload).ok(),
                0x8 => return None,
                _ => continue,
            }
        }
    }

    /// Whether `done` comes true within `limit` (checked every 10 ms).
    async fn eventually(limit: Duration, mut done: impl FnMut() -> bool) -> bool {
        let deadline = tokio::time::Instant::now() + crate::test_timing::fuse(limit);
        while !done() {
            if tokio::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        true
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn api_guardrails_disabled_unauth_browser() {
        let (_, addr, dir) = serve(false, 5_000.0).await;
        let (status, body) = http(addr, "GET", "/api/ext/v1/capabilities", &[AUTH], None).await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (404, "disabled"),
            "{body}"
        );
        let _ = std::fs::remove_dir_all(dir);

        let (state, addr, dir) = serve(true, 5_000.0).await;
        // No token, a wrong token, a token in the wrong form: 401, with the structured error.
        for headers in [
            vec![],
            vec![("Authorization", "Bearer wrong")],
            vec![("Authorization", TOKEN)],
        ] {
            let (status, body) = http(addr, "GET", "/api/ext/v1/state", &headers, None).await;
            assert_eq!(status, 401, "{headers:?}: {body}");
            let error = &serde_json::from_str::<Value>(&body).unwrap()["error"];
            assert_eq!(error["code"], "unauthorized");
            assert!(
                error["message"].is_string()
                    && error["hint"].as_str().unwrap_or("").contains("Setup"),
                "{body}"
            );
        }
        // Any browser request is refused, even from the desk's own origin and even with the
        // token: Origin or Sec-Fetch-* means a web page.
        let own_origin = format!("http://{addr}");
        for header in [
            ("Origin", own_origin.as_str()),
            ("Sec-Fetch-Site", "same-origin"),
            ("Sec-Fetch-Mode", "cors"),
        ] {
            let (status, body) = http(
                addr,
                "GET",
                "/api/ext/v1/capabilities",
                &[AUTH, header],
                None,
            )
            .await;
            assert_eq!(
                (status, code_of(&body).as_str()),
                (403, "browser_refused"),
                "{header:?}: {body}"
            );
        }
        // A non-local origin ("null" from a sandboxed page or a file) is stopped one layer
        // earlier, by the desk's own local-only check: 403 as well, before the gate runs.
        let (status, body) = http(
            addr,
            "GET",
            "/api/ext/v1/capabilities",
            &[AUTH, ("Origin", "null")],
            None,
        )
        .await;
        assert_eq!(status, 403, "{body}");
        let (status, _) = http(
            addr,
            "POST",
            "/api/ext/v1/emergency/flatten-all",
            &[AUTH, ("Origin", "https://evil.example")],
            None,
        )
        .await;
        assert_eq!(status, 403);
        let (_, status) = ws_connect(addr, "/api/ext/v1/stream", &[]).await;
        assert_eq!(status, 401, "no token, no stream");
        let (status, body) = http(addr, "GET", "/api/ext/v1/capabilities", &[AUTH], None).await;
        assert_eq!(status, 200, "{body}");
        assert!(
            body.contains(SCHEMA) && body.contains("\"max_order_usd\":5000"),
            "{body}"
        );
        let (status, body) = http(addr, "GET", "/api/ext/v1/nothing-here", &[AUTH], None).await;
        assert_eq!((status, code_of(&body).as_str()), (404, "not_found"));
        let activity = state.ext.activity();
        assert!(activity.iter().any(|a| a.status == 401
            && a.reason
                .as_deref()
                .is_some_and(|r| r.starts_with("unauthorized"))));
        assert!(activity.iter().any(|a| a.status == 403
            && a.reason
                .as_deref()
                .is_some_and(|r| r.starts_with("browser_refused"))));
        assert!(activity.len() <= ACTIVITY_KEEP);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn scoped_tokens_read_only_never_trades() {
        let (_, addr, dir) = serve(true, 5_000.0).await;
        for path in [
            "/api/ext/v1/capabilities",
            "/api/ext/v1/radar",
            "/api/ext/v1/state",
            "/api/ext/v1/scorecard",
            "/api/ext/v1/markets",
            "/api/ext/v1/markets?coin=xyz:SOAK1",
        ] {
            let (status, body) = http(addr, "GET", path, &[AUTH_READ], None).await;
            assert_eq!(status, 200, "{path}: {body}");
        }
        let (_, body) = http(addr, "GET", "/api/ext/v1/capabilities", &[AUTH_READ], None).await;
        assert_eq!(data_of(&body)["scope"], "read");
        let (_, body) = http(
            addr,
            "GET",
            "/api/ext/v1/markets?coin=xyz:SOAK1",
            &[AUTH_READ],
            None,
        )
        .await;
        let market = &data_of(&body)["markets"][0];
        assert_eq!(market["coin"], "xyz:SOAK1");
        assert!(
            market["tick_size"].is_string()
                && market["lot_size"] == "0.01"
                && market["growth_mode"] == true,
            "{market}"
        );
        assert!(
            market["iso_adl"].is_boolean() && market["fees_bps"]["builder"].is_number(),
            "{market}"
        );
        let (status, body) = http(
            addr,
            "GET",
            "/api/ext/v1/markets?coin=NOPE",
            &[AUTH_READ],
            None,
        )
        .await;
        assert_eq!((status, code_of(&body).as_str()), (404, "unknown_market"));
        let (_, body) = http(addr, "GET", "/api/ext/v1/scorecard", &[AUTH_READ], None).await;
        assert!(data_of(&body)["scorecard"]["net_usd"].is_number(), "{body}");
        let (mut socket, status) = ws_connect(addr, "/api/ext/v1/stream", &[AUTH_READ]).await;
        assert_eq!(status, 101, "the Read-Only token may stream");
        let hello = ws_json(&mut socket).await.expect("hello");
        assert_eq!(hello["type"], "hello");
        assert_eq!(hello["heartbeat_ms"], HEARTBEAT_MS);

        let posts: [(&str, &str); 8] = [
            (
                "/api/ext/v1/signals",
                r#"{"signal_id":"r-1","action":"maker_buy","coin":"xyz:SOAK1","size_usd":20}"#,
            ),
            (
                "/api/ext/v1/tasks/maker",
                r#"{"coin":"xyz:SOAK1","side":"buy","usd":20}"#,
            ),
            (
                "/api/ext/v1/tasks/twap",
                r#"{"coin":"xyz:SOAK1","side":"buy","usd":20,"duration_min":5}"#,
            ),
            ("/api/ext/v1/tasks/ladder", "{}"),
            ("/api/ext/v1/tasks/pair", "{}"),
            ("/api/ext/v1/tasks/guard", r#"{"coin":"xyz:SOAK1"}"#),
            ("/api/ext/v1/emergency/cancel-all", ""),
            ("/api/ext/v1/emergency/flatten-all", ""),
        ];
        for (path, body) in posts {
            let (status, answer) = http(addr, "POST", path, &[AUTH_READ], Some(body)).await;
            assert_eq!(
                (status, code_of(&answer).as_str()),
                (403, "insufficient_scope"),
                "{path}: {answer}"
            );
        }
        let (_, body) = http(addr, "GET", "/api/ext/v1/state", &[AUTH_READ], None).await;
        assert_eq!(data_of(&body)["orders_certified"], 0, "nothing was placed");
        assert_eq!(
            data_of(&body)["tasks"]["smart_maker"]
                .as_array()
                .map(Vec::len),
            Some(0)
        );

        let (status, body) = http(addr, "GET", "/api/ext/v1/capabilities", &[AUTH], None).await;
        assert_eq!(
            (status, data_of(&body)["scope"].as_str()),
            (200, Some("trade"))
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn signal_idempotency_one_task_per_id() {
        let (state, addr, dir) = serve(true, 5_000.0).await;
        let signal = r#"{"signal_id":"tv-BTC-1","action":"maker_buy","coin":"xyz:SOAK1","size_usd":20,"source":"tv-strategy"}"#;
        let (status, first) =
            http(addr, "POST", "/api/ext/v1/signals", &[AUTH], Some(signal)).await;
        assert_eq!(status, 200, "{first}");
        let first = data_of(&first);
        assert_eq!(first["deduplicated"], false);
        assert_eq!(first["source"], "tv-strategy");
        let task = first["task_id"].as_u64().expect("a task id");

        // The same signal again (a retried webhook): no second task, the first answer back.
        let (status, again) =
            http(addr, "POST", "/api/ext/v1/signals", &[AUTH], Some(signal)).await;
        assert_eq!(status, 200, "{again}");
        let again = data_of(&again);
        assert_eq!(again["deduplicated"], true);
        assert_eq!(again["task_id"].as_u64(), Some(task));
        assert!(again["first_seen_ms"].as_u64().is_some());

        let other = r#"{"signal_id":"tv-BTC-1","action":"maker_sell","coin":"xyz:SOAK1","size_usd":20,"source":"tv-strategy"}"#;
        let (status, body) = http(addr, "POST", "/api/ext/v1/signals", &[AUTH], Some(other)).await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (409, "signal_id_conflict"),
            "{body}"
        );

        tokio::time::sleep(Duration::from_millis(300)).await;
        let (_, body) = http(addr, "GET", "/api/ext/v1/state", &[AUTH], None).await;
        let desk = data_of(&body);
        assert_eq!(
            desk["tasks"]["smart_maker"].as_array().map(Vec::len),
            Some(1),
            "exactly one task: {desk}"
        );
        assert!(
            desk["orders_certified"].as_u64().unwrap_or(0) >= 1,
            "through CertifiedOrderBatch: {desk}"
        );

        // A refused signal is forgotten: the same id can be sent again once the problem is fixed.
        // (A market without a position: the Smart Maker above may have filled on xyz:SOAK1.)
        let stale = r#"{"signal_id":"tv-2","action":"close_position","coin":"xyz:SOAK3"}"#;
        let (status, body) = http(addr, "POST", "/api/ext/v1/signals", &[AUTH], Some(stale)).await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (409, "refused"),
            "no position yet: {body}"
        );
        let (status, _) = http(addr, "POST", "/api/ext/v1/signals", &[AUTH], Some(stale)).await;
        assert_eq!(status, 409, "executed again (still refused), not replayed");

        let activity = state.ext.activity();
        assert!(
            activity
                .iter()
                .any(|a| a.source.as_deref() == Some("tv-strategy")
                    && a.reason
                        .as_deref()
                        .is_some_and(|r| r.starts_with("deduplicated"))),
            "{activity:?}"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn twap_task_and_signal_one_task_per_id() {
        let (_, addr, dir) = serve(true, 5_000.0).await;
        let post = |path: &'static str, body: &'static str| async move {
            tokio::time::sleep(Duration::from_millis(210)).await;
            http(addr, "POST", path, &[AUTH], Some(body)).await
        };
        let (status, body) = post("/api/ext/v1/tasks/twap", r#"{"coin":"xyz:SOAK1","side":"buy","usd":600,"duration_min":5,"mode":"catch_up","price_guard":40,"source":"bot"}"#).await;
        assert_eq!(status, 200, "{body}");
        let task = data_of(&body);
        assert!(task["id"].as_u64().is_some(), "{task}");
        assert_eq!(
            (
                task["slices"].as_u64(),
                task["slice_interval_ms"].as_u64(),
                task["venues"][0].as_str()
            ),
            (Some(20), Some(15_000), Some("xyz:SOAK1"))
        );

        // the signal twice (a retried webhook): one TWAP
        let signal = r#"{"signal_id":"twap-1","action":"passive_twap","coin":"xyz:SOAK3","side":"sell","size_usd":300,"duration_min":10,"sl_pct":2}"#;
        let (status, first) = post("/api/ext/v1/signals", signal).await;
        assert_eq!(status, 200, "{first}");
        let first = data_of(&first);
        assert_eq!(first["deduplicated"], false);
        let (status, again) = post("/api/ext/v1/signals", signal).await;
        assert_eq!(status, 200, "{again}");
        let again = data_of(&again);
        assert_eq!(
            (again["deduplicated"].as_bool(), again["task_id"].as_u64()),
            (Some(true), first["task_id"].as_u64())
        );
        let other = r#"{"signal_id":"twap-1","action":"passive_twap","coin":"xyz:SOAK3","side":"buy","size_usd":300,"duration_min":10}"#;
        let (status, body) = post("/api/ext/v1/signals", other).await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (409, "signal_id_conflict"),
            "{body}"
        );

        tokio::time::sleep(Duration::from_millis(300)).await;
        let (_, body) = http(addr, "GET", "/api/ext/v1/state", &[AUTH], None).await;
        let desk = data_of(&body);
        assert_eq!(
            desk["tasks"]["passive_twap"].as_array().map(Vec::len),
            Some(2),
            "one per request: {desk}"
        );
        assert!(
            desk["orders_certified"].as_u64().unwrap_or(0) >= 2,
            "every slice through CertifiedOrderBatch: {desk}"
        );
        let (_, body) = http(addr, "GET", "/api/ext/v1/scorecard", &[AUTH], None).await;
        assert!(
            data_of(&body)["scorecard"]["twap_saved_usd"].is_number(),
            "{body}"
        );
        let (_, body) = http(addr, "GET", "/api/ext/v1/capabilities", &[AUTH], None).await;
        assert!(
            data_of(&body)["endpoints"]
                .as_array()
                .is_some_and(|e| e.iter().any(|x| x == "POST tasks/twap")),
            "{body}"
        );

        for (path, body, needle) in [
            (
                "/api/ext/v1/signals",
                r#"{"signal_id":"t-1","action":"passive_twap","coin":"xyz:SOAK1","side":"buy","size_usd":50}"#,
                "duration_min",
            ),
            (
                "/api/ext/v1/signals",
                r#"{"signal_id":"t-2","action":"passive_twap","coin":"xyz:SOAK1","size_usd":50,"duration_min":5}"#,
                "side",
            ),
            (
                "/api/ext/v1/signals",
                r#"{"signal_id":"t-3","action":"passive_twap","coin":"xyz:SOAK1","side":"buy","duration_min":5}"#,
                "size_usd",
            ),
            (
                "/api/ext/v1/signals",
                r#"{"signal_id":"t-4","action":"passive_twap","coin":"xyz:SOAK1","side":"buy","size_usd":50,"duration_min":5,"mode":"fast"}"#,
                "unknown variant",
            ),
            (
                "/api/ext/v1/signals",
                r#"{"signal_id":"t-5","action":"passive_twap","coin":"xyz:SOAK1","side":"buy","size_usd":50,"duration_min":-5}"#,
                "positive",
            ),
            (
                "/api/ext/v1/tasks/twap",
                r#"{"coin":"xyz:SOAK1","side":"buy","usd":50}"#,
                "duration_min",
            ),
            (
                "/api/ext/v1/tasks/twap",
                r#"{"coin":"xyz:SOAK1","side":"buy","usd":50,"duration_min":5,"minutes":5}"#,
                "unknown field",
            ),
            (
                "/api/ext/v1/tasks/twap",
                r#"{"coin":"xyz:SOAK1","side":"buy","usd":50,"duration_min":5,"price_guard":0}"#,
                "positive",
            ),
            (
                "/api/ext/v1/tasks/twap",
                r#"{"coin":"xyz:SOAK1","side":"buy","usd":-1,"duration_min":5}"#,
                "positive",
            ),
        ] {
            let (status, answer) = post(path, body).await;
            assert_eq!(
                (status, code_of(&answer).as_str()),
                (400, "bad_request"),
                "{body}: {answer}"
            );
            assert!(answer.contains(needle), "{body}: {answer}");
        }
        // what the desk itself refuses comes back as a refusal, not as a server error
        let (status, body) = post(
            "/api/ext/v1/tasks/twap",
            r#"{"coin":"xyz:SOAK1","side":"buy","usd":50,"duration_min":0.5}"#,
        )
        .await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (409, "refused"),
            "{body}"
        );
        assert!(body.contains("1 minute"), "{body}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn api_guardrails_caps_and_validation() {
        let (_, addr, dir) = serve_with(true, 50.0, &["xyz:SOAK1"]).await;
        let (_, before) = http(addr, "GET", "/api/ext/v1/state", &[AUTH], None).await;
        assert_eq!(data_of(&before)["orders_certified"], 0);
        // Trading requests are paced below the trade bucket (5 a second) until the burst at the end.
        let post = |path: &'static str, body: &'static str| async move {
            tokio::time::sleep(Duration::from_millis(210)).await;
            http(addr, "POST", path, &[AUTH], Some(body)).await
        };

        let (status, body) = post(
            "/api/ext/v1/tasks/maker",
            r#"{"coin": "xyz:SOAK1", "side": "buy", "usd": 100}"#,
        )
        .await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (403, "extension_cap"),
            "{body}"
        );
        assert!(body.contains("$50.00"), "{body}");
        let (status, body) = post(
            "/api/ext/v1/signals",
            r#"{"signal_id":"cap-1","action":"maker_buy","coin":"xyz:SOAK1","size_usd":75}"#,
        )
        .await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (403, "extension_cap"),
            "{body}"
        );
        // a TWAP is capped by its whole size, not by a slice
        let (status, body) = post(
            "/api/ext/v1/tasks/twap",
            r#"{"coin": "xyz:SOAK1", "side": "buy", "usd": 600, "duration_min": 60}"#,
        )
        .await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (403, "extension_cap"),
            "{body}"
        );
        let (status, body) = post("/api/ext/v1/signals", r#"{"signal_id":"cap-2","action":"passive_twap","coin":"xyz:SOAK1","side":"buy","size_usd":75,"duration_min":5}"#).await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (403, "extension_cap"),
            "{body}"
        );
        let (status, body) = post(
            "/api/ext/v1/tasks/twap",
            r#"{"coin": "SOAK0", "side": "buy", "usd": 20, "duration_min": 5}"#,
        )
        .await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (403, "coin_not_allowed"),
            "{body}"
        );
        // a split could trade a deployer the list does not name
        let (status, body) = post(
            "/api/ext/v1/tasks/twap",
            r#"{"coin": "xyz:SOAK1", "side": "buy", "usd": 40, "duration_min": 5, "split": true}"#,
        )
        .await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (403, "coin_not_allowed"),
            "{body}"
        );
        assert!(body.contains("split"), "{body}");
        let (status, body) = post("/api/ext/v1/tasks/ladder", r#"{"coin": "xyz:SOAK1", "is_buy": true, "total_usd": 400, "orders": 4, "start_bps": 10, "end_bps": 80, "profile": "flat"}"#).await;
        assert_eq!(status, 403, "{body}");
        let (status, body) = post(
            "/api/ext/v1/signals",
            r#"{"signal_id":"coin-1","action":"maker_buy","coin":"xyz:SOAK3","size_usd":20}"#,
        )
        .await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (403, "coin_not_allowed"),
            "{body}"
        );
        let (status, body) = post(
            "/api/ext/v1/tasks/maker",
            r#"{"coin": "SOAK0", "side": "buy", "usd": 20}"#,
        )
        .await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (403, "coin_not_allowed"),
            "{body}"
        );

        for (body, needle) in [
            ("{not json", "not valid JSON"),
            (
                r#"{"signal_id":"v-1","action":"buy_everything","coin":"xyz:SOAK1"}"#,
                "unknown variant",
            ),
            (
                r#"{"signal_id":"v-2","action":"maker_buy","size_usd":20}"#,
                "needs a coin",
            ),
            (
                r#"{"signal_id":"v-3","action":"maker_buy","coin":"xyz:SOAK1"}"#,
                "size_usd",
            ),
            (
                r#"{"signal_id":"v-4","action":"maker_buy","coin":"xyz:SOAK1","max_risk_usd":5}"#,
                "needs sl_pct",
            ),
            (
                r#"{"signal_id":"v-5","action":"maker_buy","coin":"xyz:SOAK1","size_usd":-3}"#,
                "positive",
            ),
            (
                r#"{"signal_id":"v-6","action":"maker_buy","coin":"xyz:SOAK1","size_usd":20,"sizeusd":1}"#,
                "unknown field",
            ),
            (r#"{"signal_id":"","action":"cancel_all"}"#, "signal_id"),
        ] {
            let (status, answer) = post("/api/ext/v1/signals", body).await;
            assert_eq!(
                (status, code_of(&answer).as_str()),
                (400, "bad_request"),
                "{body}: {answer}"
            );
            assert!(answer.contains(needle), "{body}: {answer}");
        }
        // The allowed list is checked before the desk is even asked.
        let (status, body) = post(
            "/api/ext/v1/tasks/maker",
            r#"{"coin": "xyz:NOPE", "side": "buy", "usd": 20}"#,
        )
        .await;
        assert_eq!(status, 403, "not in the allowed list comes first: {body}");

        // Within the cap and the list: through the desk's own path (CertifiedOrderBatch, rate guard).
        let (status, body) = post("/api/ext/v1/signals", r#"{"signal_id":"ok-1","action":"maker_buy","coin":"xyz:SOAK1","size_usd":20,"sl_pct":2,"source":"bot"}"#).await;
        assert_eq!(status, 200, "{body}");
        let mut after = Value::Null;
        for _ in 0..40 {
            tokio::time::sleep(Duration::from_millis(60)).await;
            let (_, body) = http(addr, "GET", "/api/ext/v1/state", &[AUTH], None).await;
            after = data_of(&body);
            if after["orders"].as_array().is_some_and(|o| !o.is_empty()) {
                break;
            }
        }
        assert_eq!(
            after["orders"].as_array().map(Vec::len),
            Some(1),
            "one resting order: {after}"
        );
        let certified = after["orders_certified"].as_u64().unwrap_or(0);
        assert!(
            certified >= 1 && after["rate_guard"]["sent"].as_u64().unwrap_or(0) >= certified,
            "{after}"
        );
        assert!(after["orders"][0]["owner"]
            .as_str()
            .unwrap_or_default()
            .starts_with("engine#"));

        // A runaway script: the trade bucket answers 429 with Retry-After, emergency commands
        // included (a loop of them is still a loop).
        let mut limited = None;
        for _ in 0..30 {
            let (status, head, body) = http_full(
                addr,
                "POST",
                "/api/ext/v1/emergency/cancel-all",
                &[AUTH],
                None,
            )
            .await;
            if status == 429 {
                limited = Some((head, body));
                break;
            }
        }
        let (head, body) = limited.expect("the bucket ran out");
        assert_eq!(code_of(&body), "rate_limited");
        assert!(head.to_ascii_lowercase().contains("retry-after:"), "{head}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn api_guardrails_slow_stream_client() {
        // Waits that only run out when something is wrong; a loaded machine is merely slow.
        const PATIENCE: Duration = Duration::from_secs(60);
        let (state, addr, dir) = serve(true, 5_000.0).await;
        let (_, status) = ws_connect(
            addr,
            "/api/ext/v1/stream?topics=fill,nonsense",
            &[AUTH_READ],
        )
        .await;
        assert_eq!(status, 400);
        let (mut markouts, status) =
            ws_connect(addr, "/api/ext/v1/stream?topics=markout", &[AUTH_READ]).await;
        assert_eq!(status, 101);
        assert_eq!(
            ws_json_within(&mut markouts, PATIENCE).await.unwrap()["topics"],
            json!(["markout"])
        );
        let (mut slow, status) = ws_connect(addr, "/api/ext/v1/stream", &[AUTH_READ]).await;
        assert_eq!(status, 101);
        // its hello comes once it follows the feed: from here on every event is queued for it
        assert_eq!(
            ws_json_within(&mut slow, PATIENCE).await.unwrap()["type"],
            "hello"
        );
        assert!(eventually(PATIENCE, || state.ext.clients.load(Ordering::Relaxed) == 2).await);

        // A burst far beyond what the slow client's socket can buffer, all of it sent before that
        // client reads anything. The events are built first, so the burst takes milliseconds
        // however loaded the machine (the server drops a client that cannot take a message for
        // SEND_TIMEOUT_MS, which would end the stream before it could be told it lagged).
        let filler = "x".repeat(400);
        let event = |kind: &str| {
            Arc::<str>::from(
                json!({ "type": kind, "t_ms": 1, "data": { "pad": filler } }).to_string(),
            )
        };
        let (fill, markout) = (event("fill"), event("markout"));
        for i in 0..60_000u64 {
            let _ = state.ext.tx.send(if i % 1000 == 0 {
                markout.clone()
            } else {
                fill.clone()
            });
            if i % 5_000 == 0 {
                tokio::task::yield_now().await;
            }
        }
        // Memory stays bounded: the broadcast ring never holds more than its capacity.
        assert!(state.ext.tx.len() <= 1_024, "{}", state.ext.tx.len());
        // The slow client starts reading now: after what its socket had buffered it is told that
        // events were skipped. It reads on its own while the checks below run.
        let reader = tokio::spawn(async move {
            for _ in 0..200_000 {
                match ws_json_within(&mut slow, PATIENCE).await {
                    Some(message) if message["type"] == "lagged" => {
                        return (slow, message["skipped"].as_u64())
                    }
                    Some(_) => continue,
                    None => break,
                }
            }
            (slow, None)
        });
        // Nobody else stalls meanwhile.
        let (status, _) = http(addr, "GET", "/api/ext/v1/state", &[AUTH_READ], None).await;
        assert_eq!(status, 200);
        let first = loop {
            match ws_json_within(&mut markouts, PATIENCE).await {
                Some(message) if message["type"] == "heartbeat" => continue,
                other => break other.expect("a markout"),
            }
        };
        assert!(
            first["type"] == "markout" || first["type"] == "lagged",
            "{first}"
        );
        let (slow, skipped) = reader.await.unwrap();
        assert!(
            skipped.is_some_and(|n| n > 0),
            "the slow client is told it lagged: {skipped:?}"
        );
        let mask = [1u8, 2, 3, 4];
        let ping: Vec<u8> = b"ping"
            .iter()
            .enumerate()
            .map(|(i, b)| b ^ mask[i % 4])
            .collect();
        let mut frame = vec![0x81, 0x80 | 4];
        frame.extend_from_slice(&mask);
        frame.extend_from_slice(&ping);
        markouts.write_all(&frame).await.unwrap();
        let mut pong = false;
        for _ in 0..200 {
            match ws_json_within(&mut markouts, PATIENCE).await {
                Some(message) if message["type"] == "pong" => {
                    pong = true;
                    break;
                }
                Some(_) => continue,
                None => break,
            }
        }
        assert!(pong, "ping -> pong");
        drop(slow);
        drop(markouts);
        assert!(
            eventually(PATIENCE, || state.ext.clients.load(Ordering::Relaxed) == 0).await,
            "closed connections are released"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    // Hostile clients: a web page, DNS rebinding, a bad local script. Each attempt must fail
    // closed and the desk must keep answering.

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn pentest_rebinding_csrf_and_token_tricks() {
        let (_, addr, dir) = serve(true, 5_000.0).await;
        // DNS rebinding: a page on evil.com that resolves to 127.0.0.1 still sends its own Host.
        for host in [
            "evil.com",
            "127.0.0.1.evil.com:8787",
            "localhost.evil.com",
            "[::2]:8787",
        ] {
            for path in ["/api/ext/v1/capabilities", "/api/health", "/ws"] {
                let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
                let request = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {TOKEN}\r\nConnection: close\r\n\r\n");
                stream.write_all(request.as_bytes()).await.unwrap();
                let mut answer = Vec::new();
                let _ = tokio::time::timeout(
                    crate::test_timing::fuse_secs(5),
                    stream.read_to_end(&mut answer),
                )
                .await;
                let text = String::from_utf8_lossy(&answer);
                assert!(
                    text.starts_with("HTTP/1.1 403"),
                    "Host {host} {path}: {}",
                    text.lines().next().unwrap_or("")
                );
            }
        }
        for origin in [
            "https://evil.com",
            "null",
            "http://127.0.0.1.evil.com",
            "file://",
        ] {
            let (status, _) = http(
                addr,
                "POST",
                "/api/flatten-all",
                &[("Origin", origin)],
                Some("{}"),
            )
            .await;
            assert_eq!(status, 403, "desk endpoint with Origin {origin}");
            let (status, _) = http(
                addr,
                "POST",
                "/api/ext/v1/emergency/flatten-all",
                &[AUTH, ("Origin", origin)],
                None,
            )
            .await;
            assert_eq!(status, 403, "ext endpoint with Origin {origin}");
        }
        // Token tricks: only the exact token (scheme case-insensitive) gets in.
        let prefix = format!("Bearer {}", &TOKEN[..63]);
        let longer = format!("Bearer {TOKEN}0");
        let read_as_trade = format!("Bearer {READ}");
        for (value, expected) in [
            (prefix.as_str(), 401),
            (longer.as_str(), 401),
            ("Basic MDEyMzQ1Njc4OWFiY2RlZg==", 401),
            ("Bearer", 401),
            ("Bearer ", 401),
            (TOKEN, 401),
        ] {
            let (status, body) = http(
                addr,
                "GET",
                "/api/ext/v1/state",
                &[("Authorization", value)],
                None,
            )
            .await;
            assert_eq!(status, expected, "{value}: {body}");
        }
        let lower = format!("bearer {TOKEN}");
        let (status, _) = http(
            addr,
            "GET",
            "/api/ext/v1/state",
            &[("Authorization", lower.as_str())],
            None,
        )
        .await;
        assert_eq!(status, 200, "the scheme is case-insensitive");
        let (status, body) = http(
            addr,
            "POST",
            "/api/ext/v1/emergency/cancel-all",
            &[("Authorization", read_as_trade.as_str())],
            None,
        )
        .await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (403, "insufficient_scope")
        );
        // A token in the URL is never accepted (it would end up in logs and histories).
        let (status, _) = http(
            addr,
            "GET",
            &format!("/api/ext/v1/state?token={TOKEN}&access_token={TOKEN}"),
            &[],
            None,
        )
        .await;
        assert_eq!(status, 401);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn pentest_hostile_bodies_paths_and_methods() {
        let (state, addr, dir) = serve(true, 5_000.0).await;
        // A 3 MiB body: refused before it is buffered whole (413), the desk keeps going.
        let huge = format!(
            "{{\"signal_id\":\"big\",\"action\":\"cancel_all\",\"pad\":\"{}\"}}",
            "x".repeat(3 << 20)
        );
        let (status, body) = http(addr, "POST", "/api/ext/v1/signals", &[AUTH], Some(&huge)).await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (413, "payload_too_large"),
            "body limit, in the envelope too"
        );
        // HEAD is a read: the Read-Only token may use it.
        let (status, _) = http(addr, "HEAD", "/api/ext/v1/capabilities", &[AUTH_READ], None).await;
        assert_eq!(status, 200, "HEAD with the Read-Only token");
        // 10,000 levels of nesting: the parser's recursion limit refuses it (400), no stack overflow.
        let deep = format!("{}{}", "[".repeat(10_000), "]".repeat(10_000));
        let (status, body) = http(addr, "POST", "/api/ext/v1/signals", &[AUTH], Some(&deep)).await;
        assert_eq!((status, code_of(&body).as_str()), (400, "bad_request"));
        for body in [
            r#"{"signal_id":"n1","action":"maker_buy","coin":"xyz:SOAK1","size_usd":1e999}"#,
            r#"{"signal_id":7,"action":"cancel_all"}"#,
            r#"{"signal_id":"n3","action":["cancel_all"]}"#,
        ] {
            let (status, answer) =
                http(addr, "POST", "/api/ext/v1/signals", &[AUTH], Some(body)).await;
            assert_eq!(
                (status, code_of(&answer).as_str()),
                (400, "bad_request"),
                "{body}: {answer}"
            );
        }
        {
            let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
            let bad = b"{\"signal_id\":\"\xff\xfe\",\"action\":\"cancel_all\"}";
            let head = format!("POST /api/ext/v1/signals HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bad.len());
            stream.write_all(head.as_bytes()).await.unwrap();
            stream.write_all(bad).await.unwrap();
            let mut answer = Vec::new();
            let _ = tokio::time::timeout(
                crate::test_timing::fuse_secs(5),
                stream.read_to_end(&mut answer),
            )
            .await;
            assert!(
                String::from_utf8_lossy(&answer).starts_with("HTTP/1.1 400"),
                "invalid UTF-8 -> 400"
            );
        }
        // Absurd sizes pass validation but never the extension cap.
        let (status, body) = http(
            addr,
            "POST",
            "/api/ext/v1/signals",
            &[AUTH],
            Some(r#"{"signal_id":"n4","action":"maker_buy","coin":"xyz:SOAK1","size_usd":1e300}"#),
        )
        .await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (403, "extension_cap"),
            "{body}"
        );
        // Path traversal: only the embedded UI is ever served, never a file from disk (signed in
        // or not: without the session the app shell is the sign-in page).
        let cookie = state.session.cookie_header();
        for path in [
            "/../../Cargo.toml",
            "/..%2f..%2fCargo.toml",
            "/%2e%2e/%2e%2e/README.md",
            "/assets/..%5c..%5cCargo.toml",
            "/assets/%00",
            "//etc/passwd",
        ] {
            for headers in [vec![], vec![("Cookie", cookie.as_str())]] {
                let (status, body) = http(addr, "GET", path, &headers, None).await;
                assert!(
                    !body.contains("[workspace]")
                        && !body.contains("Business Source License")
                        && !body.contains("root:"),
                    "{path} leaked a file"
                );
                assert!([200, 400, 401, 404].contains(&status), "{path}: {status}");
            }
        }
        for method in ["PUT", "DELETE", "PATCH"] {
            let (status, _) = http(addr, method, "/api/ext/v1/signals", &[AUTH], Some("{}")).await;
            assert!(status == 405 || status == 404, "{method}: {status}");
        }
        let long = format!("/api/ext/v1/{}", "a".repeat(64 << 10));
        let (status, _) = http(addr, "GET", &long, &[AUTH], None).await;
        assert!(status >= 400 || status == 0, "{status}");
        let (status, _) = http(addr, "GET", "/api/ext/v1/capabilities", &[AUTH], None).await;
        assert_eq!(status, 200, "still answering");
        assert_eq!(
            data_of(
                &http(addr, "GET", "/api/ext/v1/state", &[AUTH], None)
                    .await
                    .1
            )["tasks"]["smart_maker"]
                .as_array()
                .map(Vec::len),
            Some(0),
            "nothing was started"
        );
        assert!(state.ext.activity().len() <= ACTIVITY_KEEP);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn pentest_identical_signals_trade_once() {
        let (_, addr, dir) = serve(true, 5_000.0).await;
        let signal = r#"{"signal_id":"race-1","action":"maker_buy","coin":"xyz:SOAK1","size_usd":20,"source":"race"}"#;
        let tasks: Vec<_> = (0..30)
            .map(|_| {
                tokio::spawn(async move {
                    http(addr, "POST", "/api/ext/v1/signals", &[AUTH], Some(signal)).await
                })
            })
            .collect();
        let mut fresh = 0;
        let mut replays = 0;
        for task in tasks {
            let (status, body) = task.await.unwrap();
            match status {
                200 if data_of(&body)["deduplicated"] == false => fresh += 1,
                200 => replays += 1,
                409 => assert_eq!(code_of(&body), "signal_in_progress", "{body}"),
                429 => assert_eq!(code_of(&body), "rate_limited"),
                other => panic!("unexpected {other}: {body}"),
            }
        }
        assert_eq!(fresh, 1, "exactly one execution ({replays} replays)");
        tokio::time::sleep(Duration::from_millis(300)).await;
        let (_, body) = http(addr, "GET", "/api/ext/v1/state", &[AUTH], None).await;
        assert_eq!(
            data_of(&body)["tasks"]["smart_maker"]
                .as_array()
                .map(Vec::len),
            Some(1),
            "one task on the desk"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn pentest_stream_cap_and_floods() {
        let (state, addr, dir) = serve(true, 5_000.0).await;
        let mut open = Vec::new();
        for _ in 0..MAX_STREAMS {
            let (mut socket, status) = ws_connect(addr, "/api/ext/v1/stream", &[AUTH_READ]).await;
            assert_eq!(status, 101);
            let _ = ws_json(&mut socket).await;
            open.push(socket);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        let (_, status) = ws_connect(addr, "/api/ext/v1/stream", &[AUTH_READ]).await;
        assert_eq!(status, 429, "connection cap");
        // A 1 MiB client frame (limit 64 KiB): that connection is closed, the others live on.
        let mut big = open.pop().unwrap();
        let payload = vec![b'a'; 1 << 20];
        let mut frame = vec![0x81, 0x80 | 127];
        frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
        frame.extend_from_slice(&[0, 0, 0, 0]); // zero mask
        let _ = big.write_all(&frame).await;
        let _ = big.write_all(&payload).await;
        let mut closed = false;
        for _ in 0..50 {
            match ws_frame(&mut big).await {
                Some((0x8, _)) | None => {
                    closed = true;
                    break;
                }
                Some(_) => continue,
            }
        }
        assert!(closed, "an oversized frame closes that connection");
        drop(open);
        drop(big);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(
            state.ext.clients.load(Ordering::Relaxed),
            0,
            "every slot released"
        );

        // 100 idle sockets that never send a byte (slowloris) and 400 requests with a wrong token,
        // a hundred on the way at a time: the real client is still served. (200 idle sockets and
        // all 400 requests at once held 800 of the runner's 1,024 descriptors for a couple of
        // seconds, both ends of every socket being in this process, and any other test that ran
        // then ran out of them.)
        let mut idle = Vec::new();
        for _ in 0..100 {
            idle.push(tokio::net::TcpStream::connect(addr).await.unwrap());
        }
        let on_the_way = Arc::new(tokio::sync::Semaphore::new(100));
        let flood: Vec<_> = (0..400)
            .map(|_| {
                let on_the_way = on_the_way.clone();
                tokio::spawn(async move {
                    let _turn = on_the_way.acquire_owned().await.unwrap();
                    http(
                        addr,
                        "GET",
                        "/api/ext/v1/state",
                        &[("Authorization", "Bearer nope")],
                        None,
                    )
                    .await
                    .0
                })
            })
            .collect();
        let started = std::time::Instant::now();
        let (status, _) = http(addr, "GET", "/api/ext/v1/capabilities", &[AUTH_READ], None).await;
        assert_eq!(status, 200, "served during the flood");
        assert!(started.elapsed() < crate::test_timing::fuse_secs(5));
        for task in flood {
            assert_eq!(task.await.unwrap(), 401);
        }
        assert!(
            state.ext.activity().len() <= ACTIVITY_KEEP,
            "the activity log stays at 20 lines"
        );
        drop(idle);

        // Refused requests with a body (429 from the bucket, 403 for the Read-Only token): the
        // body is read before the answer, so the answer arrives and is never a reset.
        let body = format!(
            "{{\"signal_id\":\"pad\",\"action\":\"cancel_all\",\"pad\":\"{}\"}}",
            "p".repeat(6_000)
        );
        let mut seen = std::collections::BTreeMap::new();
        for i in 0..80 {
            let auth = if i % 2 == 0 { AUTH } else { AUTH_READ };
            let (status, _) = http(addr, "POST", "/api/ext/v1/signals", &[auth], Some(&body)).await;
            *seen.entry(status).or_insert(0) += 1;
        }
        assert!(
            !seen.contains_key(&0),
            "every refusal was delivered: {seen:?}"
        );
        // 400: the padding is an unknown field; 403: the Read-Only token; 429: the bucket.
        assert!(seen.keys().all(|s| [400, 403, 429].contains(s)), "{seen:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Every refusal is the JSON envelope (query strings, a plain GET on the stream, a wrong
    /// method), a wrong method is token-checked first, and the cheap checks answer before any wait.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn api_errors_use_the_envelope() {
        let (state, addr, dir) = serve(true, 50.0).await;
        let envelope = |body: &str| {
            serde_json::from_str::<Value>(body).ok().is_some_and(|v| {
                v["ok"] == false && v["error"]["code"].is_string() && v["error"]["hint"].is_string()
            })
        };
        let (status, body) = http(addr, "PUT", "/api/ext/v1/signals", &[], Some("{}")).await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (401, "unauthorized"),
            "{body}"
        );
        let (status, body) = http(addr, "DELETE", "/api/ext/v1/state", &[AUTH], None).await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (405, "method_not_allowed"),
            "{body}"
        );
        let (status, body) = http(addr, "GET", "/api/ext/v1/signals", &[AUTH], None).await;
        assert_eq!(status, 405, "{body}");
        let (status, body) = http(
            addr,
            "GET",
            "/api/ext/v1/radar?class=everything",
            &[AUTH],
            None,
        )
        .await;
        assert!(status == 400 && envelope(&body), "{status} {body}");
        let (status, body) = http(addr, "GET", "/api/ext/v1/stream", &[AUTH], None).await;
        assert!(
            status == 400 && envelope(&body) && body.contains("WebSocket"),
            "{status} {body}"
        );
        let (status, body) = http(addr, "POST", "/api/ext/v1/signals", &[AUTH], Some(r#"{"signal_id":"o-1","action":"ladder","side":"buy","coin":"xyz:SOAK1","size_usd":40,"orders":21}"#)).await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (400, "bad_request"),
            "{body}"
        );
        // Over the cap on a market the desk does not follow: answered at once, no 5 s warm-up.
        let started = std::time::Instant::now();
        let (status, body) = http(
            addr,
            "POST",
            "/api/ext/v1/signals",
            &[AUTH],
            Some(r#"{"signal_id":"c-1","action":"maker_buy","coin":"xyz:SOAK7","size_usd":500}"#),
        )
        .await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (403, "extension_cap"),
            "{body}"
        );
        // (the warm-up it spares is five seconds: four leave a hot machine its time and still tell the two apart)
        assert!(
            started.elapsed() < Duration::from_millis(4_000),
            "{:?}",
            started.elapsed()
        );
        // An unknown market never changes the global Guard profile.
        let before = state.cfg.read().unwrap().guard.clone();
        let (status, body) = http(
            addr,
            "POST",
            "/api/ext/v1/tasks/guard",
            &[AUTH],
            Some(r#"{"coin":"xyz:NOPE","profile":"scalp"}"#),
        )
        .await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (404, "unknown_market"),
            "{body}"
        );
        assert_eq!(
            state.cfg.read().unwrap().guard,
            before,
            "the profile was not applied"
        );
        let (status, _) = http(
            addr,
            "POST",
            "/api/ext/v1/tasks/maker",
            &[AUTH],
            Some(r#"{"coin":"xyz:SOAK1","side":"buy","usd":20,"sizeusd":3}"#),
        )
        .await;
        assert_eq!(status, 400);
        let (status, _) = http(
            addr,
            "POST",
            "/api/ext/v1/tasks/maker",
            &[AUTH],
            Some(r#"{"coin":"xyz:SOAK1","side":"buy","usd":20,"source":"bad source"}"#),
        )
        .await;
        assert_eq!(status, 400);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// An install from before the Read-Only token existed has the Trade token only: the missing
    /// one is created at start, the existing token is kept, and a desk with the API off writes
    /// nothing.
    #[test]
    fn missing_read_token_is_created() {
        let dir = std::env::temp_dir().join(format!(
            "kerf-ext-migrate-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cfg = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        cfg.extensions.enabled = true;
        let trade = cfg.rotate_ext_token().unwrap();
        assert!(cfg.load_ext_read_token().is_none());
        let ext = ExtRuntime::new(&cfg);
        assert_eq!(
            ext.token.read().unwrap().as_deref(),
            Some(trade.as_str()),
            "the existing token is kept"
        );
        let read = ext
            .read_token
            .read()
            .unwrap()
            .clone()
            .expect("the Read-Only token is created");
        assert_eq!(cfg.load_ext_read_token(), Some(read.clone()));
        assert_ne!(read, trade);
        let _ = std::fs::remove_dir_all(&dir);

        let off = std::env::temp_dir().join(format!(
            "kerf-ext-off-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&off).unwrap();
        let cfg = Config {
            path: off.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        let ext = ExtRuntime::new(&cfg);
        assert!(ext.token.read().unwrap().is_none() && ext.read_token.read().unwrap().is_none());
        assert!(
            cfg.load_ext_token().is_none() && cfg.load_ext_read_token().is_none(),
            "nothing written while the API is off"
        );
        let _ = std::fs::remove_dir_all(&off);
    }

    #[test]
    fn signal_book_ttl_and_bound() {
        let mut book = SignalBook::default();
        assert!(matches!(book.begin("a", 1, 0), Begin::Fresh));
        assert!(matches!(book.begin("a", 1, 10), Begin::InFlight));
        book.finish("a", Some(json!({ "task_id": 7 })));
        assert!(matches!(
            book.begin("a", 1, 20),
            Begin::Replay { first_ms: 0, .. }
        ));
        assert!(matches!(book.begin("a", 2, 20), Begin::Conflict));
        assert!(matches!(
            book.begin("a", 2, SIGNAL_TTL_MS + 1),
            Begin::Fresh
        ));
        assert!(matches!(book.begin("b", 1, 0), Begin::Fresh));
        book.finish("b", None);
        assert!(matches!(book.begin("b", 1, 1), Begin::Fresh));
        for i in 0..(SIGNAL_MAX as u64 + 500) {
            book.begin(&format!("s{i}"), 1, 5_000);
        }
        assert!(book.len() <= SIGNAL_MAX + 1, "{}", book.len());
        // Allowed markets parse forgivingly but reject junk.
        assert_eq!(
            parse_allowed(&json!("BTC, xyz:NVDA  btc;ETH")).unwrap(),
            vec!["BTC", "xyz:NVDA", "ETH"]
        );
        assert!(parse_allowed(&json!("BTC, <script>")).is_err());
        assert_eq!(clean_source(" tv-strategy "), Some("tv-strategy".into()));
        assert_eq!(clean_source("has space"), None);
    }

    #[test]
    fn rate_bucket_allows_bursts_then_spaces_requests() {
        let start = Instant::now();
        let mut bucket = Bucket::new((5.0, 10.0));
        for _ in 0..10 {
            assert!(bucket.take(start).is_ok());
        }
        let retry = bucket.take(start).unwrap_err();
        assert!((150..=250).contains(&retry), "{retry}");
        assert!(
            bucket.take(start + Duration::from_millis(210)).is_ok(),
            "refills at 5 a second"
        );
    }

    /// A client that gives up while its signal still runs (here during the 5 s market warm-up)
    /// must not leave the signal_id "in progress" for 10 minutes: the execution finishes on its
    /// own and records its outcome (refused here: stale data), so the retry runs again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn abandoned_signal_still_finishes() {
        let (state, addr, dir) = serve(true, 5_000.0).await;
        // xyz:SOAK5 exists in the offline core but has no book.
        let signal =
            r#"{"signal_id":"drop-1","action":"maker_buy","coin":"xyz:SOAK5","size_usd":20}"#;
        {
            let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
            let request = format!(
                "POST /api/ext/v1/signals HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{signal}",
                signal.len()
            );
            stream.write_all(request.as_bytes()).await.unwrap();
            tokio::time::sleep(Duration::from_millis(500)).await;
            // the script's timeout: the connection closes mid-request
        }
        tokio::time::sleep(Duration::from_secs(7)).await;
        assert!(
            !state
                .ext
                .signals
                .lock()
                .unwrap()
                .entries
                .contains_key("drop-1"),
            "the refused signal was recorded (forgotten)"
        );
        let (status, body) = http(addr, "POST", "/api/ext/v1/signals", &[AUTH], Some(signal)).await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (409, "refused"),
            "executed again, not 'in progress': {body}"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The 16-stream cap is reserved atomically before the upgrade: 32 concurrent upgrades open
    /// at most 16 streams, and every slot comes back when the connections close.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn stream_cap_holds_under_concurrent_upgrades() {
        let (state, addr, dir) = serve(true, 5_000.0).await;
        let tasks: Vec<_> = (0..32)
            .map(|_| {
                tokio::spawn(
                    async move { ws_connect(addr, "/api/ext/v1/stream", &[AUTH_READ]).await },
                )
            })
            .collect();
        let mut open = Vec::new();
        let mut upgraded = 0;
        for task in tasks {
            let (socket, status) = task.await.unwrap();
            upgraded += usize::from(status == 101);
            open.push(socket);
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(
            upgraded > 0 && upgraded <= MAX_STREAMS,
            "{upgraded} upgrades"
        );
        assert!(state.ext.clients.load(Ordering::SeqCst) <= MAX_STREAMS);
        drop(open);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(
            state.ext.clients.load(Ordering::SeqCst),
            0,
            "every slot released"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Two Rotate requests at once: the token file and the token KERF accepts never disagree.
    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn concurrent_rotations_stay_in_sync() {
        let (state, _addr, dir) = serve(true, 5_000.0).await;
        for round in 0..300 {
            let barrier = Arc::new(tokio::sync::Barrier::new(4));
            let tasks: Vec<_> = (0..4)
                .map(|_| {
                    let (state, barrier) = (state.clone(), barrier.clone());
                    tokio::spawn(async move {
                        barrier.wait().await;
                        ui_rotate(State(state), Bytes::from_static(br#"{"scope":"read"}"#)).await
                    })
                })
                .collect();
            for task in tasks {
                assert_eq!(task.await.unwrap().status(), StatusCode::OK);
            }
            let file = state.cfg.read().unwrap().load_ext_read_token();
            assert_eq!(file, *state.ext.read_token.read().unwrap(), "round {round}");
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A Setup change that is refused (here: a typo in Allowed Markets) changes nothing, the
    /// Max Order USD sent with it included.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refused_setup_change_changes_nothing() {
        let (state, addr, dir) = serve_with(true, 50.0, &["xyz:SOAK1"]).await;
        let body = ConfigBody {
            enabled: None,
            max_order_usd: Some(json!(10_000_000.0)),
            allowed_coins: Some(json!("xyz:SOAK1, not-a-market!")),
            webhook: None,
            webhook_window_s: None,
        };
        assert_eq!(
            ui_config(State(state.clone()), Json(body)).await.status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(state.cfg.read().unwrap().extensions.max_order_usd, 50.0);
        let (status, answer) = http(
            addr,
            "POST",
            "/api/ext/v1/tasks/maker",
            &[AUTH],
            Some(r#"{"coin":"xyz:SOAK1","side":"buy","usd":100}"#),
        )
        .await;
        assert_eq!(
            (status, code_of(&answer).as_str()),
            (403, "extension_cap"),
            "{answer}"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The desk's own page only: a page served by another local web server (another port) is
    /// refused even with the session cookie, its WebSocket included; and a Host that is missing,
    /// unreadable or not this machine is refused, never waved through.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn other_ports_and_odd_hosts_refused() {
        let (state, addr, dir) = serve(true, 5_000.0).await;
        let cookie = state.session.cookie_header();
        let session = ("Cookie", cookie.as_str());
        for origin in ["http://localhost:3000", "http://127.0.0.1:8788"] {
            for path in [
                "/api/cancel-all",
                "/api/extensions/rotate-token",
                "/api/flatten-all",
            ] {
                let (status, _) =
                    http(addr, "POST", path, &[("Origin", origin), session], None).await;
                assert_eq!(status, 403, "{origin} {path}");
            }
            let (_, status) = ws_connect(addr, "/ws", &[("Origin", origin), session]).await;
            assert_eq!(status, 403, "{origin} /ws");
        }
        let own = format!("http://{addr}");
        let (status, _) = http(
            addr,
            "POST",
            "/api/cancel-all",
            &[("Origin", own.as_str()), session],
            None,
        )
        .await;
        assert_eq!(status, 200, "the desk's own page");
        let requests: [&[u8]; 4] = [
            b"POST /api/cancel-all HTTP/1.1\r\nHost: \xe9vil.example\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            b"POST /api/cancel-all HTTP/1.1\r\nHost: localhost:evil.example\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            b"POST /api/cancel-all HTTP/1.1\r\nHost: 127.0.0.1\r\nHost: evil.example\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            b"POST /api/cancel-all HTTP/1.0\r\nContent-Length: 0\r\n\r\n",
        ];
        for raw in requests {
            let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
            let mut raw = raw.to_vec();
            let at = raw.windows(2).position(|w| w == b"\r\n").unwrap() + 2;
            raw.splice(at..at, format!("Cookie: {cookie}\r\n").into_bytes());
            stream.write_all(&raw).await.unwrap();
            let mut answer = Vec::new();
            let _ = tokio::time::timeout(
                crate::test_timing::fuse_secs(5),
                stream.read_to_end(&mut answer),
            )
            .await;
            let line = String::from_utf8_lossy(&answer)
                .lines()
                .next()
                .unwrap_or("")
                .to_string();
            assert!(
                line.contains(" 403"),
                "{line} for {}",
                String::from_utf8_lossy(&raw).lines().nth(1).unwrap_or("")
            );
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The desk's endpoints need the browser session: without it a local program gets 401 and
    /// no token; the automation API keeps working with its bearer token alone.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn desk_endpoints_need_the_session() {
        let (state, addr, dir) = serve(true, 5_000.0).await;
        for path in ["/api/extensions/status", "/api/cancel-all", "/api/quit"] {
            let (status, body) = http(addr, "POST", path, &[], Some("{}")).await;
            assert_eq!(status, 401, "{path}: {body}");
            assert!(
                !body.contains(TOKEN) && !body.contains(READ),
                "{path} leaked a token"
            );
        }
        assert!(
            !state.stopping.load(Ordering::SeqCst),
            "the refused quit did nothing"
        );
        let cookie = state.session.cookie_header();
        let (status, body) = http(
            addr,
            "POST",
            "/api/extensions/status",
            &[("Cookie", cookie.as_str())],
            Some("{}"),
        )
        .await;
        assert_eq!(
            (status, data_of(&body)["trade_token"].as_str()),
            (200, Some(TOKEN)),
            "{body}"
        );
        let (status, _) = http(addr, "GET", "/api/ext/v1/state", &[AUTH_READ], None).await;
        assert_eq!(status, 200, "bearer tokens need no cookie");
        let (status, _) = http(addr, "GET", "/api/health", &[], None).await;
        assert_eq!(status, 200, "a second launch can still find the desk");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A refused request whose body comes chunked, a moment after the head, still receives its
    /// answer: the body is read first (a Content-Length body already was).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn refused_chunked_bodies_are_drained() {
        let (_state, addr, dir) = serve(true, 5_000.0).await;
        let json_body = format!(
            "{{\"signal_id\":\"c\",\"action\":\"cancel_all\",\"pad\":\"{}\"}}",
            "p".repeat(16 * 1024)
        );
        for round in 0..10 {
            let chunked = round % 2 == 1;
            let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
            let framing = if chunked {
                "Transfer-Encoding: chunked".to_string()
            } else {
                format!("Content-Length: {}", json_body.len())
            };
            let head = format!("POST /api/ext/v1/signals HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer wrong\r\nContent-Type: application/json\r\n{framing}\r\nConnection: close\r\n\r\n");
            stream.write_all(head.as_bytes()).await.unwrap();
            tokio::time::sleep(Duration::from_millis(50)).await;
            let body = if chunked {
                format!("{:x}\r\n{json_body}\r\n0\r\n\r\n", json_body.len())
            } else {
                json_body.clone()
            };
            let _ = stream.write_all(body.as_bytes()).await;
            let mut answer = Vec::new();
            let _ = tokio::time::timeout(
                crate::test_timing::fuse_secs(5),
                stream.read_to_end(&mut answer),
            )
            .await;
            assert!(
                String::from_utf8_lossy(&answer).starts_with("HTTP/1.1 401"),
                "chunked={chunked}: the 401 was lost"
            );
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Rotating a token ends the streams opened with it, and switching the API off ends all of
    /// them, at once and with close code 1008, not only for new requests.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn revoked_token_ends_open_streams() {
        let (state, addr, dir) = serve(true, 5_000.0).await;
        let fill = |n: u64| {
            Arc::<str>::from(json!({ "type": "fill", "t_ms": n, "data": { "coin": "BTC", "px": "98000", "sz": "1.5" } }).to_string())
        };
        let (mut reader, status) =
            ws_connect(addr, "/api/ext/v1/stream?topics=fill", &[AUTH_READ]).await;
        assert_eq!(status, 101);
        let (mut trader, status) =
            ws_connect(addr, "/api/ext/v1/stream?topics=fill", &[AUTH]).await;
        assert_eq!(status, 101);
        for socket in [&mut reader, &mut trader] {
            assert_eq!(ws_json(socket).await.unwrap()["type"], "hello");
        }
        let _ = state.ext.tx.send(fill(0));
        for socket in [&mut reader, &mut trader] {
            assert_eq!(
                ws_json(socket).await.unwrap()["type"],
                "fill",
                "control: both streams deliver"
            );
        }
        let closed = |frame: Option<(u8, Vec<u8>)>| {
            frame.is_some_and(|(opcode, payload)| {
                opcode == 0x8 && payload.get(..2) == Some(&CLOSE_REVOKED.to_be_bytes()[..])
            })
        };
        // The Read-Only token leaked: rotated. Its stream ends; the Trade token's goes on.
        assert_eq!(
            ui_rotate(
                State(state.clone()),
                Bytes::from_static(br#"{"scope":"read"}"#)
            )
            .await
            .status(),
            StatusCode::OK
        );
        assert!(
            closed(ws_frame(&mut reader).await),
            "the rotated token's stream is closed"
        );
        let _ = state.ext.tx.send(fill(1));
        assert_eq!(ws_json(&mut trader).await.unwrap()["type"], "fill");
        let off = ConfigBody {
            enabled: Some(false),
            max_order_usd: None,
            allowed_coins: None,
            webhook: None,
            webhook_window_s: None,
        };
        assert_eq!(
            ui_config(State(state.clone()), Json(off)).await.status(),
            StatusCode::OK
        );
        assert!(
            closed(ws_frame(&mut trader).await),
            "switching the API off closes its streams"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(state.ext.clients.load(Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A cap that is not an amount of dollars (kerf.toml refuses it at load; this is the second
    /// line) refuses every sized task instead of none.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn nan_cap_refuses_every_sized_task() {
        let (state, addr, dir) = serve(true, 5_000.0).await;
        state.cfg.write().unwrap().extensions.max_order_usd = f64::NAN;
        let (status, body) = http(
            addr,
            "POST",
            "/api/ext/v1/tasks/maker",
            &[AUTH],
            Some(r#"{"coin":"xyz:SOAK1","side":"buy","usd":20}"#),
        )
        .await;
        assert_eq!(
            (status, code_of(&body).as_str()),
            (403, "extension_cap"),
            "{body}"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A Guard profile that cannot be saved is reported, not applied, and the answer says which
    /// settings the guard really runs: the previous ones (put back), or the new ones until KERF
    /// restarts when the guard refuses the previous ones (kerf.toml holds a value it corrected at
    /// start). kerf.toml is made unwritable on every platform by putting a folder in its place.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn unsaved_guard_change_is_reported() {
        let (state, addr, dir) = serve(true, 5_000.0).await;
        let path = state.cfg.read().unwrap().path.clone();
        std::fs::create_dir_all(path.join("blocker")).unwrap();
        let before = state.cfg.read().unwrap().guard.clone();
        let cookie = state.session.cookie_header();
        let (status, body) = http(
            addr,
            "POST",
            "/api/guard/profile",
            &[("Cookie", cookie.as_str())],
            Some(r#"{"profile":"scalp"}"#),
        )
        .await;
        let (task, task_body) = http(
            addr,
            "POST",
            "/api/ext/v1/tasks/guard",
            &[AUTH],
            Some(r#"{"coin":"xyz:SOAK1","profile":"scalp"}"#),
        )
        .await;
        assert_eq!(status, 400, "{body}");
        assert!(
            body.contains("could not be saved")
                && body.contains("the previous Guard settings are back in force"),
            "{body}"
        );
        assert_eq!(
            (task, code_of(&task_body).as_str()),
            (500, "internal"),
            "{task_body}"
        );
        assert!(task_body.contains("back in force"), "{task_body}");
        assert_eq!(state.cfg.read().unwrap().guard, before, "nothing applied");
        // kerf.toml holds a trip level the guard corrected at start (0 %): it refuses it back.
        let corrected = hl_engines::hip3_guard::GuardConfig {
            oracle_trip_pct: 0.0,
            ..before.clone()
        };
        state.cfg.write().unwrap().guard = corrected.clone();
        let (status, body) = http(
            addr,
            "POST",
            "/api/guard/profile",
            &[("Cookie", cookie.as_str())],
            Some(r#"{"profile":"scalp"}"#),
        )
        .await;
        assert_eq!(status, 400, "{body}");
        assert!(
            body.contains("the new Guard settings stay in force until KERF restarts"),
            "{body}"
        );
        assert_eq!(state.cfg.read().unwrap().guard, corrected);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A browser tab that falls more than the channel's capacity behind the desk's feed is not left
    /// with a stale view: it is disconnected (1013, try again later), reconnects and resyncs.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn lagging_browser_is_disconnected_to_resync() {
        let (state, addr, dir) = serve(true, 5_000.0).await;
        let cookie = state.session.cookie_header();
        let origin = format!("http://{addr}");
        let (mut socket, status) = ws_connect(
            addr,
            "/ws",
            &[("Cookie", cookie.as_str()), ("Origin", origin.as_str())],
        )
        .await;
        assert_eq!(status, 101);
        tokio::time::sleep(Duration::from_millis(100)).await;
        // The engine pushes far faster than one tab's socket takes it.
        let frame: Arc<str> = Arc::from(format!(
            "{{\"t\":\"state\",\"pad\":\"{}\"}}",
            "x".repeat(2_048)
        ));
        for _ in 0..(crate::api::UI_CHANNEL_CAPACITY * 40) {
            let _ = state.ui.send(frame.clone());
        }
        let mut close = None;
        for _ in 0..(crate::api::UI_CHANNEL_CAPACITY * 40) {
            match ws_frame(&mut socket).await {
                Some((0x8, payload)) => {
                    close = Some(payload);
                    break;
                }
                Some(_) => continue,
                None => break,
            }
        }
        let close = close.expect("the lagging tab was closed, not left with a stale view");
        assert_eq!(
            close.get(..2),
            Some(&1013u16.to_be_bytes()[..]),
            "{close:?}"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The API reports the address the desk listens on (a `--bind` override); kerf.toml's `bind`
    /// is neither used nor overwritten for it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn address_in_force_is_reported() {
        let (state, addr, dir) = serve(true, 5_000.0).await;
        assert_eq!(state.cfg.read().unwrap().bind, "127.0.0.1:8787");
        let (_, body) = http(addr, "GET", "/api/ext/v1/capabilities", &[AUTH_READ], None).await;
        assert_eq!(
            data_of(&body)["base_url"],
            format!("http://{addr}/api/ext/v1")
        );
        assert_eq!(status_of(&state)["listening"], addr.to_string());
        let _ = std::fs::remove_dir_all(dir);
    }

    // Randomized invariant checks (KERF_FUZZ_STEPS raises the step count)

    /// xorshift64*: deterministic, no dependency.
    struct Rng(u64);

    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 >> 12;
            self.0 ^= self.0 << 25;
            self.0 ^= self.0 >> 27;
            self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
        }

        fn below(&mut self, n: u64) -> u64 {
            self.next() % n
        }
    }

    fn fuzz_steps(default: u64) -> u64 {
        std::env::var("KERF_FUZZ_STEPS")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(default)
    }

    /// A reference model of one signal_id, driven the way the handler drives the book.
    #[derive(Clone, Debug)]
    enum Model {
        Running { fp: u64, at: u64 },
        Done { fp: u64, at: u64 },
    }

    /// Random begin / finish sequences (id collisions, refused-then-resent ids, re-registration in
    /// the same millisecond, long pauses) against a reference model: never a second execution
    /// inside the 10 minutes, replays of the right run, bounded memory.
    #[test]
    fn fuzz_signal_book() {
        let steps = fuzz_steps(200_000);
        let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
        let mut book = SignalBook::default();
        let mut model: HashMap<String, Model> = HashMap::new();
        let (mut now, mut new_ids) = (1_000u64, 0u64);
        for step in 0..steps {
            now += match rng.below(1000) {
                0 => SIGNAL_TTL_MS + rng.below(5_000),
                1..=50 => 0,
                _ => 200 + rng.below(400),
            };
            if rng.below(10) < 6 {
                let id = if rng.below(4) == 0 {
                    new_ids += 1;
                    format!("new-{new_ids}")
                } else {
                    format!("id-{}", rng.below(64))
                };
                let fp = rng.below(3);
                let alive = |m: &Model| match m {
                    Model::Running { at, .. } | Model::Done { at, .. } => {
                        now.saturating_sub(*at) <= SIGNAL_TTL_MS
                    }
                };
                let known = model.get(&id).filter(|m| alive(m)).cloned();
                match (book.begin(&id, fp, now), known) {
                    (Begin::Fresh, None) => {
                        model.insert(id, Model::Running { fp, at: now });
                    }
                    (Begin::Fresh, Some(m)) => {
                        panic!("step {step}: '{id}' executed a second time inside the TTL ({m:?})")
                    }
                    (Begin::Replay { first_ms, .. }, Some(Model::Done { fp: f, at }))
                        if f == fp =>
                    {
                        assert_eq!(first_ms, at, "step {step}")
                    }
                    (Begin::InFlight, Some(Model::Running { fp: f, .. })) if f == fp => {}
                    (
                        Begin::Conflict,
                        Some(Model::Running { fp: f, .. } | Model::Done { fp: f, .. }),
                    ) if f != fp => {}
                    (got, m) => panic!(
                        "step {step}: '{id}' fp {fp}: {} against {m:?}",
                        match got {
                            Begin::Fresh => "fresh",
                            Begin::Replay { .. } => "replay",
                            Begin::InFlight => "in flight",
                            Begin::Conflict => "conflict",
                        }
                    ),
                }
            } else {
                let running: Vec<String> = model
                    .iter()
                    .filter(|(_, m)| matches!(m, Model::Running { .. }))
                    .map(|(id, _)| id.clone())
                    .take(8)
                    .collect();
                if let Some(id) = running.get(rng.below(running.len().max(1) as u64) as usize) {
                    let Some(Model::Running { fp, at }) = model.get(id).cloned() else {
                        unreachable!()
                    };
                    if rng.below(3) == 0 {
                        book.finish(id, None);
                        model.remove(id);
                    } else {
                        book.finish(id, Some(json!({ "task_id": step })));
                        model.insert(id.clone(), Model::Done { fp, at });
                    }
                }
            }
            model.retain(|_, m| match m {
                Model::Running { at, .. } | Model::Done { at, .. } => {
                    now.saturating_sub(*at) <= SIGNAL_TTL_MS
                }
            });
            assert!(
                book.len() <= SIGNAL_MAX + 1 && book.order.len() <= SIGNAL_MAX + 1,
                "step {step}"
            );
        }
        // A flood of new ids in one millisecond: the 4,096 bound holds.
        for i in 0..10_000u64 {
            let _ = book.begin(&format!("flood-{i}"), 1, now);
            if i % 3 == 0 {
                book.finish(&format!("flood-{i}"), None);
            }
            assert!(
                book.len() <= SIGNAL_MAX + 1 && book.order.len() <= SIGNAL_MAX + 1,
                "flood {i}"
            );
        }
    }

    /// Random request timings against both buckets: accepted requests in any 3 s window stay
    /// within burst + rate x 3 s, tokens stay in [0, burst], Retry-After stays sane.
    #[test]
    fn fuzz_buckets_never_exceed_burst_plus_rate() {
        let steps = fuzz_steps(200_000);
        let mut rng = Rng(0xD1B5_4A32_D192_ED03);
        for (rate, burst) in [READ_BUCKET, TRADE_BUCKET] {
            let start = Instant::now();
            let mut bucket = Bucket::new((rate, burst));
            bucket.last = start;
            let (mut t_us, window_us) = (0u64, 3_000_000u64);
            let mut accepted: VecDeque<u64> = VecDeque::new();
            for step in 0..steps {
                t_us += match rng.below(100) {
                    0 => rng.below(5_000_000),
                    1..=60 => 0,
                    _ => rng.below(80_000),
                };
                match bucket.take(start + Duration::from_micros(t_us)) {
                    Ok(()) => accepted.push_back(t_us),
                    Err(retry_ms) => assert!(
                        retry_ms >= 1 && retry_ms <= (1000.0 / rate).ceil() as u64 + 1,
                        "step {step}: retry {retry_ms} ms"
                    ),
                }
                while accepted.front().is_some_and(|t| t_us - t > window_us) {
                    accepted.pop_front();
                }
                let bound = burst + rate * (window_us as f64 / 1e6) + 1.0;
                assert!(
                    (accepted.len() as f64) <= bound,
                    "step {step}: {} accepted in 3 s",
                    accepted.len()
                );
                assert!(
                    bucket.tokens.is_finite() && (0.0..=burst).contains(&bucket.tokens),
                    "step {step}: tokens {}",
                    bucket.tokens
                );
            }
        }
    }

    /// The signed webhook trades through the same book as `/signals`: a signed signal runs once,
    /// the same signed request again is a replay, its `signal_id` is deduplicated whichever path
    /// repeats it, and unsigned, browser or switched-off requests never reach the desk.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_signed_webhook_runs_a_signal_once() {
        const SECRET: &str = "aa00bb11cc22dd33ee44ff5566778899aa00bb11cc22dd33ee44ff5566778899";
        let (state, addr, dir) = serve(true, 5_000.0).await;
        state.cfg.write().unwrap().extensions.webhook = true;
        *state.ext.hook.secret.write().unwrap() = Some(SECRET.to_string());
        let path = hook::HOOK_PATH;
        let signed = |body: &str, at: u64| -> (String, String) {
            (at.to_string(), hook::signature(SECRET, at, body.as_bytes()))
        };
        let post = |body: String, extra: Vec<(String, String)>| async move {
            let headers: Vec<(&str, &str)> = extra
                .iter()
                .map(|(n, v)| (n.as_str(), v.as_str()))
                .collect();
            http(addr, "POST", path, &headers, Some(&body)).await
        };
        let with = |ts: &str, sig: &str| {
            vec![
                (hook::TIMESTAMP_HEADER.to_string(), ts.to_string()),
                (hook::SIGNATURE_HEADER.to_string(), sig.to_string()),
                ("X-Kerf-Source".to_string(), "relay".to_string()),
            ]
        };

        let body =
            r#"{"signal_id":"hook-1","action":"maker_buy","coin":"xyz:SOAK1","size_usd":20}"#;
        let (status, answer) = post(body.into(), vec![]).await;
        assert_eq!(
            (status, code_of(&answer).as_str()),
            (401, "signature_missing")
        );

        let (ts, sig) = signed(body, now_ms());
        let (status, first) = post(body.into(), with(&ts, &sig)).await;
        assert_eq!(status, 200, "{first}");
        let first = data_of(&first);
        assert_eq!(first["deduplicated"], false);
        let task = first["task_id"].as_u64().expect("a task id");

        let (status, again) = post(body.into(), with(&ts, &sig)).await;
        assert_eq!((status, code_of(&again).as_str()), (409, "replayed"));

        // signed anew: a retry of the same signal, answered from the book
        let (ts, sig) = signed(body, now_ms() + 1);
        let (status, retry) = post(body.into(), with(&ts, &sig)).await;
        assert_eq!(status, 200, "{retry}");
        let retry = data_of(&retry);
        assert_eq!(
            (retry["deduplicated"].clone(), retry["task_id"].as_u64()),
            (json!(true), Some(task))
        );

        // the same id through the bearer API: the same book
        let (status, bearer) = http(addr, "POST", "/api/ext/v1/signals", &[AUTH], Some(body)).await;
        assert_eq!(
            (status, data_of(&bearer)["deduplicated"].clone()),
            (200, json!(true))
        );

        // Idempotency-Key stands in for a missing signal_id, and must agree with a present one
        let keyless = r#"{"action":"maker_buy","coin":"xyz:SOAK1","size_usd":20}"#;
        let (ts, sig) = signed(keyless, now_ms());
        let mut headers = with(&ts, &sig);
        headers.push(("Idempotency-Key".into(), "hook-2".into()));
        let (status, keyed) = post(keyless.into(), headers).await;
        assert_eq!(status, 200, "{keyed}");
        assert_eq!(data_of(&keyed)["signal_id"], "hook-2");
        // five requests so far, inside a second: the sixth waits for the bucket
        let (ts, sig) = signed(body, now_ms() + 2);
        let (status, limited) = post(body.into(), with(&ts, &sig)).await;
        assert_eq!((status, code_of(&limited).as_str()), (429, "rate_limited"));
        state.ext.hook.refill();
        let (ts, sig) = signed(body, now_ms() + 3);
        let mut headers = with(&ts, &sig);
        headers.push(("Idempotency-Key".into(), "another".into()));
        let (status, clash) = post(body.into(), headers).await;
        assert_eq!((status, code_of(&clash).as_str()), (400, "bad_request"));

        // tampered body, foreign origin, switched off
        let (ts, sig) = signed(body, now_ms() + 4);
        let tampered = body.replace("20", "2000");
        let (status, answer) = post(tampered, with(&ts, &sig)).await;
        assert_eq!((status, code_of(&answer).as_str()), (401, "bad_signature"));
        let mut headers = with(&ts, &sig);
        headers.push(("Origin".into(), format!("http://{addr}")));
        let (status, answer) = post(body.into(), headers).await;
        assert_eq!(
            (status, code_of(&answer).as_str()),
            (403, "browser_refused")
        );
        state.cfg.write().unwrap().extensions.webhook = false;
        let (ts, sig) = signed(body, now_ms() + 5);
        let (status, answer) = post(body.into(), with(&ts, &sig)).await;
        assert_eq!((status, code_of(&answer).as_str()), (404, "disabled"));

        let activity = state.ext.activity();
        assert!(activity
            .iter()
            .any(|a| a.path == path && a.status == 200 && a.source.as_deref() == Some("relay")));
        assert!(activity.iter().any(|a| a.path == path && a.status == 409));
        assert!(activity.iter().any(|a| a.path == path && a.status == 429));
        assert_eq!(state.ext.hook.accepted.load(Ordering::Relaxed), 3);
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[cfg(test)]
#[path = "audit130c_ext_tests.rs"]
mod audit130c_ext_tests;

#[cfg(test)]
#[path = "ext_doors_tests.rs"]
mod ext_doors_tests;
