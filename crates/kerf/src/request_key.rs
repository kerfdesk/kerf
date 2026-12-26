// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! One press, one order, also when the answer is lost on its way back. A page that got no answer to an entry says so
//! and the person presses again: the core may have done the first one, and the second would be a second order.
//!
//! So the page gives each entry it sends a key ([`HEADER`]), and sends the same key when the person repeats an entry
//! that got no answer. The desk remembers a key for [`KEEP`]: the first request under it is done, and every other one
//! under it is answered with what the first was answered - an order placed or a refusal, word for word, with
//! [`REPEAT_HEADER`] beside it - and nothing is done a second time. A repeat that comes while the first is still at
//! work waits for it. The first runs to its end in a task of its own: a page that hangs up half way does not stop it,
//! and its answer is there for the repeat.
//!
//! A key belongs to one request: the same key with another route or another body is refused, and nothing is done.
//! Only the routes that enter have keys ([`ENTRY_ROUTES`], the page's list of the same name); anywhere else the
//! header says nothing. The keys live in memory: a desk that was started again remembers none.
//!
//! An entry goes only where its window shows. A window may be behind the desk: a ticket in a window of its own, pressed
//! while the desk goes from PAPER to LIVE, waits for the switch to end and would be done with real money. So a page
//! says with every entry what it shows ([`SHOWS_HEADER`]: the mode, the network and the account), and the desk holds
//! the entry to it twice: before the route is called, and once more where the request is handed to the core
//! ([`as_shown`], under the lock a switch takes), since a switch may end between the two. A window that shows
//! something else is told so in words and nothing is sent. Only entries are held to it: a cancel, a close or a stop
//! is done whatever the window shows. A client that sends no such header (the automation API, a script) is answered
//! as before.

use crate::api::Shared;
use crate::config::ExecMode;
use axum::body::{Body, Bytes};
use axum::extract::{Request, State};
use axum::http::header::CONTENT_TYPE;
use axum::http::{HeaderName, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use hl_core::signing::Address;
use hl_core::Network;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::watch;

/// The header a page names its request with.
pub const HEADER: &str = "x-kerf-request";
/// On an answer that is the first one's again: nothing was done for this request.
pub const REPEAT_HEADER: &str = "x-kerf-repeat";
/// The header a window says what it shows with: `<mode> <network> <account>`, `-` for no account.
pub const SHOWS_HEADER: &str = "x-kerf-shows";
/// How long a key is remembered, from the first request under it.
pub const KEEP: Duration = Duration::from_secs(120);
/// No more keys than this are remembered: the oldest goes first.
const MOST: usize = 2048;
/// The body of a request with a key is read whole: axum's own limit for a JSON body.
const BODY_LIMIT: usize = 2 * 1024 * 1024;

/// The routes that open a position or start something that will: the page's `ENTRY_ROUTES` (ui/src/pressGuard.ts),
/// which a test holds this list to.
pub const ENTRY_ROUTES: &[&str] = &[
    "/api/basket",
    "/api/bots/sample",
    "/api/chase/start",
    "/api/chase/take",
    "/api/copy/start",
    "/api/desks/start",
    "/api/entry/start",
    "/api/iceberg/start",
    "/api/ladder/start",
    "/api/news/test",
    "/api/oneclick/order",
    "/api/order/limit",
    "/api/order/market",
    "/api/pairs/start",
    "/api/positions/reverse",
    "/api/proposals/:id/confirm",
    "/api/script/strategy/start",
    "/api/twap/start",
];

/// Whether a path is one of [`ENTRY_ROUTES`] (`:id` stands for one segment).
pub fn is_entry(path: &str) -> bool {
    let same = |route: &str| {
        let (mut a, mut b) = (route.split('/'), path.split('/'));
        loop {
            match (a.next(), b.next()) {
                (None, None) => return true,
                (Some(want), Some(got))
                    if want == got || (want.starts_with(':') && !got.is_empty()) => {}
                _ => return false,
            }
        }
    };
    ENTRY_ROUTES.iter().any(|route| same(route))
}

/// A key as a page makes it: 16 to 64 letters, digits, `-` or `_`.
fn well_formed(key: &str) -> bool {
    (16..=64).contains(&key.len())
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// What a request was answered.
pub(crate) struct Answer {
    status: StatusCode,
    kind: Option<HeaderValue>,
    body: Bytes,
}

impl Answer {
    async fn read(response: Response) -> Answer {
        let status = response.status();
        let kind = response.headers().get(CONTENT_TYPE).cloned();
        match axum::body::to_bytes(response.into_body(), usize::MAX).await {
            Ok(body) => Answer { status, kind, body },
            Err(_) => Answer::words(
                StatusCode::INTERNAL_SERVER_ERROR,
                "request_key: the answer could not be read. Look at your orders and positions before you send it again.",
            ),
        }
    }

    fn words(status: StatusCode, text: &str) -> Answer {
        let body = json!({ "ok": false, "error": text }).to_string();
        Answer {
            status,
            kind: Some(HeaderValue::from_static("application/json")),
            body: Bytes::from(body),
        }
    }

    fn response(&self, again: bool) -> Response {
        let mut response = (self.status, self.body.clone()).into_response();
        let headers = response.headers_mut();
        match &self.kind {
            Some(kind) => headers.insert(CONTENT_TYPE, kind.clone()),
            None => headers.remove(CONTENT_TYPE),
        };
        if again {
            headers.insert(
                HeaderName::from_static(REPEAT_HEADER),
                HeaderValue::from_static("1"),
            );
        }
        response
    }
}

type Said = Option<Arc<Answer>>;

struct Kept {
    since: Instant,
    /// the route and the body the key was sent with
    what: [u8; 32],
    answer: watch::Receiver<Said>,
}

/// What a request with a key is to the desk.
pub(crate) enum Begin {
    /// the first under its key: it is done, and what it was answered is told here
    First(watch::Sender<Said>),
    /// done, or being done, under this key
    Again(watch::Receiver<Said>),
    /// the key was sent with another request
    Other,
}

/// The keys the desk remembers.
#[derive(Default)]
pub struct RequestKeys {
    kept: Mutex<HashMap<String, Kept>>,
}

impl RequestKeys {
    pub(crate) fn begin(&self, key: &str, what: [u8; 32], now: Instant) -> Begin {
        let mut kept = self
            .kept
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        kept.retain(|_, one| now.saturating_duration_since(one.since) < KEEP);
        if let Some(one) = kept.get(key) {
            return match one.what == what {
                true => Begin::Again(one.answer.clone()),
                false => Begin::Other,
            };
        }
        if kept.len() >= MOST {
            let oldest = kept.iter().min_by_key(|(_, one)| one.since);
            if let Some(key) = oldest.map(|(key, _)| key.clone()) {
                kept.remove(&key);
            }
        }
        let (tell, answer) = watch::channel(None);
        let one = Kept {
            since: now,
            what,
            answer,
        };
        kept.insert(key.to_string(), one);
        Begin::First(tell)
    }
}

/// The route and the body of a request, as one number.
pub(crate) fn what_of(path: &str, body: &[u8]) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update((path.len() as u64).to_be_bytes());
    hash.update(path.as_bytes());
    hash.update(body);
    hash.finalize().into()
}

/// What the window that sent an entry showed when it was pressed.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Shown {
    mode: ExecMode,
    network: Network,
    account: Option<String>,
}

fn mode_word(mode: ExecMode) -> &'static str {
    match mode {
        ExecMode::Live => "LIVE",
        ExecMode::Paper => "PAPER",
    }
}

fn account_words(account: Option<&str>) -> String {
    match account {
        // the ends of an address are what a page shows of it
        Some(a) if a.len() > 12 => format!("account {}...{}", &a[..6], &a[a.len() - 4..]),
        Some(a) => format!("account {a}"),
        None => "no account".into(),
    }
}

impl Shown {
    pub(crate) fn read(said: &str) -> Option<Shown> {
        let mut words = said.split_ascii_whitespace();
        let mode = serde_json::from_value(json!(words.next()?)).ok()?;
        let network = serde_json::from_value(json!(words.next()?)).ok()?;
        let account = match words.next()? {
            "-" => None,
            address => Some(Address::from_hex(address).ok()?.to_hex()),
        };
        words.next().is_none().then_some(Shown {
            mode,
            network,
            account,
        })
    }

    /// Why an entry of this window is not for a desk in this mode, on this network and account. None: it is.
    pub(crate) fn differs(
        &self,
        mode: ExecMode,
        network: Network,
        account: Option<&str>,
    ) -> Option<String> {
        if self.mode != mode {
            let (shown, now) = (mode_word(self.mode), mode_word(mode));
            return Some(format!(
                "This window shows {shown}, the desk is {now} now. Nothing was sent."
            ));
        }
        if self.network != network {
            let shown = self.network.to_string().to_uppercase();
            let now = network.to_string().to_uppercase();
            return Some(format!(
                "This window shows {shown}, the desk is on {now} now. Nothing was sent."
            ));
        }
        if self.account.as_deref() != account {
            let shown = account_words(self.account.as_deref());
            let now = account_words(account);
            return Some(format!(
                "This window shows {shown}, the desk trades {now} now. Nothing was sent."
            ));
        }
        None
    }

    fn differs_from(&self, state: &Shared, mode: ExecMode, network: Network) -> Option<String> {
        let account = state
            .cfg
            .read()
            .ok()
            .and_then(|cfg| cfg.account_address(network))
            .map(|address| address.to_hex());
        self.differs(mode, network, account.as_deref())
    }
}

tokio::task_local! {
    /// what the window of the entry that is being done shows, and the desk it was sent to
    static SHOWN: (Shown, Shared);
}

/// Does `work` as the entry of a window that shows `shown`.
pub(crate) async fn showing<F: std::future::Future>(
    shown: Option<Shown>,
    state: Shared,
    work: F,
) -> F::Output {
    match shown {
        Some(shown) => SHOWN.scope((shown, state), work).await,
        None => work.await,
    }
}

/// Called where a request is handed to a core, with that core's mode and network: the entry of a window that shows
/// another mode, network or account is refused here, whatever happened since its route was called. Outside an entry
/// that said what its window shows this is `Ok`.
pub(crate) fn as_shown(mode: ExecMode, network: Network) -> Result<(), String> {
    let differs = SHOWN.try_with(|(shown, state)| shown.differs_from(state, mode, network));
    match differs {
        Ok(Some(why)) => Err(why),
        _ => Ok(()),
    }
}

fn refused(status: StatusCode, text: &str) -> Response {
    (status, Json(json!({ "ok": false, "error": text }))).into_response()
}

const NO_ANSWER: &str = "request_key: the first request under this key ended without an answer. Look at your orders and positions before you send it again.";

/// The layer: an entry goes only where its window shows, and an entry with a key is done once (see the module). It
/// stands inside the checks of the page's session.
pub async fn once(State(state): State<Shared>, request: Request, next: Next) -> Response {
    if request.method() != Method::POST || !is_entry(request.uri().path()) {
        return next.run(request).await;
    }
    let shown = match request.headers().get(SHOWS_HEADER) {
        None => None,
        Some(said) => match said.to_str().ok().and_then(Shown::read) {
            Some(shown) => Some(shown),
            None => {
                return refused(
                    StatusCode::BAD_REQUEST,
                    "This window did not say what it shows in words KERF knows. Nothing was sent: reload the window.",
                )
            }
        },
    };
    if let Some(shown) = &shown {
        // a switch that is under way is waited for here, as the route itself would wait for it
        let (mode, network) = {
            let core = state.core.read().await;
            (core.exec_mode, core.network)
        };
        if let Some(why) = shown.differs_from(&state, mode, network) {
            return refused(StatusCode::BAD_REQUEST, &why);
        }
    }
    let Some(key) = request.headers().get(HEADER).cloned() else {
        return showing(shown, state, next.run(request)).await;
    };
    let Some(key) = key.to_str().ok().filter(|key| well_formed(key)) else {
        return refused(
            StatusCode::BAD_REQUEST,
            "request_key: the key of this request is not one KERF's page makes. Nothing was sent.",
        );
    };
    let key = key.to_string();
    let (parts, body) = request.into_parts();
    let Ok(body) = axum::body::to_bytes(body, BODY_LIMIT).await else {
        return refused(
            StatusCode::PAYLOAD_TOO_LARGE,
            "request_key: the request is larger than 2 MB. Nothing was sent.",
        );
    };
    let what = what_of(parts.uri.path(), &body);
    match state.request_keys.begin(&key, what, Instant::now()) {
        Begin::Other => refused(
            StatusCode::CONFLICT,
            "request_key: this key was sent with another request. Nothing was sent: look at your orders, then press again.",
        ),
        Begin::Again(mut answer) => {
            let said = loop {
                if let Some(said) = answer.borrow_and_update().clone() {
                    break Some(said);
                }
                if answer.changed().await.is_err() {
                    break answer.borrow().clone();
                }
            };
            match said {
                Some(said) => said.response(true),
                None => refused(StatusCode::INTERNAL_SERVER_ERROR, NO_ANSWER),
            }
        }
        Begin::First(tell) => {
            let request = Request::from_parts(parts, Body::from(body));
            // a task of its own: a page that hangs up does not stop it half way, and its answer is kept
            let work = tokio::spawn(async move {
                let done = showing(shown, state, next.run(request)).await;
                let answer = Arc::new(Answer::read(done).await);
                tell.send_replace(Some(answer.clone()));
                answer
            });
            match work.await {
                Ok(answer) => answer.response(false),
                Err(_) => refused(StatusCode::INTERNAL_SERVER_ERROR, NO_ANSWER),
            }
        }
    }
}

#[cfg(test)]
#[path = "request_key_tests.rs"]
mod tests;
