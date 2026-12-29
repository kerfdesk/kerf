// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Webhook bridge: `POST /api/hook/v1/signals`, the automation API's `/signals` for a sender that
//! signs every request with a shared secret instead of holding a bearer token (an alert relay or a
//! strategy runner on this machine).
//!
//! * off unless the automation API is on and `[extensions] webhook = true` (Setup); while off it
//!   answers `404`;
//! * served on the desk's loopback listener only, behind its Host / Origin check, CORS deny-all;
//! * every request carries `X-Kerf-Timestamp: <unix ms>` and
//!   `X-Kerf-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>`; the secret is a
//!   random 256-bit value in `kerf-hook.secret` next to the config (owner-only);
//! * replay window: the timestamp is within `webhook_window_s` (default 30 s) of this machine's
//!   clock and not older than this desk (a restart forgets the signatures it has seen); a
//!   signature already accepted inside the window answers `409 replayed`;
//! * idempotent like `/signals`, in the same book: a `signal_id` trades once in 10 minutes,
//!   whichever path it came by. A body without `signal_id` takes the `Idempotency-Key` header;
//! * a bucket of its own (2 requests a second, bursts of 5) and bodies up to 64 KiB;
//! * then the same path as every extension task: the order cap, Allowed Markets, the desk's guards.

use super::*;
use hmac::{Hmac, Mac};
use sha2::Sha256;

pub const HOOK_PATH: &str = "/api/hook/v1/signals";
/// News-to-Trade: a headline, signed the same way (only with `--allow-reference-feeds`).
pub const NEWS_PATH: &str = "/api/hook/v1/news";
pub const TIMESTAMP_HEADER: &str = "x-kerf-timestamp";
pub const SIGNATURE_HEADER: &str = "x-kerf-signature";
pub const IDEMPOTENCY_HEADER: &str = "idempotency-key";
/// Sustained requests per second and burst.
pub const HOOK_BUCKET: (f64, f64) = (2.0, 5.0);
pub const HOOK_BODY_LIMIT: usize = 64 * 1024;
pub const DEFAULT_WINDOW_S: u64 = 30;
pub const WINDOW_RANGE_S: std::ops::RangeInclusive<u64> = 5..=300;
/// Signatures remembered at most (the oldest are dropped first; each expires with its window).
const SEEN_MAX: usize = 8_192;

const HOOK_HINT: &str = "sign \"<timestamp>.<body>\" with HMAC-SHA256 and the webhook secret (Setup -> Extensions & API); docs/extensions.md has a Python and a Node example";

/// The webhook's state: its secret, the signatures seen inside the window, its bucket.
pub struct HookRuntime {
    pub secret: RwLock<Option<String>>,
    seen: Mutex<VecDeque<(u64, [u8; 32])>>,
    bucket: Mutex<Bucket>,
    /// requests signed before this are refused
    started_ms: u64,
    pub accepted: AtomicU64,
    pub refused: AtomicU64,
}

/// Why a request was not let in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum HookRefusal {
    Missing,
    Malformed(&'static str),
    /// `skew_ms`: timestamp minus this machine's clock
    Outside {
        skew_ms: i64,
        window_ms: u64,
    },
    BeforeStart,
    BadSignature,
    Replayed,
}

/// `v1=<hex>` for `body` signed at `timestamp_ms`: what a sender puts in `X-Kerf-Signature`.
pub fn signature(secret: &str, timestamp_ms: u64, body: &[u8]) -> String {
    format!("v1={}", hex_of(&mac_of(secret, timestamp_ms, body)))
}

fn mac_of(secret: &str, timestamp_ms: u64, body: &[u8]) -> [u8; 32] {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(secret.as_bytes())
        .expect("HMAC takes a key of any length");
    mac.update(timestamp_ms.to_string().as_bytes());
    mac.update(b".");
    mac.update(body);
    mac.finalize().into_bytes().into()
}

fn hex_of(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn parse_hex32(text: &str) -> Option<[u8; 32]> {
    if text.len() != 64 || !text.is_ascii() {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, slot) in out.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&text[2 * i..2 * i + 2], 16).ok()?;
    }
    Some(out)
}

impl HookRuntime {
    pub fn new(secret: Option<String>, started_ms: u64) -> Self {
        HookRuntime {
            secret: RwLock::new(secret),
            seen: Mutex::new(VecDeque::new()),
            bucket: Mutex::new(Bucket::new(HOOK_BUCKET)),
            started_ms,
            accepted: AtomicU64::new(0),
            refused: AtomicU64::new(0),
        }
    }

    /// Whether this is the secret in force.
    pub(super) fn is_secret(&self, secret: &str) -> bool {
        self.secret
            .read()
            .is_ok_and(|s| s.as_deref() == Some(secret))
    }

    /// Tests: a full bucket again.
    #[cfg(test)]
    pub(crate) fn refill(&self) {
        *self.bucket.lock().unwrap() = Bucket::new(HOOK_BUCKET);
    }

    /// Checks the timestamp, the signature and that the signature is new, and remembers it.
    pub(crate) fn verify(
        &self,
        secret: &str,
        timestamp: Option<&str>,
        presented: Option<&str>,
        body: &[u8],
        now_ms: u64,
        window_ms: u64,
    ) -> Result<(), HookRefusal> {
        let (Some(timestamp), Some(presented)) = (timestamp, presented) else {
            return Err(HookRefusal::Missing);
        };
        let timestamp = timestamp.trim();
        if timestamp.is_empty()
            || timestamp.len() > 16
            || !timestamp.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(HookRefusal::Malformed(
                "X-Kerf-Timestamp must be the unix time in milliseconds",
            ));
        }
        let timestamp_ms: u64 = timestamp.parse().map_err(|_| {
            HookRefusal::Malformed("X-Kerf-Timestamp must be the unix time in milliseconds")
        })?;
        let Some(sent) = presented.trim().strip_prefix("v1=").and_then(parse_hex32) else {
            return Err(HookRefusal::Malformed(
                "X-Kerf-Signature must be v1= followed by 64 hex digits",
            ));
        };
        // the signature first: an unsigned request learns nothing about the clock
        let expected = mac_of(secret, timestamp_ms, body);
        if !constant_time_eq(&expected, &sent) {
            return Err(HookRefusal::BadSignature);
        }
        let skew_ms = timestamp_ms as i64 - now_ms as i64;
        if skew_ms.unsigned_abs() > window_ms {
            return Err(HookRefusal::Outside { skew_ms, window_ms });
        }
        if timestamp_ms < self.started_ms {
            return Err(HookRefusal::BeforeStart);
        }
        let mut seen = self
            .seen
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while seen.front().is_some_and(|(expiry, _)| *expiry < now_ms) {
            seen.pop_front();
        }
        if seen.iter().any(|(_, mac)| *mac == expected) {
            return Err(HookRefusal::Replayed);
        }
        if seen.len() >= SEEN_MAX {
            seen.pop_front();
        }
        // kept until the window can no longer let this timestamp in
        let expiry = timestamp_ms.saturating_add(window_ms);
        let at = seen.partition_point(|(e, _)| *e <= expiry);
        seen.insert(at, (expiry, expected));
        Ok(())
    }
}

impl HookRefusal {
    fn response(&self) -> Response {
        match self {
            HookRefusal::Missing => error(StatusCode::UNAUTHORIZED, "signature_missing", "X-Kerf-Timestamp and X-Kerf-Signature are required", HOOK_HINT),
            HookRefusal::Malformed(what) => error(StatusCode::UNAUTHORIZED, "signature_malformed", *what, HOOK_HINT),
            HookRefusal::BadSignature => error(StatusCode::UNAUTHORIZED, "bad_signature", "the signature does not match this body and timestamp", HOOK_HINT),
            HookRefusal::Outside { skew_ms, window_ms } => error(
                StatusCode::UNAUTHORIZED,
                "outside_window",
                format!("the timestamp is {:.1} s {} this machine's clock; the window is {} s", skew_ms.unsigned_abs() as f64 / 1000.0, if *skew_ms < 0 { "behind" } else { "ahead of" }, window_ms / 1000),
                "sign each request when it is sent, with a synchronized clock",
            ),
            HookRefusal::BeforeStart => error(StatusCode::UNAUTHORIZED, "before_start", "the request was signed before this desk started", "sign it again: a restart forgets the signatures it has seen, so older ones are refused"),
            HookRefusal::Replayed => error(StatusCode::CONFLICT, "replayed", "this exact signed request was already accepted", "a new request needs a new timestamp and signature"),
        }
    }
}

/// The webhook's own routes, outside the bearer-token gate.
pub fn hook_router() -> Router<Shared> {
    Router::new()
        .route(HOOK_PATH, post(hook_signals).fallback(method_not_allowed))
        .route(NEWS_PATH, post(hook_news).fallback(method_not_allowed))
        .route("/api/hook/v1/*rest", axum::routing::any(not_found))
}

async fn hook_signals(State(state): State<Shared>, request: Request) -> Response {
    let started = now_ms();
    let source = request
        .headers()
        .get(SOURCE_HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(clean_source);
    let response = admit_and_run(&state, request, false).await;
    let status = response.status().as_u16();
    let counter = if status < 400 {
        &state.ext.hook.accepted
    } else {
        &state.ext.hook.refused
    };
    counter.fetch_add(1, Ordering::Relaxed);
    let source = response
        .extensions()
        .get::<SourceTag>()
        .map(|s| s.0.clone())
        .or(source)
        .or_else(|| Some("webhook".into()));
    state.ext.record(Activity {
        t_ms: started,
        method: "POST".into(),
        path: HOOK_PATH.into(),
        source,
        scope: Some(Scope::Trade),
        status,
        reason: response.extensions().get::<Reason>().map(|r| r.0.clone()),
    });
    response
}

async fn admit_and_run(state: &Shared, request: Request, news: bool) -> Response {
    // read in a block of its own: no borrow of the request lives across an await
    let (browser, timestamp, presented, idempotency) = {
        let headers = request.headers();
        let header = |name: &str| {
            headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string)
        };
        (
            headers.contains_key(ORIGIN)
                || headers.keys().any(|k| k.as_str().starts_with("sec-fetch-")),
            header(TIMESTAMP_HEADER),
            header(SIGNATURE_HEADER),
            header(IDEMPOTENCY_HEADER),
        )
    };
    if browser {
        drop(drain_small_body(request).await);
        return error(
            StatusCode::FORBIDDEN,
            "browser_refused",
            "requests from web pages are refused: the webhook is for local programs only (CORS deny-all)",
            "send it from a script or a local relay, never from a browser page",
        );
    }
    let (on, window_s) = state
        .cfg
        .read()
        .map(|c| {
            (
                state.ext.enabled(&c) && c.extensions.webhook,
                c.extensions.webhook_window_s,
            )
        })
        .unwrap_or((false, DEFAULT_WINDOW_S));
    let secret = state.ext.hook.secret.read().ok().and_then(|s| s.clone());
    let Some(secret) = secret.filter(|_| on) else {
        drop(drain_small_body(request).await);
        return off();
    };
    let taken = state
        .ext
        .hook
        .bucket
        .lock()
        .map(|mut b| b.take(Instant::now()))
        .unwrap_or(Ok(()));
    if let Err(retry_ms) = taken {
        drop(drain_small_body(request).await);
        let mut response = error(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            format!("too many webhook requests: retry in {retry_ms} ms"),
            "the webhook takes 2 requests a second, bursts of 5",
        );
        if let Ok(value) = HeaderValue::from_str(&retry_ms.div_ceil(1000).max(1).to_string()) {
            response.headers_mut().insert(RETRY_AFTER, value);
        }
        return response;
    }
    let admitted = admit(state, Key::Webhook(secret.clone())).await;
    if content_length(&request).is_some_and(|length| length > HOOK_BODY_LIMIT as u64) {
        discard_oversized(request).await;
        return hook_too_large();
    }
    let body = match axum::body::to_bytes(request.into_body(), HOOK_BODY_LIMIT).await {
        Ok(body) => body,
        Err(_) => return hook_too_large(),
    };
    let window_ms = window_s.clamp(*WINDOW_RANGE_S.start(), *WINDOW_RANGE_S.end()) * 1000;
    if let Err(refusal) = state.ext.hook.verify(
        &secret,
        timestamp.as_deref(),
        presented.as_deref(),
        &body,
        now_ms(),
        window_ms,
    ) {
        return refusal.response();
    }
    let mut raw = match parse_json(&body) {
        Ok(raw) => raw,
        Err(response) => return response,
    };
    if news {
        return run_news(state, raw).await;
    }
    if let Some(key) = idempotency.map(|k| k.trim().to_string()) {
        match raw.get("signal_id").and_then(Value::as_str) {
            Some(id) if id != key => {
                return bad_request(
                    "Idempotency-Key and signal_id differ",
                    "send one of them, or the same value in both",
                )
            }
            Some(_) => {}
            None => match raw.as_object_mut() {
                Some(object) => {
                    object.insert("signal_id".into(), Value::String(key));
                }
                None => return bad_request("the body must be a JSON object", SIGNAL_HINT),
            },
        }
    }
    ADMITTED.scope(admitted, run_signal(state, raw)).await
}

pub(super) fn off() -> Response {
    error(
        StatusCode::NOT_FOUND,
        "disabled",
        "the webhook is off",
        "switch it on in Setup -> Extensions & API (the automation API must be on too)",
    )
}

/// The secret was changed between the signature's check and the send.
pub(super) fn secret_changed() -> Response {
    error(
        StatusCode::UNAUTHORIZED,
        "bad_signature",
        "the webhook secret was changed while this request was on its way: nothing was sent",
        HOOK_HINT,
    )
}

const NEWS_HINT: &str = "e.g. {\"headline\": \"ETF inflows hit a record\", \"source\": \"my-feed\", \"coins\": [\"BTC\"], \"id\": \"feed-1042\"}";

/// `POST /api/hook/v1/news`: the same signature, window, bucket and body limit as the signals.
async fn hook_news(State(state): State<Shared>, request: Request) -> Response {
    let started = now_ms();
    let response = admit_and_run(&state, request, true).await;
    let status = response.status().as_u16();
    let counter = if status < 400 {
        &state.ext.hook.accepted
    } else {
        &state.ext.hook.refused
    };
    counter.fetch_add(1, Ordering::Relaxed);
    state.ext.record(Activity {
        t_ms: started,
        method: "POST".into(),
        path: NEWS_PATH.into(),
        source: Some("news".into()),
        scope: Some(Scope::Read),
        status,
        reason: response.extensions().get::<Reason>().map(|r| r.0.clone()),
    });
    response
}

/// A signed headline for the News tab and the rules; it never trades by itself.
async fn run_news(state: &Shared, raw: Value) -> Response {
    if !hl_core::endpoints::reference_feeds_allowed() {
        return error(
            StatusCode::FORBIDDEN,
            "news_off",
            "News-to-Trade is off",
            "start KERF with --allow-reference-feeds",
        );
    }
    let params: crate::core::NewsParams = match serde_json::from_value(raw) {
        Ok(params) => params,
        Err(e) => return bad_request(format!("not a news item: {e}"), NEWS_HINT),
    };
    let answer = state
        .core
        .read()
        .await
        .request(ApiRequest::NewsAdd {
            params,
            test: false,
        })
        .await;
    match answer {
        Ok(data) => (StatusCode::OK, Json(json!({ "ok": true, "data": data }))).into_response(),
        Err(e) => bad_request(e, NEWS_HINT),
    }
}

fn hook_too_large() -> Response {
    error(
        StatusCode::PAYLOAD_TOO_LARGE,
        "payload_too_large",
        "the body is larger than 64 KiB",
        "a signal is a few hundred bytes of JSON",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "4f3c2b1a00112233445566778899aabbccddeeff00112233445566778899aabb";

    fn runtime(started_ms: u64) -> HookRuntime {
        HookRuntime::new(Some(SECRET.into()), started_ms)
    }

    #[test]
    fn the_signature_is_hmac_sha256_of_timestamp_dot_body() {
        // RFC 4231 test case 2 style check of the construction: key "Jefe" over the exact bytes
        let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(b"Jefe").unwrap();
        mac.update(b"what do ya want for nothing?");
        assert_eq!(
            hex_of(&mac.finalize().into_bytes()),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        let body = br#"{"signal_id":"tv-1","action":"cancel_all"}"#;
        let mut direct = <Hmac<Sha256> as Mac>::new_from_slice(SECRET.as_bytes()).unwrap();
        direct.update(b"1700000000000.");
        direct.update(body);
        assert_eq!(
            signature(SECRET, 1_700_000_000_000, body),
            format!("v1={}", hex_of(&direct.finalize().into_bytes()))
        );
    }

    #[test]
    fn a_signed_request_passes_once() {
        let hook = runtime(1_000);
        let body = b"{\"signal_id\":\"a\"}";
        let now = 5_000_000;
        let sig = signature(SECRET, now - 2_000, body);
        let ts = (now - 2_000).to_string();
        assert_eq!(
            hook.verify(SECRET, Some(&ts), Some(&sig), body, now, 30_000),
            Ok(())
        );
        assert_eq!(
            hook.verify(SECRET, Some(&ts), Some(&sig), body, now + 1_000, 30_000),
            Err(HookRefusal::Replayed)
        );
        // the same body signed at another moment is another request (its signal_id still
        // trades once: the signal book sees to that)
        let later = (now + 10).to_string();
        let sig2 = signature(SECRET, now + 10, body);
        assert_eq!(
            hook.verify(SECRET, Some(&later), Some(&sig2), body, now + 20, 30_000),
            Ok(())
        );
    }

    #[test]
    fn what_is_refused_and_why() {
        let hook = runtime(4_000_000);
        let body = b"{}";
        let now = 5_000_000;
        let ts = now.to_string();
        let sig = signature(SECRET, now, body);
        assert_eq!(
            hook.verify(SECRET, None, Some(&sig), body, now, 30_000),
            Err(HookRefusal::Missing)
        );
        assert!(matches!(
            hook.verify(SECRET, Some("12a"), Some(&sig), body, now, 30_000),
            Err(HookRefusal::Malformed(_))
        ));
        assert!(matches!(
            hook.verify(SECRET, Some(&ts), Some("sha256=00"), body, now, 30_000),
            Err(HookRefusal::Malformed(_))
        ));
        // another body, another secret, another timestamp under the same signature
        assert_eq!(
            hook.verify(SECRET, Some(&ts), Some(&sig), b"{ }", now, 30_000),
            Err(HookRefusal::BadSignature)
        );
        assert_eq!(
            hook.verify("other", Some(&ts), Some(&sig), body, now, 30_000),
            Err(HookRefusal::BadSignature)
        );
        assert_eq!(
            hook.verify(
                SECRET,
                Some(&(now + 1).to_string()),
                Some(&sig),
                body,
                now,
                30_000
            ),
            Err(HookRefusal::BadSignature)
        );
        // outside the window, both ways
        let old = now - 31_000;
        assert_eq!(
            hook.verify(
                SECRET,
                Some(&old.to_string()),
                Some(&signature(SECRET, old, body)),
                body,
                now,
                30_000
            ),
            Err(HookRefusal::Outside {
                skew_ms: -31_000,
                window_ms: 30_000
            })
        );
        let ahead = now + 31_000;
        assert!(matches!(
            hook.verify(
                SECRET,
                Some(&ahead.to_string()),
                Some(&signature(SECRET, ahead, body)),
                body,
                now,
                30_000
            ),
            Err(HookRefusal::Outside {
                skew_ms: 31_000,
                ..
            })
        ));
        // signed before this desk started, inside the window
        let before = 3_990_000;
        assert_eq!(
            hook.verify(
                SECRET,
                Some(&before.to_string()),
                Some(&signature(SECRET, before, body)),
                body,
                4_005_000,
                30_000
            ),
            Err(HookRefusal::BeforeStart)
        );
    }

    #[test]
    fn remembered_signatures_expire_with_their_window_and_stay_bounded() {
        let hook = runtime(0);
        let window = 5_000;
        for i in 0..(SEEN_MAX as u64 + 500) {
            let ts = 1_000_000 + i;
            let body = format!("{{\"n\":{i}}}");
            let sig = signature(SECRET, ts, body.as_bytes());
            assert_eq!(
                hook.verify(
                    SECRET,
                    Some(&ts.to_string()),
                    Some(&sig),
                    body.as_bytes(),
                    ts,
                    window
                ),
                Ok(())
            );
        }
        assert!(hook.seen.lock().unwrap().len() <= SEEN_MAX);
        // long after: everything expired
        let late = 2_000_000;
        let sig = signature(SECRET, late, b"{}");
        assert_eq!(
            hook.verify(
                SECRET,
                Some(&late.to_string()),
                Some(&sig),
                b"{}",
                late,
                window
            ),
            Ok(())
        );
        assert_eq!(hook.seen.lock().unwrap().len(), 1);
    }
}
