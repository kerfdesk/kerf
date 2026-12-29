// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The Hyperliquid-shaped door for bots (T-034, stage 1).
//!
//! A bot written for the official Python SDK changes one line:
//! `base_url = "http://127.0.0.1:<port>/hl/<token>"`. The SDK posts `/info` and `/exchange`
//! there in the exchange's own format (and `/ws`, see the notes in `docs/bots.md`).
//!
//! * The signature, the nonce and the wallet the bot signs with are ignored: the desk signs with
//!   the agent key of its own store, after the rules of the bot's grant, the desk's gates, the
//!   rate guard and its cloid book (`core_bots.rs`). A bot never holds a key of the account.
//! * Local only (the desk's own Host check), never from a browser page (Origin / Sec-Fetch
//!   refuse), and only while the automation API is on: a bot is no way round that switch.
//! * The token is in the path so that no request code changes. It is shown once when the bot
//!   is made, kept as a SHA-256 (`bots.rs`), and masked wherever a path is written down.
//! * One bucket per bot (20 requests a second, bursts of 40) on top of the desk's own limits.
//! * `/info` of the account is the desk's own state, the rest is Hyperliquid's public data,
//!   asked through the desk's client; `vaultAddress` is refused (a subaccount is the desk's).

#![allow(clippy::result_large_err)]

use crate::api::Shared;
use crate::bot_wall::Limits;
use crate::bots::{BotGrant, BotMode};
use crate::core::ApiRequest;
use crate::ext_api::Bucket;
use crate::strict::{self, asked, Strict};

/// What a bot's request carries as the extension cap: none (0 = no cap in the bots' checks). A bot's largest order is its own `max_order_usd`.
const NO_CAP: f64 = 0.0;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::header::{ORIGIN, RETRY_AFTER};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use hl_core::ws_hub::HubEvent;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const BODY_LIMIT: usize = 1024 * 1024;
const BOT_RATE: (f64, f64) = (20.0, 40.0);

fn buckets() -> &'static Mutex<HashMap<u32, Bucket>> {
    static BUCKETS: OnceLock<Mutex<HashMap<u32, Bucket>>> = OnceLock::new();
    BUCKETS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The SDK reads `code` and `msg` of an error body.
fn refuse(status: StatusCode, code: &str, msg: &str) -> Response {
    (status, Json(json!({ "code": code, "msg": msg }))).into_response()
}

/// Lets a request in: the bot of its token, or the refusal.
fn admit(state: &Shared, token: &str, headers: &HeaderMap) -> Result<BotGrant, Response> {
    admit_as(state, token, headers, false)
}

/// A WebSocket library of a bot may send an `Origin` of the address it connects to; a page of
/// another origin, or any browser (it sends `sec-fetch-*`), is refused as on the other routes.
fn same_origin(headers: &HeaderMap) -> bool {
    let (Some(origin), Some(host)) = (
        headers.get(ORIGIN).and_then(|v| v.to_str().ok()),
        headers
            .get(axum::http::header::HOST)
            .and_then(|v| v.to_str().ok()),
    ) else {
        return false;
    };
    origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))
        .is_some_and(|authority| authority.eq_ignore_ascii_case(host))
}

/// Is this request a web page's? A browser sends `Origin` on a cross-origin fetch and, with or
/// without it, `Sec-Fetch-Site` and `Sec-Fetch-Dest` on everything a page loads. A local program
/// sends neither. Node's built-in `fetch` sends `Sec-Fetch-Mode` alone: a bot written in
/// TypeScript is not a page, and the door lets it in (`/api/ext/v1` and the webhook keep the
/// stricter rule of their documentation: any `Sec-Fetch-*`).
fn from_web_page(headers: &HeaderMap) -> bool {
    headers.contains_key(ORIGIN)
        || ["sec-fetch-site", "sec-fetch-dest", "sec-fetch-user"]
            .iter()
            .any(|name| headers.contains_key(*name))
}

fn admit_as(
    state: &Shared,
    token: &str,
    headers: &HeaderMap,
    socket: bool,
) -> Result<BotGrant, Response> {
    // A socket library may send `Origin` (of the address it connects to) and `sec-fetch-*`; a page of
    // another site cannot (its Origin is its own, and its `sec-fetch-site` says so).
    let foreign_site = headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v != "none" && v != "same-origin");
    let refused = if socket {
        (headers.contains_key(ORIGIN) && !same_origin(headers)) || foreign_site
    } else {
        from_web_page(headers)
    };
    if refused {
        return Err(refuse(
            StatusCode::FORBIDDEN,
            "browser_refused",
            "requests from web pages are refused: the door is for local programs only",
        ));
    }
    let on = state
        .cfg
        .read()
        .map(|c| state.ext.enabled(&c))
        .unwrap_or(false);
    if !on {
        return Err(refuse(
            StatusCode::NOT_FOUND,
            "disabled",
            "the local automation API is off: switch it on in Setup -> Extensions & API",
        ));
    }
    // a sandbox takes the token's rights from the desk that passed the request on
    if let Some(grant) = sandbox_grant(state, token, headers) {
        return Ok(grant);
    }
    let Some(mut grant) = state.bots.find(token) else {
        unknown_token_seen(hl_core::now_ms());
        return Err(refuse(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "unknown bot token",
        ));
    };
    // the desk's hold, for a world that is another process (a sandbox has flags of its own)
    grant.kept.pause_all = state.ext.flags.is_paused();
    keep_days_from_now(state);
    Ok(grant)
}

/// How often the desk writes down what each bot has lost today.
const KEEP_DAYS_EVERY: Duration = Duration::from_secs(1);
/// A sandbox is another process: it is asked every this many looks.
const SANDBOX_EVERY: u64 = 5;

/// From the first request of a bot on, the desk asks each bot's world once a second what the bot has lost today and
/// whether that stopped it, and writes it into the bots' file when it changed (`BotBook::keep_day`). A PAPER account
/// starts anew with the process: without the file a restart of the desk gave a bot its whole daily loss again, and
/// let a bot go on that its limit had stopped. Ends with the desk.
fn keep_days_from_now(state: &Shared) {
    if state.sandbox_secret.is_some() || !state.bots.keeper_starts() {
        return;
    }
    let desk = std::sync::Arc::downgrade(state);
    tokio::spawn(async move {
        let mut beat = tokio::time::interval(KEEP_DAYS_EVERY);
        beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut looks = 0u64;
        loop {
            beat.tick().await;
            let Some(state) = desk.upgrade() else {
                return;
            };
            looks += 1;
            keep_days(&state, looks.is_multiple_of(SANDBOX_EVERY)).await;
        }
    });
}

/// One look of [`keep_days_from_now`]. `sandboxes`: the bots of a sandbox that runs are asked too.
async fn keep_days(state: &Shared, sandboxes: bool) {
    for mut grant in state.bots.list() {
        // a sandbox hears of PAUSE BOTS with the grant, also from a bot that sends nothing itself
        grant.kept.pause_all = state.ext.flags.is_paused();
        let Some(day) = day_in_world(state, &grant, sandboxes).await else {
            continue;
        };
        let today = hl_core::now_ms() / 86_400_000;
        if let Err(e) = state.bots.keep_day(&grant, today, day.0, day.1) {
            tracing::warn!("what {} lost today could not be written: {e}", grant.name);
        }
    }
}

/// (what the bot has lost today, whether its daily loss stopped it), as its world says now. None: the world does
/// not know (a price is missing), or it is a sandbox that is not asked this time. No sandbox is started for it.
async fn day_in_world(state: &Shared, grant: &BotGrant, sandboxes: bool) -> Option<(f64, bool)> {
    let body = json!({ "type": "kerfLimits", "user": "0x0", "kerfGateway": true });
    let desk_live = state.core.read().await.exec_mode == crate::config::ExecMode::Live;
    let here =
        grant.mode == BotMode::Live || (grant.mode == BotMode::Paper && !desk_live && !grant.chaos);
    let answer = if here {
        let grant = grant.clone();
        let core = state.core.read().await;
        core.request(ApiRequest::BotInfo { grant, body })
            .await
            .ok()?
    } else {
        // a tape starts from its beginning with its sandbox: its day is the tape's, nothing is carried
        if !sandboxes || grant.mode != BotMode::Paper || !state.sandbox.is_running().await {
            return None;
        }
        let (base, secret) = sandbox_of(state, grant).await?.ok()?;
        let answer = pass_on_now(
            &base,
            &secret,
            &grant.token_sha256,
            "info",
            grant,
            Bytes::from(body.to_string()),
        )
        .await;
        if !answer.status().is_success() {
            return None;
        }
        let bytes = axum::body::to_bytes(answer.into_body(), 1 << 22)
            .await
            .ok()?;
        serde_json::from_slice::<Value>(&bytes).ok()?
    };
    let day = &answer["day"];
    Some((day["lost_usd"].as_f64()?, day["stopped"] == true))
}

/// When the door was last asked with a token no bot has (a typo in a token looks like silence otherwise).
fn unknown_tokens() -> &'static Mutex<std::collections::VecDeque<u64>> {
    static SEEN: OnceLock<Mutex<std::collections::VecDeque<u64>>> = OnceLock::new();
    SEEN.get_or_init(Default::default)
}

fn unknown_token_seen(now_ms: u64) {
    if let Ok(mut seen) = unknown_tokens().lock() {
        seen.push_back(now_ms);
        while seen.len() > 1_000 || seen.front().is_some_and(|t| *t + 60_000 < now_ms) {
            seen.pop_front();
        }
    }
}

/// Requests with an unknown token in the last minute.
fn unknown_tokens_last_minute(now_ms: u64) -> usize {
    unknown_tokens()
        .lock()
        .map(|seen| seen.iter().filter(|t| **t + 60_000 >= now_ms).count())
        .unwrap_or(0)
}

/// The rights a request passed on by the desk that started this sandbox carries: only with the
/// sandbox's secret, and only for the token they were given to.
///
/// A sandbox is a PAPER desk for PAPER and REPLAY tokens. The secret comes with the environment of the process, and a
/// process that has it there and trades LIVE is no sandbox: rights that somebody wrote into a header would place real
/// orders with no token the person ever made. So no rights are taken this way while the desk is LIVE, and none for
/// LIVE.
fn sandbox_grant(state: &Shared, token: &str, headers: &HeaderMap) -> Option<BotGrant> {
    let own = state.sandbox_secret.as_deref()?;
    let said = headers.get(crate::sandbox::SECRET_HEADER)?.to_str().ok()?;
    if !crate::ext_api::constant_time_eq(own.as_bytes(), said.as_bytes()) {
        return None;
    }
    let grant: BotGrant =
        serde_json::from_str(headers.get(crate::sandbox::GRANT_HEADER)?.to_str().ok()?).ok()?;
    // (a core that is being changed this moment is not known to be PAPER)
    let paper = state
        .core
        .try_read()
        .is_ok_and(|core| core.exec_mode != crate::config::ExecMode::Live);
    if !paper || grant.mode == BotMode::Live {
        return None;
    }
    // the token, or its hash when the desk itself asks (a move of the bot between worlds)
    let hash = crate::bots::hash_token(token);
    let same =
        |a: &str| crate::ext_api::constant_time_eq(grant.token_sha256.as_bytes(), a.as_bytes());
    (same(&hash) || same(token)).then_some(grant)
}

/// The recording a REPLAY token plays: a name in the desk's recordings folder, and its market.
pub(crate) fn tape_of(
    dir: &std::path::Path,
    name: &str,
) -> Result<(std::path::PathBuf, String), String> {
    let path = crate::l2rec::find(
        &dir.join(crate::l2rec::SUBDIR),
        crate::l2rec::samples_dir().as_deref(),
        name,
    )?;
    let info = crate::l2fmt::inspect(&path)?;
    if info.books == 0 {
        return Err(format!(
            "the recording {name} holds no book: there is nothing to trade on"
        ));
    }
    Ok((path, info.market))
}

/// Where a request of this bot goes instead of this desk: the sandbox, for a PAPER token while
/// this desk is LIVE, and the sandbox of its tape for a REPLAY token. `None`: it is this desk's.
async fn sandbox_of(
    state: &Shared,
    grant: &BotGrant,
) -> Option<Result<(String, String), Response>> {
    if grant.mode == BotMode::Live || state.sandbox_secret.is_some() {
        return None;
    }
    let (mode, network) = {
        let core = state.core.read().await;
        (core.exec_mode, core.network)
    };
    if grant.mode == BotMode::Paper && mode != crate::config::ExecMode::Live && !grant.chaos {
        return None;
    }
    let dir = state.cfg.read().ok()?.dir();
    let tape = match (grant.mode, grant.tape.as_deref()) {
        // (the file is read only when the token is made or moved)
        (BotMode::Replay, Some(name)) => {
            let samples = crate::l2rec::samples_dir();
            match crate::l2rec::find(&dir.join(crate::l2rec::SUBDIR), samples.as_deref(), name) {
                Ok(path) => Some(path),
                Err(e) => {
                    return Some(Err(refuse(
                        StatusCode::NOT_FOUND,
                        "tape",
                        &format!("REPLAY: {e}"),
                    )))
                }
            }
        }
        (BotMode::Replay, None) => {
            return Some(Err(refuse(
                StatusCode::CONFLICT,
                "tape",
                "REPLAY: this token names no recording",
            )))
        }
        _ => None,
    };
    Some(
        state
            .sandbox
            .reach(&dir, network, state.addr, tape.as_deref())
            .await
            .map_err(|e| {
                let what = match tape {
                    Some(_) => "the sandbox of this token's tape is not running",
                    None if mode == crate::config::ExecMode::Live => {
                        "this desk is LIVE and the PAPER sandbox for this token is not running"
                    }
                    None => "the PAPER sandbox this token plays Chaos in is not running",
                };
                refuse(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "sandbox",
                    &format!("{what}: {e}"),
                )
            }),
    )
}

/// Chaos for this bot here: a sandbox whose core is PAPER, and a token that asked for it.
async fn chaos_for(
    state: &Shared,
    grant: &BotGrant,
) -> Option<std::sync::Arc<crate::chaos::Chaos>> {
    let chaos = state
        .chaos
        .clone()
        .filter(|_| grant.chaos && grant.mode != BotMode::Live)?;
    if state.core.read().await.exec_mode != crate::config::ExecMode::Paper {
        return None;
    }
    chaos.align(grant.id, grant.checklist_from_ms);
    Some(chaos)
}

/// The request as it came, to the sandbox; its answer as it came back.
async fn pass_on(
    base: &str,
    secret: &str,
    token: &str,
    path: &str,
    grant: &BotGrant,
    body: Bytes,
) -> Response {
    let started = Instant::now();
    let answer = pass_on_now(base, secret, token, path, grant, body).await;
    crate::gate_meter::upstream(started.elapsed());
    answer
}

async fn pass_on_now(
    base: &str,
    secret: &str,
    token: &str,
    path: &str,
    grant: &BotGrant,
    body: Bytes,
) -> Response {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    let client = CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap_or_default()
    });
    let sent = client
        .post(format!("http://{base}/hl/{token}/{path}"))
        .header("content-type", "application/json")
        .header(crate::sandbox::SECRET_HEADER, secret)
        .header(
            crate::sandbox::GRANT_HEADER,
            serde_json::to_string(grant).unwrap_or_default(),
        )
        .body(body)
        .send()
        .await;
    match sent {
        Ok(answer) => {
            let status =
                StatusCode::from_u16(answer.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let retry = answer.headers().get("retry-after").cloned();
            let text = answer.bytes().await.unwrap_or_default();
            let mut response =
                (status, [("content-type", "application/json")], text).into_response();
            if let Some(retry) = retry.and_then(|v| HeaderValue::from_bytes(v.as_bytes()).ok()) {
                response.headers_mut().insert(RETRY_AFTER, retry);
            }
            response
        }
        // in our own words: the client's error names the address it asked, and the token is in it
        Err(e) => {
            let how = if e.is_timeout() {
                "did not answer in 15 s"
            } else if e.is_connect() {
                "is not running or is just starting"
            } else {
                "broke the connection off"
            };
            let what = format!("the PAPER sandbox {how}: nothing is known of this request, ask again in a few seconds");
            refuse(StatusCode::BAD_GATEWAY, "sandbox", &what)
        }
    }
}

/// The longest a read of a bot waits inside the gateway for a limit; past it the bot is told when to come back.
const READ_WAIT: Duration = Duration::from_secs(2);
/// The same in the first minute of a bot (`START_READ_MS`): a library loading its markets at its start
/// takes a 429 for the end of its run (Freqtrade stops), so it waits longer at the door instead.
/// (owner 20.12) under the timeout of a client (ccxt: 10 s): a wait the client gives up on is worse than a 429
const START_READ_WAIT: Duration = Duration::from_secs(8);
const START_READ_MS: u64 = 60_000;
/// A bot not heard for this long starts again when it comes back.
const AWAY_READ_MS: u64 = 10 * 60_000;

fn read_starts() -> &'static Mutex<HashMap<u32, (u64, u64)>> {
    static STARTS: OnceLock<Mutex<HashMap<u32, (u64, u64)>>> = OnceLock::new();
    STARTS.get_or_init(Default::default)
}

/// How long this read of the bot may wait at the door: longer in its first minute.
fn read_wait(bot: u32, now_ms: u64) -> Duration {
    let mut starts = read_starts()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let (began, last) = starts.entry(bot).or_insert((now_ms, now_ms));
    if now_ms.saturating_sub(*last) > AWAY_READ_MS {
        *began = now_ms;
    }
    *last = now_ms;
    if now_ms.saturating_sub(*began) < START_READ_MS {
        START_READ_WAIT
    } else {
        READ_WAIT
    }
}
/// The same for an order: a price is old soon. A cancel waits for nothing.
const ORDER_WAIT: Duration = Duration::from_millis(500);

/// One request of the bot's own rate (`BOT_RATE`), waited for up to `most`: how long it took, or `429`.
async fn turn(bot: u32, most: Duration) -> Result<Duration, Response> {
    let started = Instant::now();
    loop {
        let taken = buckets()
            .lock()
            .map(|mut map| {
                map.entry(bot)
                    .or_insert_with(|| Bucket::new(BOT_RATE))
                    .take(Instant::now())
            })
            .unwrap_or(Ok(()));
        let Err(retry_ms) = taken else {
            crate::gate_meter::waited(started.elapsed());
            return Ok(started.elapsed());
        };
        let wait = Duration::from_millis(retry_ms.max(1));
        if started.elapsed() + wait > most {
            crate::gate_meter::waited(started.elapsed());
            let mut response = (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({
                    "code": "rate_limited",
                    "msg": format!("too many requests from this bot: retry in {retry_ms} ms"),
                    "retry_after_ms": retry_ms,
                })),
            )
                .into_response();
            if let Ok(v) = HeaderValue::from_str(&retry_ms.div_ceil(1000).max(1).to_string()) {
                response.headers_mut().insert(RETRY_AFTER, v);
            }
            return Err(response);
        }
        tokio::time::sleep(wait).await;
    }
}

/// What takes an order away never waits for the orders before it.
fn goes_first(action: &Value) -> bool {
    matches!(
        action["type"].as_str(),
        Some(
            "cancel"
                | "cancelByCloid"
                | "scheduleCancel"
                | "kerfExit"
                | "kerfIntentCancel"
                | "kerfStop"
                | "kerfRemoved"
        )
    )
}

/// How long a read the budget held back has to wait; none: it was something else.
fn budget_wait(error: &str) -> Option<Duration> {
    let retry_ms: u64 = error
        .strip_prefix(crate::core::BUDGET_MARK)?
        .split('|')
        .next()?
        .parse()
        .ok()?;
    Some(Duration::from_millis(retry_ms.max(50)))
}

/// `429 {retry_after_ms, budget}` (owner 20.12: never silent): the body says in words whose reads filled the minute (this
/// bot past the bots' share, or the address's minute busy), the bot's journal gets a line `throttled` (one a half-minute,
/// counted) and the Bots screen marks it THROTTLED for a minute. Hyperliquid never sees the excess.
fn budget_refusal(bot: u32, text: &str) -> Response {
    let n: Vec<u64> = text.split('|').filter_map(|x| x.parse().ok()).collect();
    let at = |i: usize, or: u64| n.get(i).copied().unwrap_or(or);
    let (retry, used, cap, limit, mine, share) = (
        at(0, 1000),
        at(1, 0),
        at(2, 1200),
        at(3, 720),
        at(4, 0),
        at(5, 720),
    );
    let secs = retry.div_ceil(1000).max(1);
    let bots = at(6, mine);
    // a limit at the share or under it: the bots spent their share; above it (all reads up to what the desk keeps): busy
    let msg = if limit <= share && bots > mine {
        format!("KERF: the bots together used {bots} of their {share} weight this minute (this bot {mine}), retry in {secs} s")
    } else if limit <= share {
        format!("KERF: this bot used {mine} of {share} weight this minute, retry in {secs} s")
    } else if crate::sandbox::secret().is_some() {
        format!("KERF: this sandbox read {used} of its {cap} weight this minute, mostly the market's description (this bot {mine}), retry in {secs} s")
    } else {
        format!(
            "KERF: this address's minute is busy ({used} of {cap} weight, {} kept for the desk's orders); this bot used {mine} of {share}, retry in {secs} s",
            cap.saturating_sub(limit)
        )
    };
    journal_throttled(bot, &msg);
    let mut response = (
        StatusCode::TOO_MANY_REQUESTS,
        Json(json!({
            "code": "budget",
            "msg": msg,
            "retry_after_ms": retry,
            "budget": { "used": used, "cap": cap, "bots_share": share, "bot_used": mine },
        })),
    )
        .into_response();
    if let Ok(v) = HeaderValue::from_str(&secs.to_string()) {
        response.headers_mut().insert(RETRY_AFTER, v);
    }
    response
}

/// The journal's line of a held-back read: a new one at most every 30 s, the ones between counted on it.
fn journal_throttled(bot: u32, msg: &str) {
    let now = hl_core::now_ms();
    let words = msg.trim_start_matches("KERF: ");
    if let Ok(mut all) = journals().lock() {
        let kept = all.entry(bot).or_default();
        if let Some(last) = kept
            .iter_mut()
            .rev()
            .find(|j| j["rule"] == "throttled")
            .filter(|j| now.saturating_sub(j["first_ms"].as_u64().unwrap_or(0)) < 30_000)
        {
            let times = last["times"].as_u64().unwrap_or(1) + 1;
            last["times"] = json!(times);
            last["at_ms"] = json!(now);
            last["text"] = json!(format!("throttled ×{times}: {words}"));
            return;
        }
        kept.push_back(json!({ "at_ms": now, "first_ms": now, "times": 1, "kind": "event", "rule": "throttled", "text": format!("throttled: {words}") }));
        while kept.len() > REFUSALS_KEPT {
            kept.pop_front();
        }
    }
}

fn parse(body: &Bytes) -> Result<Value, Response> {
    if body.len() > BODY_LIMIT {
        return Err(refuse(
            StatusCode::PAYLOAD_TOO_LARGE,
            "too_large",
            "the body is over 1 MiB",
        ));
    }
    serde_json::from_slice(body).map_err(|e| {
        refuse(
            StatusCode::BAD_REQUEST,
            "bad_json",
            &format!("the body is not JSON: {e}"),
        )
    })
}

/// A bot's read without the desk's mark `kerfGateway`.
fn unmarked(body: Bytes) -> Bytes {
    if !body.windows(11).any(|w| w == b"kerfGateway") {
        return body;
    }
    match serde_json::from_slice::<Value>(&body) {
        Ok(Value::Object(mut fields)) => {
            fields.remove("kerfGateway");
            Bytes::from(Value::Object(fields).to_string())
        }
        _ => body,
    }
}

async fn asked(state: &Shared, request: ApiRequest) -> Result<Value, String> {
    let started = Instant::now();
    let core = state.core.read().await;
    let epoch = core.epoch();
    let answer = crate::core::ADMITTED_EPOCH
        .scope(epoch, core.request_admitted(request))
        .await;
    crate::gate_meter::upstream(started.elapsed());
    answer
}

/// The client a bot says it is, from its `User-Agent`.
fn client_of(headers: &HeaderMap) -> Option<String> {
    headers
        .get(axum::http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .and_then(crate::gate_meter::client_name)
}

/// What Hyperliquid would count for a request (its weight) and the orders in it.
fn weight_and_orders(path: &str, body: &Bytes) -> (u32, u32) {
    let Ok(v) = serde_json::from_slice::<Value>(body) else {
        return (if path == "exchange" { 1 } else { 20 }, 0);
    };
    let weight = hl_core::client::ip_weight::weight_of(path, &v);
    let action = &v["action"];
    let orders = match action["type"].as_str() {
        Some("order") => action["orders"].as_array().map_or(0, Vec::len),
        Some("batchModify") => action["modifies"].as_array().map_or(0, Vec::len),
        Some("modify") => 1,
        _ => 0,
    };
    (weight, orders.min(u32::MAX as usize) as u32)
}

/// A bot's read through the door, counted for the Bots screen.
async fn info(
    State(state): State<Shared>,
    Path(token): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let bot = admit(&state, &token, &headers).ok().map(|g| g.id);
    let (weight, _) = weight_and_orders("info", &body);
    let client = client_of(&headers);
    crate::gate_meter::measured(
        bot,
        client,
        weight,
        0,
        info_now(State(state), Path(token), headers, body),
    )
    .await
}

async fn info_now(
    State(state): State<Shared>,
    Path(token): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let grant = match admit(&state, &token, &headers) {
        Ok(g) => g,
        Err(r) => return r,
    };
    // The desk's own reads in a bot's world (the page's state, a socket's snapshot) carry
    // `kerfGateway`: they are no word of the bot, and Chaos does not meet them. Only the desk that
    // started this sandbox may mark one; a bot's mark is taken off.
    let from_desk = sandbox_grant(&state, &token, &headers).is_some();
    let body = if from_desk { body } else { unmarked(body) };
    match sandbox_of(&state, &grant).await {
        Some(Ok((base, secret))) => {
            return pass_on(&base, &secret, &token, "info", &grant, body).await
        }
        Some(Err(r)) => return r,
        None => {}
    }
    let body = match parse(&body) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let started = Instant::now();
    let by_desk = from_desk && body.get("kerfGateway") == Some(&Value::Bool(true));
    if let Some(chaos) = chaos_for(&state, &grant).await.filter(|_| !by_desk) {
        if chaos.request(grant.id, crate::chaos::Door::Info, &body, hl_core::now_ms())
            == crate::chaos::Act::Refuse429
        {
            return StatusCode::TOO_MANY_REQUESTS.into_response();
        }
    }
    let most = read_wait(grant.id, hl_core::now_ms());
    if let Err(r) = turn(grant.id, most).await {
        return r;
    }
    if body.get("type").and_then(Value::as_str) == Some("kerfHistory") {
        return history(&state, &body).await;
    }
    let mut answer = asked(
        &state,
        ApiRequest::BotInfo {
            grant: grant.clone(),
            body: body.clone(),
        },
    )
    .await;
    // Held back by the budget for a short while: the wait is the desk's. Most libraries do not ask again.
    // In its first minute a bot waits the whole of its longer wait, asking again each second: the
    // minute's weight moves on, and the same read of another bot may leave a copy meanwhile.
    while let Some(wait) = answer.as_ref().err().and_then(|e| budget_wait(e)) {
        let wait = if most > READ_WAIT {
            wait.min(Duration::from_secs(1))
                .min(most.saturating_sub(started.elapsed()))
        } else {
            wait
        };
        if wait.is_zero() || started.elapsed() + wait > most {
            break;
        }
        tokio::time::sleep(wait).await;
        crate::gate_meter::waited(wait);
        let again = ApiRequest::BotInfo {
            grant: grant.clone(),
            body: body.clone(),
        };
        answer = asked(&state, again).await;
    }
    match answer {
        Ok(mut answer) => {
            // REPLAY: where the tape is, for the bot's card
            if let Some(tape) = crate::replay_tape::active().filter(|_| body["type"] == "kerfState")
            {
                answer["tape"] = tape.progress();
            }
            Json(answer).into_response()
        }
        Err(e) => match e.strip_prefix(crate::core::BUDGET_MARK) {
            Some(rest) => budget_refusal(grant.id, rest),
            None => match e.strip_prefix(crate::core::NOT_SERVED) {
                Some(why) => refuse(StatusCode::UNPROCESSABLE_ENTITY, "not_served", why),
                None => refuse(info_status(&e), "info_failed", &e),
            },
        },
    }
}

/// The status of a question the exchange refused: its own when the question is at fault (422 for a body it does not
/// read) or the address asks too much (429, which the libraries wait out); anything else is the way to it, 502.
fn info_status(error: &str) -> StatusCode {
    if error.starts_with("rate limited by Hyperliquid") {
        return StatusCode::TOO_MANY_REQUESTS;
    }
    error
        .strip_prefix("http error: ")
        .and_then(|rest| rest.get(..3)?.parse::<u16>().ok())
        .filter(|code| (400..500).contains(code))
        .and_then(|code| StatusCode::from_u16(code).ok())
        .unwrap_or(StatusCode::BAD_GATEWAY)
}

/// The answer of `kerfHistory`. Its frames are parsed one at a time as it is written: all of them at once took 35 MB for
/// one fast book, and what was freed stayed with the thread that had answered.
#[derive(serde::Serialize)]
struct Heard {
    followed: bool,
    #[serde(serialize_with = "one_by_one")]
    frames: Vec<hl_core::ws_hub::Kept>,
    since: u64,
    subscription: Value,
}

fn one_by_one<S: serde::Serializer>(
    frames: &[hl_core::ws_hub::Kept],
    out: S,
) -> Result<S::Ok, S::Error> {
    out.collect_seq(frames.iter().filter_map(|f| {
        let mut frame: Value = serde_json::from_str(&f.text).ok()?;
        Some(json!({ "seq": f.seq, "heard_ms": f.heard_ms, "data": frame["data"].take() }))
    }))
}

/// `{"type":"kerfHistory","subscription":{"type":"trades","coin":"BTC"},"minutes":5}`: the frames
/// of a stream the desk's shared socket heard in the last minutes (15 at most), oldest first, each
/// with its number and the time it was heard. The exchange itself gives a reconnecting bot only
/// the last few trades; this is the desk's own record. Kept only for streams a bot follows.
async fn history(state: &Shared, body: &Value) -> Response {
    let url = state.core.read().await.network.ws_url().to_string();
    let sub = body.get("subscription").cloned().unwrap_or(Value::Null);
    let most = (hl_core::ws_hub::HISTORY_MS / 60_000) as f64;
    let minutes = body
        .get("minutes")
        .and_then(Value::as_f64)
        .unwrap_or(5.0)
        .clamp(0.0, most);
    let since = hl_core::now_ms().saturating_sub((minutes * 60_000.0) as u64);
    match hub_for(&url).and_then(|hub| hub.history(&sub, since)) {
        Some(frames) => Json(Heard {
            followed: true,
            frames,
            since,
            subscription: sub,
        })
        .into_response(),
        None => Json(json!({ "subscription": sub, "followed": false, "since": since, "frames": [],
            "msg": "no bot is subscribed to this stream on the desk's socket: subscribe on /ws, the record starts then" }))
        .into_response(),
    }
}

/// The trade ids a socket remembers of each `trades` stream, to tell what a gap fill would repeat.
const SEEN_TRADES: usize = 4_096;
/// The exchange stamps a trade with its own clock and the gap is timed by the desk's: this much
/// earlier than the gap a trade may be and still be asked about.
const GAP_CLOCK_SLACK_MS: u64 = 2_000;

fn note_trades(seen: &mut VecDeque<u64>, rows: &Value) {
    for tid in rows
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| row.get("tid").and_then(Value::as_u64))
    {
        seen.push_back(tid);
    }
    while seen.len() > SEEN_TRADES {
        seen.pop_front();
    }
}

/// The trades of the exchange's `recentTrades` answer that the bot was not sent, oldest first, and
/// whether that answer reaches back to the start of the gap (if it does not, trades are still
/// missing and the bot is told so).
fn missing_trades(rows: &[Value], seen: &VecDeque<u64>, from_ms: u64) -> (Vec<Value>, bool) {
    let time = |row: &Value| row.get("time").and_then(Value::as_u64).unwrap_or(0);
    let mut missing: Vec<Value> = rows
        .iter()
        .filter(|row| {
            time(row) + GAP_CLOCK_SLACK_MS >= from_ms
                && row
                    .get("tid")
                    .and_then(Value::as_u64)
                    .is_some_and(|tid| !seen.contains(&tid))
        })
        .cloned()
        .collect();
    missing.sort_by_key(time);
    let whole = rows
        .iter()
        .map(time)
        .min()
        .is_none_or(|oldest| oldest <= from_ms);
    (missing, whole)
}

/// A frame of the exchange with the desk's note beside its `channel` and `data`: the number of
/// the frame in its stream (a jump means the bot's socket missed frames) and how long the frame
/// has been inside the desk.
fn stamp(text: &str, seq: u64, stale_ms: u64) -> String {
    match text.trim_end().strip_suffix('}') {
        Some(head) => format!(r#"{head},"kerf":{{"seq":{seq},"stale_ms":{stale_ms}}}}}"#),
        None => text.to_string(),
    }
}

/// An action of a bot. A PAPER bot's request and answer each take as long as the token's latency
/// says (a laptop at home by default): PAPER is as far from the bot as the exchange would be.
async fn exchange(
    State(state): State<Shared>,
    Path(token): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let delay = paper_delay(&state, &token, &headers).await;
    let asked = admit(&state, &token, &headers).ok();
    let bot = asked.as_ref().map(|g| g.id);
    let (weight, orders) = weight_and_orders("exchange", &body);
    let client = client_of(&headers);
    let routine = routine_action(&body);
    let moves = moves_of(&body);
    let desk = state.clone();
    // a sandbox answers the desk that passed the request on: that desk's door writes the journal
    let passed_on = headers.contains_key(crate::sandbox::SECRET_HEADER);
    crate::gate_meter::measured(bot, client, weight, orders, async move {
        crate::gate_meter::action();
        // PAPER's way to the exchange and back counts as the exchange's time
        tokio::time::sleep(delay).await;
        crate::gate_meter::upstream(delay);
        let answer = exchange_now(State(state), Path(token), headers, body).await;
        let answer = match &asked {
            Some(asked) => journal_answer(&desk, asked, routine, answer, passed_on).await,
            None => answer,
        };
        // the desk that passed the request on says it to the bot
        let answer = match moves.filter(|_| !passed_on) {
            Some(kind) => moved_answer(kind, answer).await,
            None => answer,
        };
        tokio::time::sleep(delay).await;
        crate::gate_meter::upstream(delay);
        answer
    })
    .await
}

/// `modify` or `batchModify`, when the request is one.
fn moves_of(body: &[u8]) -> Option<&'static str> {
    let body = serde_json::from_slice::<Value>(body).ok()?;
    let kind = &body["action"]["type"];
    ["modify", "batchModify"].into_iter().find(|k| kind == *k)
}

/// The answer to a `modify` and to a `batchModify` in Hyperliquid's words: a batch is answered as an `order` is, a
/// single modify is `ok` with the type `default` or `err` with the reason. A bot that reads only `status` of its
/// `modify` was told `ok` of an order that had not moved. What became of the order stays beside it, in `data`.
async fn moved_answer(kind: &str, answer: Response) -> Response {
    let (mut parts, body) = answer.into_parts();
    let Ok(mut bytes) = axum::body::to_bytes(body, 1 << 22).await else {
        return Response::from_parts(parts, axum::body::Body::empty());
    };
    if let Ok(value) = serde_json::from_slice::<Value>(&bytes) {
        if let Ok(said) = serde_json::to_vec(&moved_words(kind, value)) {
            bytes = Bytes::from(said);
            parts.headers.remove(axum::http::header::CONTENT_LENGTH);
        }
    }
    Response::from_parts(parts, axum::body::Body::from(bytes))
}

fn moved_words(kind: &str, mut answer: Value) -> Value {
    if answer["status"] != "ok" || !answer["response"]["data"]["statuses"].is_array() {
        return answer;
    }
    if kind == "batchModify" {
        answer["response"]["type"] = json!("order");
        return answer;
    }
    match answer["response"]["data"]["statuses"][0]["error"].as_str() {
        Some(why) => json!({ "status": "err", "response": why }),
        None => {
            answer["response"]["type"] = json!("default");
            answer
        }
    }
}

/// `kerfStop` and `kerfResume` come from a person in the desk, never from a bot.
fn by_person_only(body: &Bytes) -> bool {
    serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|v| v["action"]["type"].as_str().map(str::to_string))
        .is_some_and(|kind| matches!(kind.as_str(), "kerfStop" | "kerfResume" | "kerfRemoved"))
}

/// A person's action on a bot, carried out in the bot's world: the desk's core, or the sandbox
/// of its world (which takes it from this door with its secret).
async fn act_in_world(state: &Shared, grant: &BotGrant, action: Value) -> Result<Value, String> {
    match sandbox_of(state, grant).await {
        Some(Ok((base, secret))) => {
            let body = json!({ "action": action, "nonce": hl_core::now_ms(), "signature": {"r": "0x0", "s": "0x0", "v": 27} });
            let answer = pass_on(
                &base,
                &secret,
                &grant.token_sha256,
                "exchange",
                grant,
                Bytes::from(body.to_string()),
            )
            .await;
            let bytes = axum::body::to_bytes(answer.into_body(), 1 << 22)
                .await
                .map_err(|e| e.to_string())?;
            serde_json::from_slice::<Value>(&bytes).map_err(|e| e.to_string())
        }
        Some(Err(_)) => Err("the sandbox of its world does not answer".into()),
        None => {
            // (owner 19.12) a bot is held by its own limits only: the extension cap is for extensions, not bots
            let cap_usd = NO_CAP;
            asked(
                state,
                ApiRequest::BotAction {
                    grant: grant.clone(),
                    action,
                    cap_usd,
                    request: None,
                },
            )
            .await
        }
    }
}

/// What a stop leaves behind. Said by nobody, the position stays with its stops: it is not closed and not left bare.
#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct StopAsked {
    #[serde(deserialize_with = "yes_or_no")]
    flatten: Option<bool>,
    #[serde(deserialize_with = "yes_or_no")]
    keep_reduce_only: Option<bool>,
}

/// None for what is neither: it is not said, and takes nothing else of the request with it.
fn yes_or_no<'de, D: serde::Deserializer<'de>>(from: D) -> Result<Option<bool>, D::Error> {
    Ok(<Value as serde::Deserialize>::deserialize(from)?.as_bool())
}

/// The body of a stop: whether the position is closed, and whether its stops stay. A field that cannot be read is not
/// said; the other one is heard all the same.
pub(crate) fn stop_said(sent: &Value) -> (bool, bool) {
    let said = match sent.is_object() {
        true => serde_json::from_value(sent.clone()).unwrap_or_default(),
        false => StopAsked::default(),
    };
    (
        said.flatten.unwrap_or(false),
        said.keep_reduce_only.unwrap_or(true),
    )
}

/// `POST /api/bots/:id/stop {"flatten", "keep_reduce_only"}`: a person stops a bot. Its orders are
/// taken off (its stops kept or not, its position closed or not, as asked) and it opens nothing
/// until a person resumes it. The answer is the exit's report: what the exchange confirmed.
async fn stop_route(
    State(state): State<Shared>,
    Path(id): Path<u32>,
    body: Option<Json<Value>>,
) -> Response {
    // The bot stops whatever the body holds, but for a name that is not known: `flaten` was a person who wanted it flat.
    let sent = body.map_or(Value::Null, |Json(sent)| sent);
    if let Err(why) = strict::check::<StopAsked>(&sent) {
        return refuse(StatusCode::BAD_REQUEST, "bad_request", &why);
    }
    let (flatten, keep_stops) = stop_said(&sent);
    let Some(grant) = state.bots.list().into_iter().find(|g| g.id == id) else {
        return refuse(
            StatusCode::NOT_FOUND,
            "no_such_bot",
            "no bot with that number",
        );
    };
    // Written before it is done and before it is said: a restart of the desk finds the bot stopped. With the file
    // written the bot is refused from here on, whatever its world answers (the grant goes with every request).
    let (grant, not_kept) = match state.bots.keep_stop(id, true) {
        Ok(Some(kept)) => (kept, None),
        Ok(None) => (grant, None),
        Err(e) => (grant, Some(e)),
    };
    let action = json!({ "type": "kerfStop", "flatten": flatten, "keep_reduce_only": keep_stops && !flatten });
    match act_in_world(&state, &grant, action).await {
        Ok(mut answer) => {
            if let (Some(e), Some(fields)) = (not_kept, answer.as_object_mut()) {
                let text = format!("the bot is stopped now, but the stop could not be written ({e}): after a restart of KERF it trades again. Stop it again then, or remove the bot");
                fields.insert("not_kept".into(), json!(text));
            }
            Json(answer).into_response()
        }
        Err(e) => refuse(StatusCode::BAD_GATEWAY, "not_stopped", &e),
    }
}

/// How many refusals of a bot the page's journal keeps.
const REFUSALS_KEPT: usize = 200;

fn journals() -> &'static Mutex<HashMap<u32, VecDeque<Value>>> {
    static JOURNALS: OnceLock<Mutex<HashMap<u32, VecDeque<Value>>>> = OnceLock::new();
    JOURNALS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// What an `/exchange` answer refused, in the server's words: the rule (`limit <rule>:`, or the
/// answer's code) and the whole text.
pub(crate) fn refusals_in(status: StatusCode, answer: &Value) -> Vec<(String, String)> {
    let rule_of = |text: &str| {
        if text.starts_with(crate::core::BOTS_PAUSED) {
            return "pause".to_string();
        }
        text.strip_prefix("limit ")
            .and_then(|rest| rest.split(':').next())
            .unwrap_or("refused")
            .to_string()
    };
    if !status.is_success() {
        let text = answer["msg"]
            .as_str()
            .or(answer["error"].as_str())
            .unwrap_or("refused");
        let rule = answer["code"]
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| rule_of(text));
        return vec![(rule, text.to_string())];
    }
    if answer["status"] == "err" {
        let text = answer["response"].as_str().unwrap_or("refused").to_string();
        return vec![(rule_of(&text), text)];
    }
    answer["response"]["data"]["statuses"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|s| s["error"].as_str())
        .map(|text| (rule_of(text), text.to_string()))
        .collect()
}

/// The stop of a bot's daily loss, written into the bots' file (what was lost comes with the next look).
/// `asked`: the bot as it was when its request came in.
fn day_stop_kept(state: &Shared, asked: &BotGrant) {
    let now = state.bots.list().into_iter().find(|g| g.id == asked.id);
    let Some(kept) = now.map(|g| g.kept).filter(|kept| !kept.day_loss) else {
        return;
    };
    if state.sandbox_secret.is_some() {
        return;
    }
    let today = hl_core::now_ms() / 86_400_000;
    if let Err(e) = state.bots.keep_day(asked, today, kept.lost_usd, true) {
        tracing::warn!(
            "the stop of bot {} by its daily loss could not be written: {e}",
            asked.id
        );
    }
}

/// The answer as it was, its refusals kept for the page.
/// What libraries send by themselves when they start (CCXT and Freqtrade approve a builder's fee and
/// set a referrer): KERF does not pass them on, as it keeps the key, and that is no refusal of the bot.
const ROUTINE_ACTIONS: [&str; 2] = ["approveBuilderFee", "setReferrer"];

fn routine_action(body: &Bytes) -> Option<&'static str> {
    if !ROUTINE_ACTIONS
        .iter()
        .any(|a| body.windows(a.len()).any(|w| w == a.as_bytes()))
    {
        return None;
    }
    let kind = serde_json::from_slice::<Value>(body).ok()?["action"]["type"]
        .as_str()?
        .to_string();
    ROUTINE_ACTIONS.into_iter().find(|a| *a == kind)
}

/// The statuses the desk marked as refused by itself, nothing sent ([`crate::core::NOT_SENT`]): the mark is taken
/// off, the words of each are returned.
fn take_not_sent(answer: &mut Value) -> Vec<String> {
    // (by `get_mut`, never by index: an answer that is a refusal in words has a string there, a batch is a list, and
    // indexing either to write panics)
    let statuses = answer
        .get_mut("response")
        .and_then(|response| response.get_mut("data"))
        .and_then(|data| data.get_mut("statuses"))
        .and_then(Value::as_array_mut);
    let Some(statuses) = statuses else {
        return Vec::new();
    };
    statuses
        .iter_mut()
        .filter_map(|status| {
            let fields = status.as_object_mut()?;
            fields.remove(crate::core::NOT_SENT)?;
            Some(fields.get("error")?.as_str()?.to_string())
        })
        .collect()
}

/// `keep_marks`: this door answers the desk that passed the request on (a sandbox), and that desk's door reads
/// the marks; the bot never sees them.
async fn journal_answer(
    state: &Shared,
    asked: &BotGrant,
    routine: Option<&'static str>,
    answer: Response,
    keep_marks: bool,
) -> Response {
    let bot = asked.id;
    let (mut parts, body) = answer.into_parts();
    let Ok(mut bytes) = axum::body::to_bytes(body, 1 << 22).await else {
        return Response::from_parts(parts, axum::body::Body::empty());
    };
    if let Ok(mut value) = serde_json::from_slice::<Value>(&bytes) {
        let not_sent = take_not_sent(&mut value);
        if !not_sent.is_empty() && !keep_marks {
            if let Ok(clean) = serde_json::to_vec(&value) {
                bytes = Bytes::from(clean);
                parts.headers.remove(axum::http::header::CONTENT_LENGTH);
            }
        }
        let found = refusals_in(parts.status, &value);
        // the bot is told its daily loss stopped it: that is in the file before it is said (the look once a second
        // would write it a moment later)
        if found.iter().any(|(rule, _)| rule == "day_loss") {
            day_stop_kept(state, asked);
        }
        if let (Some(action), false) = (routine, found.is_empty()) {
            journal(
                bot,
                "info",
                "ignored",
                format!("{action} ignored: KERF keeps the key · not counted as a refusal"),
            );
        } else {
            for (rule, text) in found {
                // the exchange's own answer to an order KERF sent (a post-only that would cross): not a refusal of KERF
                if exchange_said(parts.status, &value, &text) && !not_sent.contains(&text) {
                    // a cancel that came after the fill (or after an earlier cancel): the ordinary race of a quoting bot, not a no
                    let kind = if late_cancel(&text) {
                        "late"
                    } else {
                        "rejected"
                    };
                    journal(bot, kind, "exchange", text);
                } else {
                    journal(bot, "refusal", &rule, text);
                }
            }
        }
    }
    Response::from_parts(parts, axum::body::Body::from(bytes))
}

fn mode_word(mode: BotMode) -> &'static str {
    match mode {
        BotMode::Paper => "PAPER",
        BotMode::Replay => "REPLAY",
        BotMode::Live => "LIVE",
    }
}

/// One line of a bot's journal: a refusal in the server's words, or something the door did (a move).
/// An error of one order in the statuses of a served answer that is not KERF's (KERF's own read `limit <rule>: …`,
/// and `bots_paused: …` while PAUSE BOTS holds the bots): the exchange said it, to an order KERF let through.
fn exchange_said(status: StatusCode, answer: &Value, text: &str) -> bool {
    let kerfs = text.starts_with("limit ") || text.starts_with(crate::core::BOTS_PAUSED);
    status.is_success() && answer["status"] != "err" && !kerfs
}

/// The exchange's answer to a cancel of an order that is no longer resting: it filled, or was canceled already.
fn late_cancel(text: &str) -> bool {
    text.contains("never placed, already canceled, or filled")
}

fn journal(bot: u32, kind: &str, rule: &str, text: String) {
    let text = crate::bots::mask_tokens(&text);
    if let Ok(mut all) = journals().lock() {
        let kept = all.entry(bot).or_default();
        kept.push_back(
            json!({ "at_ms": hl_core::now_ms(), "kind": kind, "rule": rule, "text": text }),
        );
        while kept.len() > REFUSALS_KEPT {
            kept.pop_front();
        }
    }
}

/// A bot's journal of the door, newest first.
fn refusals_of(bot: u32) -> Vec<Value> {
    journals()
        .lock()
        .ok()
        .and_then(|all| {
            all.get(&bot)
                .map(|kept| kept.iter().rev().cloned().collect())
        })
        .unwrap_or_default()
}

/// The one-way delay of a PAPER bot's request on this desk: none for a LIVE token, and none
/// where the request is passed on to the sandbox (the sandbox makes it).
async fn paper_delay(state: &Shared, token: &str, headers: &HeaderMap) -> Duration {
    let Ok(grant) = admit(state, token, headers) else {
        return Duration::ZERO;
    };
    let here = state.core.read().await.exec_mode == crate::config::ExecMode::Paper;
    if grant.mode == BotMode::Live || !here {
        return Duration::ZERO;
    }
    Duration::from_millis(grant.latency.one_way_ms())
}

async fn exchange_now(
    State(state): State<Shared>,
    Path(token): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let grant = match admit(&state, &token, &headers) {
        Ok(g) => g,
        Err(r) => return r,
    };
    // a bot that is being moved to another world is held here: what it sent now would be done in the world it
    // leaves, after the move had looked that nothing of the bot is left there
    let Some(_inside) = state.bots.pass(grant.id) else {
        let text = format!(
            "not done: {} is being moved to another world; send it again",
            grant.name
        );
        return Json(json!({ "status": "err", "response": text })).into_response();
    };
    // a person stops and resumes a bot; the bot itself cannot (the sandbox's door is reached
    // through this one only)
    if sandbox_grant(&state, &token, &headers).is_none() && by_person_only(&body) {
        return Json(
            json!({ "status": "err", "response": "a person stops and resumes a bot, in the desk" }),
        )
        .into_response();
    }
    match sandbox_of(&state, &grant).await {
        Some(Ok((base, secret))) => {
            return pass_on(&base, &secret, &token, "exchange", &grant, body).await
        }
        Some(Err(r)) => return r,
        None => {}
    }
    let body = match parse(&body) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let err = |text: &str| Json(json!({ "status": "err", "response": text })).into_response();
    if !body.get("vaultAddress").is_none_or(Value::is_null) {
        return err(
            "vaultAddress is not passed: the subaccount a bot trades on is chosen in the desk",
        );
    }
    let Some(mut action) = body.get("action").filter(|a| a.is_object()).cloned() else {
        return err("the request has no action");
    };
    // a person's stop or resume meets no fault
    let by_person = matches!(
        action["type"].as_str(),
        Some("kerfStop" | "kerfResume" | "kerfRemoved")
    );
    let chaos = if by_person {
        None
    } else {
        chaos_for(&state, &grant).await
    };
    let act = match &chaos {
        Some(chaos) => chaos.request(
            grant.id,
            crate::chaos::Door::Exchange,
            &body,
            hl_core::now_ms(),
        ),
        None => crate::chaos::Act::Pass,
    };
    if act == crate::chaos::Act::Refuse429 {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let bot = grant.id;
    // (owner 19.12) a bot is held by its own limits only: the extension cap is for extensions, not bots
    let cap_usd = NO_CAP;
    let request = body
        .get("nonce")
        .and_then(Value::as_u64)
        .map(|nonce| format!("{nonce}:{}", crate::bots::hash_token(&action.to_string())));
    // the request's `expiresAfter` goes on with its action, and how long the action waited here
    if let Some(fields) = action.as_object_mut() {
        fields.remove("expiresAfter");
        fields.remove("kerfWaitedMs");
    }
    if !goes_first(&action) {
        match turn(grant.id, ORDER_WAIT).await {
            Ok(waited) if waited.as_millis() > 0 => {
                action["kerfWaitedMs"] = json!(waited.as_millis() as u64);
            }
            Ok(_) => {}
            Err(r) => return r,
        }
    }
    match body.get("expiresAfter") {
        None | Some(Value::Null) => {}
        Some(at) if at.is_u64() => action["expiresAfter"] = at.clone(),
        Some(_) => return err("expiresAfter is a time in milliseconds"),
    }
    // the same signed request again (the client lost the answer): the first one's answer
    let (tell, mut told) = match &request {
        Some(key) => match repeats(&state, &grant, key) {
            Ok(first) => first,
            Err(told) => (None, told),
        },
        None => {
            let (tell, told) = tokio::sync::watch::channel(None);
            (Some(tell), told)
        }
    };
    if let Some(tell) = tell {
        // apart from the connection: a client that hangs up leaves no order without its answer
        tokio::spawn(async move {
            let answer = asked(
                &state,
                ApiRequest::BotAction {
                    grant,
                    action,
                    cap_usd,
                    request,
                },
            )
            .await;
            let _ = tell.send(Some(answer));
        });
    }
    let answer = told
        .wait_for(Option::is_some)
        .await
        .ok()
        .and_then(|answer| answer.clone());
    if let (Some(chaos), Some(Ok(answer))) = (&chaos, &answer) {
        chaos.answered(bot, answer);
    }
    match act {
        crate::chaos::Act::Delay(ms) => tokio::time::sleep(Duration::from_millis(ms)).await,
        // the order stands; its answer is lost on the way
        crate::chaos::Act::LoseAnswer => return StatusCode::BAD_GATEWAY.into_response(),
        _ => {}
    }
    match answer {
        Some(Ok(answer)) => Json(answer).into_response(),
        Some(Err(e)) => err(&e),
        None => err("unknown: the desk gave no answer - check orderStatus by cloid"),
    }
}

type Answer = Option<Result<Value, String>>;
type Told = tokio::sync::watch::Receiver<Answer>;
type Tell = tokio::sync::watch::Sender<Answer>;

/// How many signed requests of one bot are remembered with their answers (the exchange keeps the 100
/// highest nonces of a signer).
const REPEATS: usize = 100;

/// The requests of one token, with their answers, and the desk (its folder) the token is of.
struct Asked {
    desk: std::path::PathBuf,
    last: VecDeque<(String, Told)>,
}

/// By the token's hash: a bot's number is given again after a restart of the desk, and several desks live in one
/// process only in tests.
fn asked_before() -> &'static Mutex<HashMap<String, Asked>> {
    static SEEN: OnceLock<Mutex<HashMap<String, Asked>>> = OnceLock::new();
    SEEN.get_or_init(Default::default)
}

/// The first time a signed request comes: where its answer goes and where it is read. Again: where the
/// first one's answer is read.
fn repeats(state: &Shared, grant: &BotGrant, key: &str) -> Result<(Option<Tell>, Told), Told> {
    let (tell, told) = tokio::sync::watch::channel(None);
    let bot = &grant.token_sha256;
    let desk = state.cfg.read().map(|c| c.dir()).unwrap_or_default();
    let Ok(mut seen) = asked_before().lock() else {
        return Ok((Some(tell), told));
    };
    // A token that is new here: those this desk has no more go. They open nothing, so nobody asks with them again;
    // kept, each start of the sample bot (a new token every time) left its hundred answers behind for good.
    // The bots are listed under this lock: a token given after the list was read, and asked with before it was used,
    // would lose its answer, and its repeat would trade a second time.
    if !seen.contains_key(bot) {
        let bots = state.bots.list().into_iter();
        let live: Vec<String> = bots.map(|g| g.token_sha256).collect();
        seen.retain(|token, of| of.desk != desk || live.contains(token));
    }
    let mine = seen.entry(bot.clone()).or_insert_with(|| Asked {
        desk,
        last: VecDeque::new(),
    });
    if let Some((_, first)) = mine.last.iter().find(|(k, _)| k == key) {
        return Err(first.clone());
    }
    if mine.last.len() >= REPEATS {
        mine.last.pop_front();
    }
    mine.last.push_back((key.to_string(), told.clone()));
    Ok((Some(tell), told))
}

pub fn router(_state: Shared) -> Router<Shared> {
    Router::new()
        .route("/hl/:token/info", post(info))
        .route("/hl/:token/exchange", post(exchange))
        .route("/hl/:token/ws", get(ws))
}

// ---- /ws: the bots' sockets, on one shared connection to the exchange ----

/// Bots connected and subscriptions held, per bot (for `/api/bots`).
fn ws_counts() -> &'static Mutex<HashMap<u32, (usize, usize)>> {
    static COUNTS: OnceLock<Mutex<HashMap<u32, (usize, usize)>>> = OnceLock::new();
    COUNTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn ws_count(bot: u32, connections: isize, subs: isize) {
    if let Ok(mut map) = ws_counts().lock() {
        let e = map.entry(bot).or_insert((0, 0));
        e.0 = e.0.saturating_add_signed(connections);
        e.1 = e.1.saturating_add_signed(subs);
    }
}

/// The one shared connection of this process to the exchange's socket, made at the first bot.
fn hubs() -> &'static Mutex<HashMap<String, std::sync::Arc<hl_core::ws_hub::RawHub>>> {
    static HUBS: OnceLock<Mutex<HashMap<String, std::sync::Arc<hl_core::ws_hub::RawHub>>>> =
        OnceLock::new();
    HUBS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn hub_for(url: &str) -> Option<std::sync::Arc<hl_core::ws_hub::RawHub>> {
    let mut map = hubs().lock().ok()?;
    if let Some(h) = map.get(url) {
        return Some(h.clone());
    }
    let hub = hl_core::ws_hub::RawHub::spawn(url).ok()?;
    map.insert(url.to_string(), hub.clone());
    Some(hub)
}

/// Tests only: puts `hub` in the place of the shared connection to `url` and gives the one that was there.
#[cfg(test)]
pub(crate) fn hub_of_tests(
    url: &str,
    hub: Option<std::sync::Arc<hl_core::ws_hub::RawHub>>,
) -> Option<std::sync::Arc<hl_core::ws_hub::RawHub>> {
    let mut map = hubs().lock().ok()?;
    match hub {
        Some(hub) => map.insert(url.to_string(), hub),
        None => map.remove(url),
    }
}

/// What the shared connection is doing (for `/api/bots`), if a bot has used it.
fn hub_view() -> Value {
    let stats = hubs()
        .lock()
        .ok()
        .and_then(|m| m.values().next().map(|h| h.stats()));
    match stats {
        Some(st) => {
            json!({ "state": st.state(), "connected": st.connected, "upstream_subs": st.upstream_subs,
            "bot_subs": st.local_subs, "reconnects": st.reconnects })
        }
        None => {
            json!({ "state": "idle", "connected": false, "upstream_subs": 0, "bot_subs": 0, "reconnects": 0 })
        }
    }
}

/// The `user` a subscription names (the account is the desk's: the name is only echoed back).
fn user_of(sub: &Value) -> String {
    sub.get("user")
        .and_then(Value::as_str)
        .unwrap_or("0x0000000000000000000000000000000000000000")
        .to_lowercase()
}

/// A row of `userFunding` (`{time, hash, delta}`) as the `userFundings` stream writes it (flat).
fn flat_funding(row: &Value) -> Value {
    let mut flat = row.get("delta").cloned().unwrap_or_else(|| json!({}));
    if let Some(fields) = flat.as_object_mut() {
        fields.remove("type");
        fields.insert(
            "time".into(),
            row.get("time").cloned().unwrap_or(Value::Null),
        );
    }
    flat
}

/// The channel an account subscription is answered on.
fn user_channel(kind: &str) -> Option<&'static str> {
    match kind {
        "userFills" => Some("userFills"),
        "userEvents" => Some("user"),
        "orderUpdates" => Some("orderUpdates"),
        "userFundings" => Some("userFundings"),
        "kerfEvents" => Some(crate::core::KERF_EVENTS),
        _ => None,
    }
}

/// The snapshot Hyperliquid opens `userFills` (oldest first) and `userFundings` (the last hundred) with.
async fn account_snapshot(state: &Shared, grant: &BotGrant, sub: &Value) -> Option<Value> {
    let kind = sub.get("type").and_then(Value::as_str)?;
    let (ask, list) = match kind {
        "userFills" => ("userFillsByTime", "fills"),
        "userFundings" => ("userFunding", "fundings"),
        _ => return None,
    };
    let request = ApiRequest::BotInfo {
        grant: grant.clone(),
        body: json!({ "type": ask, "startTime": 0, "kerfGateway": true }),
    };
    let mut rows = asked(state, request)
        .await
        .ok()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    if kind == "userFundings" {
        let from = rows.len().saturating_sub(100);
        rows = rows[from..].iter().map(flat_funding).collect();
    }
    Some(
        json!({ "channel": kind, "data": { "isSnapshot": true, "user": user_of(sub), (list): rows } }),
    )
}

/// What a bot is told when its socket missed news of the account: `skipped` messages to the bots of the desk, some of
/// them perhaps its own. `userFills` and `userFundings` come again whole right after it.
fn account_gap(sub: &Value, skipped: u64) -> Option<Value> {
    let kind = sub.get("type").and_then(Value::as_str)?;
    user_channel(kind)?;
    let ask = match kind {
        "userFills" | "userFundings" => Value::Null,
        "orderUpdates" => json!(["openOrders", "orderStatus"]),
        "userEvents" => json!(["userFills"]),
        _ => json!(["kerfReceipts"]),
    };
    Some(
        json!({ "channel": "kerfGap", "data": { "subscription": sub, "skipped": skipped,
        "complete": ask.is_null(), "ask": ask } }),
    )
}

async fn ws(
    State(state): State<Shared>,
    Path(token): Path<String>,
    headers: HeaderMap,
    upgrade: axum::extract::WebSocketUpgrade,
) -> Response {
    let grant = match admit_as(&state, &token, &headers, true) {
        Ok(g) => g,
        Err(r) => return r,
    };
    if sandbox_grant(&state, &token, &headers).is_none() {
        crate::gate_meter::socket_opened(grant.id, client_of(&headers));
    }
    match sandbox_of(&state, &grant).await {
        Some(Ok((base, secret))) => {
            let limit = crate::ext_api::MAX_CLIENT_MESSAGE;
            return upgrade
                .max_message_size(limit)
                .max_frame_size(limit)
                .on_upgrade(move |socket| {
                    ws_pass_on(socket, state, headers, base, secret, token, grant)
                });
        }
        Some(Err(r)) => return r,
        None => {}
    }
    let url = state.core.read().await.network.ws_url().to_string();
    let limit = crate::ext_api::MAX_CLIENT_MESSAGE;
    upgrade
        .max_message_size(limit)
        .max_frame_size(limit)
        .on_upgrade(move |socket| ws_session(state, socket, grant, url, token, headers))
}

fn is_post(text: &str) -> bool {
    text.contains("\"post\"")
        && serde_json::from_str::<Value>(text)
            .is_ok_and(|v| v.get("method").and_then(Value::as_str) == Some("post"))
}

/// Hyperliquid's `post` over the socket, `{"method":"post","id":n,"request":{"type":"info"|"action","payload":{..}}}`:
/// carried out by the same door as /info and /exchange (the token's limits, the firewall, Chaos, the journal and the
/// bot's world) and answered on the channel `post` with the request's id, in Hyperliquid's shape.
async fn ws_post(state: Shared, token: String, headers: HeaderMap, body: Value) -> Value {
    let id = body.get("id").cloned().unwrap_or(Value::Null);
    let frame =
        |response: Value| json!({ "channel": "post", "data": { "id": id, "response": response } });
    let kind = body["request"]["type"].as_str().unwrap_or("").to_string();
    let payload = body["request"]
        .get("payload")
        .cloned()
        .unwrap_or(Value::Null);
    if id.as_u64().is_none() {
        return frame(json!({ "type": "error", "payload": "a post needs a numeric id" }));
    }
    let bytes = Bytes::from(serde_json::to_vec(&payload).unwrap_or_default());
    let answer = match kind.as_str() {
        "info" => info(State(state), Path(token), headers, bytes).await,
        "action" => exchange(State(state), Path(token), headers, bytes).await,
        _ => {
            return frame(
                json!({ "type": "error", "payload": "the request's type is info or action" }),
            )
        }
    };
    let status = answer.status();
    let text = axum::body::to_bytes(answer.into_body(), 32 * 1024 * 1024)
        .await
        .unwrap_or_default();
    let mut value: Value = serde_json::from_slice(&text)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&text).into_owned()));
    // a socket joined to the sandbox's passes every frame on as it is: the desk's marks end here
    take_not_sent(&mut value);
    frame(if !status.is_success() {
        // Hyperliquid's error payload is a string: the door's own words, as its HTTP answer has them
        let words = value
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| value.to_string());
        json!({ "type": "error", "payload": format!("{} {words}", status.as_u16()) })
    } else if kind == "info" {
        json!({ "type": "info", "payload": { "type": payload["type"], "data": value } })
    } else {
        json!({ "type": "action", "payload": value })
    })
}

async fn ws_say(socket: &mut axum::extract::ws::WebSocket, text: String) -> bool {
    crate::ext_api::send(socket, axum::extract::ws::Message::Text(text)).await
}

/// A bot's socket, joined to its socket at the sandbox: every frame goes through as it is.
async fn ws_pass_on(
    mut socket: axum::extract::ws::WebSocket,
    state: Shared,
    asked_with: HeaderMap,
    base: String,
    secret: String,
    token: String,
    grant: BotGrant,
) {
    use axum::extract::ws::Message as Ours;
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::Message as Theirs;
    let Ok(mut request) = format!("ws://{base}/hl/{token}/ws").into_client_request() else {
        return;
    };
    let headers = request.headers_mut();
    for (name, value) in [
        (crate::sandbox::SECRET_HEADER, secret),
        (
            crate::sandbox::GRANT_HEADER,
            serde_json::to_string(&grant).unwrap_or_default(),
        ),
    ] {
        if let Ok(value) = value.parse() {
            headers.insert(name, value);
        }
    }
    let Ok((far, _)) = tokio_tungstenite::connect_async(request).await else {
        let _ = socket
            .send(Ours::Text(
                json!({ "channel": "error", "data": "the PAPER sandbox did not take the socket" })
                    .to_string(),
            ))
            .await;
        return;
    };
    let (mut far_tx, mut far_rx) = far.split();
    let (posted, mut answered) = tokio::sync::mpsc::channel::<Value>(64);
    let mut token_beat = tokio::time::interval(Duration::from_secs(1));
    token_beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _ = token_beat.tick() => {
                if token_gone(&state, &token, grant.id) {
                    let _ = socket.send(Ours::Text(TOKEN_GONE.to_string())).await;
                    break;
                }
            }
            mine = socket.recv() => {
                let frame = match mine {
                    // a `post` goes through this door as /info and /exchange do (the journal, the latency of
                    // PAPER, the world), so that the sandbox sees it as it sees the bot's requests
                    Some(Ok(Ours::Text(t))) if is_post(&t) => {
                        let body: Value = serde_json::from_str(&t).unwrap_or(Value::Null);
                        let (state, token, headers, posted) = (state.clone(), token.clone(), asked_with.clone(), posted.clone());
                        tokio::spawn(async move {
                            let _ = posted.send(ws_post(state, token, headers, body).await).await;
                        });
                        continue;
                    }
                    Some(Ok(Ours::Text(t))) => Theirs::Text(t),
                    Some(Ok(Ours::Binary(b))) => Theirs::Binary(b),
                    Some(Ok(Ours::Ping(p))) => Theirs::Ping(p),
                    Some(Ok(Ours::Pong(p))) => Theirs::Pong(p),
                    _ => break,
                };
                if far_tx.send(frame).await.is_err() {
                    break;
                }
            }
            Some(reply) = answered.recv() => {
                if socket.send(Ours::Text(reply.to_string())).await.is_err() {
                    break;
                }
            }
            theirs = far_rx.next() => {
                let frame = match theirs {
                    Some(Ok(Theirs::Text(t))) => Ours::Text(t),
                    Some(Ok(Theirs::Binary(b))) => Ours::Binary(b),
                    Some(Ok(Theirs::Ping(p))) => Ours::Ping(p),
                    Some(Ok(Theirs::Pong(p))) => Ours::Pong(p),
                    _ => break,
                };
                if socket.send(frame).await.is_err() {
                    break;
                }
            }
        }
    }
    let _ = far_tx.close().await;
}

const TOKEN_GONE: &str = r#"{"channel":"error","data":"this bot's token was renewed or the bot was removed in the desk: the socket is closed"}"#;

/// The token the socket was opened with is no longer this bot's.
fn token_gone(state: &Shared, token: &str, bot: u32) -> bool {
    state.bots.find(token).is_none_or(|g| g.id != bot)
}

/// Why a market stream is not asked of the exchange: it has no market of this name. The desk's list knows most names;
/// one that is not in it (listed a minute ago, a dex not read yet) is asked once by REST, where a name the exchange
/// does not have is an error. On its socket the exchange cuts the connection instead, and it is every bot's.
async fn no_such_market(state: &Shared, grant: &BotGrant, sub: &Value) -> Option<String> {
    let kind = sub["type"].as_str().unwrap_or("");
    if kind == "allMids" {
        return None;
    }
    let Some(coin) = sub["coin"].as_str().filter(|c| !c.is_empty()) else {
        return Some(format!("Invalid subscription {sub}: it names no coin"));
    };
    let coin = coin.to_string();
    let listed = ApiRequest::BotListed { coin: coin.clone() };
    if asked(state, listed)
        .await
        .is_ok_and(|known| known == Value::Bool(true))
    {
        return None;
    }
    let body = json!({ "type": "l2Book", "coin": coin });
    let book = ApiRequest::BotInfo {
        grant: grant.clone(),
        body,
    };
    match asked(state, book).await {
        Ok(book) if book["coin"] == coin.as_str() => None,
        Ok(_) => Some(format!(
            "Invalid subscription {sub}: Hyperliquid has no market {coin}"
        )),
        Err(why) => {
            let named = ApiRequest::BotCoins {
                coins: vec![coin.clone()],
            };
            let named = asked(state, named).await.unwrap_or_default();
            let hint = match named["coins"][0].as_str() {
                Some(name) if name != coin => format!(" (the exchange writes it {name})"),
                _ => String::new(),
            };
            // held back by the budget, or no line: the name may be right, and the bot may ask again
            let why = if why.contains("http error: 500") {
                format!("Hyperliquid has no market {coin}{hint}")
            } else {
                format!("KERF could not ask Hyperliquid whether it has the market {coin}{hint}, subscribe again: {why}")
            };
            Some(format!("Invalid subscription {sub}: {why}"))
        }
    }
}

async fn ws_session(
    state: Shared,
    mut socket: axum::extract::ws::WebSocket,
    grant: BotGrant,
    url: String,
    token: String,
    asked_with: HeaderMap,
) {
    use axum::extract::ws::Message;
    use tokio::sync::broadcast::error::RecvError;
    let _ = &state;
    let Some(hub) = hub_for(&url) else {
        let _ = ws_say(
            &mut socket,
            json!({ "channel": "error", "data": "no connection to the exchange's socket" })
                .to_string(),
        )
        .await;
        return;
    };
    ws_count(grant.id, 1, 0);
    // a sandbox that plays a tape serves the market from it, and no other
    let tape = crate::replay_tape::active();
    let mut frames = match &tape {
        Some(tape) => tape.frames(),
        None => hub.frames(),
    };
    let follow = |sub: &Value| match &tape {
        Some(tape) => tape.serves(sub),
        None => hub.subscribe(sub),
    };
    // Chaos: this socket is closed when the bot's drop comes
    let chaos = chaos_for(&state, &grant).await;
    let mut drops = chaos.as_ref().map(|c| c.drops());
    if let Some(chaos) = &chaos {
        chaos.socket(grant.id, 1);
    }
    let mut chaos_beat = tokio::time::interval(Duration::from_secs(1));
    let mut feed = crate::bots::feed().subscribe();
    let mut subs: Vec<Value> = Vec::new();
    // the last trade ids sent on each `trades` stream
    let mut seen: HashMap<String, VecDeque<u64>> = HashMap::new();
    let mut beat = tokio::time::interval(Duration::from_secs(1));
    beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    // a token renewed or a bot removed: its open sockets go too, not only its next requests (in a sandbox the desk
    // that passes the socket on looks)
    let by_desk = sandbox_grant(&state, &token, &asked_with).is_some();
    let mut token_beat = tokio::time::interval(Duration::from_secs(1));
    token_beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let (posted, mut answered) = tokio::sync::mpsc::channel::<Value>(64);
    loop {
        let keys: Vec<String> = subs.iter().filter_map(hl_core::ws_hub::sub_key).collect();
        tokio::select! {
            Some(reply) = answered.recv() => {
                if !ws_say(&mut socket, reply.to_string()).await { break; }
            }
            incoming = socket.recv() => {
                let Some(Ok(message)) = incoming else { break };
                let text = match message {
                    Message::Text(t) => t,
                    Message::Close(_) => break,
                    _ => continue,
                };
                let Ok(body) = serde_json::from_str::<Value>(&text) else {
                    if !ws_say(&mut socket, json!({ "channel": "error", "data": "the message is not JSON" }).to_string()).await { break; }
                    continue;
                };
                let method = body.get("method").and_then(Value::as_str).unwrap_or("");
                let reply = match method {
                    "ping" => Some(json!({ "channel": "pong" })),
                    // each `post` is carried out on its own: a slow order does not hold the socket's frames
                    "post" => {
                        let (state, token, headers, posted, body) = (state.clone(), token.clone(), asked_with.clone(), posted.clone(), body.clone());
                        tokio::spawn(async move {
                            let _ = posted.send(ws_post(state, token, headers, body).await).await;
                        });
                        None
                    }
                    "subscribe" | "unsubscribe" => {
                        let sub = body.get("subscription").cloned().unwrap_or(Value::Null);
                        let kind = sub.get("type").and_then(Value::as_str).unwrap_or("").to_string();
                        let known = subs.iter().position(|s| *s == sub);
                        let market = hl_core::ws_hub::MARKET_TYPES.contains(&kind.as_str());
                        let account = user_channel(&kind).is_some();
                        if !market && !account {
                            Some(json!({ "channel": "error", "data": format!(
                                "KERF does not serve the subscription `{kind}` to a bot: market channels ({}), userFills, userEvents, orderUpdates, userFundings and kerfEvents",
                                hl_core::ws_hub::MARKET_TYPES.join(", ")) }))
                        } else if method == "subscribe" {
                            if known.is_some() {
                                Some(json!({ "channel": "error", "data": format!("Already subscribed: {sub}") }))
                            } else if let Some(why) = match market && tape.is_none() {
                                true => no_such_market(&state, &grant, &sub).await,
                                false => None,
                            } {
                                Some(json!({ "channel": "error", "data": why }))
                            } else if let Some(why) = market.then(|| follow(&sub).err()).flatten() {
                                Some(json!({ "channel": "error", "data": why }))
                            } else {
                                subs.push(sub.clone());
                                ws_count(grant.id, 0, 1);
                                if let Some(chaos) = &chaos {
                                    chaos.subscribed(grant.id, hl_core::now_ms());
                                }
                                if !ws_say(&mut socket, json!({ "channel": "subscriptionResponse", "data": { "method": "subscribe", "subscription": sub } }).to_string()).await { break; }
                                // the snapshot Hyperliquid opens these two with: the account's
                                // fills (oldest first) and its last hundred funding payments
                                if let Some(snap) = account_snapshot(&state, &grant, &sub).await {
                                    if !ws_say(&mut socket, snap.to_string()).await { break; }
                                }
                                None
                            }
                        } else if let Some(at) = known {
                            subs.remove(at);
                            ws_count(grant.id, 0, -1);
                            if market && tape.is_none() { hub.unsubscribe(&sub); }
                            Some(json!({ "channel": "subscriptionResponse", "data": { "method": "unsubscribe", "subscription": sub } }))
                        } else {
                            Some(json!({ "channel": "error", "data": format!("Invalid subscription: {sub}") }))
                        }
                    }
                    _ => Some(json!({ "channel": "error", "data": "the method is subscribe, unsubscribe, post or ping" })),
                };
                if let Some(r) = reply {
                    if !ws_say(&mut socket, r.to_string()).await { break; }
                }
            }
            // read by a socket with no market streams too: a receiver that is not read holds the
            // last 4096 frames of the whole desk in memory for as long as the socket is open
            frame = frames.recv() => match frame {
                Ok(HubEvent::Frame(f)) => {
                    if keys.contains(&f.key) {
                        if f.key.starts_with("trades:") {
                            note_trades(seen.entry(f.key.clone()).or_default(), &f.value["data"]);
                        }
                        let inside = hl_core::now_ms().saturating_sub(f.heard_ms);
                        if !ws_say(&mut socket, stamp(&f.text, f.seq, inside)).await {
                            break;
                        }
                    }
                }
                // The desk lost the exchange for a while. Trades are asked for again and the ones
                // the bot was not sent are sent now; for every stream the bot is told the gap.
                Ok(HubEvent::Gap { from_ms, to_ms }) => {
                    let mut alive = true;
                    for sub in subs.clone() {
                        let Some(key) = hl_core::ws_hub::sub_key(&sub) else { continue };
                        let (mut filled, mut complete) = (0, !key.starts_with("candle:"));
                        if key.starts_with("trades:") {
                            let ask = json!({ "type": "recentTrades", "coin": sub["coin"] });
                            let rows = asked(&state, ApiRequest::BotInfo { grant: grant.clone(), body: ask })
                                .await
                                .ok()
                                .and_then(|v| v.as_array().cloned());
                            let known = seen.entry(key).or_default();
                            let (missing, whole) = match &rows {
                                Some(rows) => missing_trades(rows, known, from_ms),
                                None => (Vec::new(), false),
                            };
                            (filled, complete) = (missing.len(), whole);
                            if !missing.is_empty() {
                                let rows = Value::Array(missing);
                                note_trades(known, &rows);
                                let frame = json!({ "channel": "trades", "data": rows, "kerf": { "backfill": true } });
                                alive = alive && ws_say(&mut socket, frame.to_string()).await;
                            }
                        }
                        let gap = json!({ "channel": "kerfGap", "data": { "subscription": sub,
                            "from": from_ms, "to": to_ms, "filled": filled, "complete": complete } });
                        alive = alive && ws_say(&mut socket, gap.to_string()).await;
                    }
                    if !alive { break; }
                }
                // the exchange cuts the connection of all the bots on this one: it is not followed any more
                Ok(HubEvent::Refused(sub)) => {
                    if let Some(at) = subs.iter().position(|s| *s == *sub) {
                        subs.remove(at);
                        ws_count(grant.id, 0, -1);
                        let told = json!({ "channel": "error", "data": hl_core::ws_hub::refusal(&sub) });
                        if !ws_say(&mut socket, told.to_string()).await { break; }
                    }
                }
                // nothing was skipped for a bot that follows no market stream
                Err(RecvError::Lagged(_)) if keys.is_empty() => {}
                // a bot that fell behind is told, not silently skipped
                Err(RecvError::Lagged(n)) => {
                    let gap = json!({ "channel": "kerfGap", "data": { "skipped": n } });
                    if !ws_say(&mut socket, gap.to_string()).await { break; }
                }
                Err(RecvError::Closed) => break,
            },
            // the exchange is silent or away: the bot is told every second while it lasts
            // (before the first connection nothing is stale yet: the state is `connecting`)
            _ = chaos_beat.tick(), if chaos.is_some() => {
                if let Some(chaos) = &chaos {
                    chaos.beat(grant.id, hl_core::now_ms());
                }
            }
            dropped = async { match drops.as_mut() { Some(d) => d.recv().await, None => std::future::pending().await } } => {
                if dropped.is_ok_and(|bot| bot == grant.id) {
                    break;
                }
            }
            _ = token_beat.tick(), if !by_desk => {
                if token_gone(&state, &token, grant.id) {
                    let _ = ws_say(&mut socket, TOKEN_GONE.to_string()).await;
                    break;
                }
            }
            _ = beat.tick(), if !keys.is_empty() && tape.is_none() => {
                let stats = hub.stats();
                let quiet = hl_core::now_ms().saturating_sub(stats.last_frame_ms);
                let lost = stats.state() == "lost";
                // the hub drops a connection that does not answer its ping for 6 s; a book that stands behind a live one
                // is told after more than its longest pause (18 s on 2026-12-17). Trades and candles may be silent longer.
                let steady = keys.iter().any(|k| {
                    ["allMids", "l2Book", "activeAssetCtx"].iter().any(|s| k.starts_with(s))
                });
                if lost || (steady && stats.last_frame_ms > 0 && quiet > 30_000) {
                    // lost before any frame came: there is no age to tell
                    let quiet = (stats.last_frame_ms > 0).then_some(quiet);
                    let stale = json!({ "channel": "kerfStale", "data": { "state": stats.state(), "connected": stats.connected, "stale_ms": quiet } });
                    if !ws_say(&mut socket, stale.to_string()).await { break; }
                }
            }
            event = feed.recv() => match event {
                Ok((bot, channel, text)) => {
                    let wanted = subs.iter().any(|s| {
                        s.get("type").and_then(Value::as_str).and_then(user_channel) == Some(channel)
                    });
                    if bot == grant.id && wanted {
                        // the SDK files a message under the `user` it subscribed with
                        let out = if channel == "userFills" || channel == "userFundings" {
                            let user = subs.iter().find(|s| s["type"] == channel).map(user_of).unwrap_or_default();
                            match serde_json::from_str::<Value>(&text) {
                                Ok(mut v) => { v["data"]["user"] = json!(user); v.to_string() }
                                Err(_) => text.to_string(),
                            }
                        } else {
                            text.to_string()
                        };
                        if !ws_say(&mut socket, out).await {
                            break;
                        }
                    }
                }
                // a bot that fell behind its own account's news is told, and what can be read again is sent
                Err(RecvError::Lagged(n)) => {
                    let mut alive = true;
                    for sub in subs.clone() {
                        let Some(gap) = account_gap(&sub, n) else { continue };
                        alive = alive && ws_say(&mut socket, gap.to_string()).await;
                        if let Some(snap) = account_snapshot(&state, &grant, &sub).await {
                            alive = alive && ws_say(&mut socket, snap.to_string()).await;
                        }
                    }
                    if !alive { break; }
                }
                Err(RecvError::Closed) => break,
            },
        }
    }
    for sub in &subs {
        let market = sub
            .get("type")
            .and_then(Value::as_str)
            .is_some_and(|k| hl_core::ws_hub::MARKET_TYPES.contains(&k));
        if market {
            hub.unsubscribe(sub);
        }
    }
    ws_count(grant.id, -1, -(subs.len() as isize));
    if let Some(chaos) = &chaos {
        chaos.socket(grant.id, -1);
    }
}

// ---- the desk's page: make, list and remove bots (a signed-in page only) ----

#[derive(serde::Deserialize)]
struct NewBot {
    name: String,
    #[serde(default)]
    mode: Option<BotMode>,
    #[serde(default)]
    coins: Vec<String>,
    #[serde(default)]
    max_order_usd: f64,
    /// a LIVE bot is made on this word only
    #[serde(default)]
    confirm_live: bool,
    #[serde(default)]
    limits: Limits,
    /// REPLAY: the recording it plays (a name in the recordings folder)
    #[serde(default)]
    tape: Option<String>,
}

fn view(grant: &BotGrant) -> Value {
    json!({
        "id": grant.id,
        "name": grant.name,
        "mode": grant.mode,
        "coins": grant.coins,
        "max_order_usd": grant.max_order_usd,
        "max_leverage": grant.max_leverage,
        "strip_builder": grant.strip_builder,
        "limits": grant.limits,
        // another builder's code on the bot's orders in this run, null: none was seen
        "builder": crate::bots::builder_of(grant.id),
        "created_ms": grant.created_ms,
        "world_epoch": grant.world_epoch,
        "tape": grant.tape,
        "chaos": grant.chaos,
        "ack_host_risk": grant.ack_host_risk,
        "run_in": grant.run_in,
        "latency": grant.latency,
        "ws": {
            "connections": ws_counts().lock().ok().and_then(|m| m.get(&grant.id).map(|e| e.0)).unwrap_or(0),
            "subscriptions": ws_counts().lock().ok().and_then(|m| m.get(&grant.id).map(|e| e.1)).unwrap_or(0),
        },
        // (owner 20.12, RC7 «A») the bot's reads of the market by the way they were answered: the desk's socket, REST
        "reads": crate::bot_stream::counts(grant.id, hl_core::now_ms()),
    })
}

async fn list(State(state): State<Shared>) -> Response {
    let bots: Vec<Value> = state.bots.list().iter().map(view).collect();
    let url = state.core.read().await.network.ws_url();
    let mut hub = hub_view();
    hub["read_streams"] = json!(crate::bot_stream::held(url));
    hub["reads"] = crate::bot_stream::totals(hl_core::now_ms());
    Json(json!({ "bots": bots, "hub": hub, "base": format!("http://127.0.0.1:{}", state.addr.port()) }))
        .into_response()
}

/// The largest order is a limit too: it does not go with NO LIMITS.
fn no_cap_with_no_limits(limits: &Limits, max_order_usd: f64) -> Result<(), String> {
    if limits.no_limits && max_order_usd > 0.0 {
        return Err("no_limits is a choice of its own: it goes with no max_order_usd".into());
    }
    Ok(())
}

asked! {
    StopAsked,
    NewBot { "limits": Limits },
    BotOptions,
    WorldMove,
}

/// The limits a bot is made with. The word `no_limits` alone is enough: a number the caller left
/// out is not the desk's default then.
fn limits_of_a_new_bot(limits: Limits, max_order_usd: f64, live: bool) -> Result<Limits, String> {
    let all = if limits.no_limits && !limits.any_set() {
        Limits::none()
    } else {
        limits
    };
    all.check(live)?;
    no_cap_with_no_limits(&all, max_order_usd)?;
    Ok(all)
}

async fn create(State(state): State<Shared>, Strict(new): Strict<NewBot>) -> Response {
    let mode = new.mode.unwrap_or(BotMode::Paper);
    let desk_live = state.core.read().await.exec_mode == crate::config::ExecMode::Live;
    // REPLAY: the token's one market is its tape's
    let mut new = new;
    let tape = match (mode, new.tape.as_deref()) {
        (BotMode::Replay, Some(name)) => {
            let Some(dir) = state.cfg.read().ok().map(|c| c.dir()) else {
                return refuse(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "config",
                    "config lock poisoned",
                );
            };
            match tape_of(&dir, name) {
                Ok((_, market)) => {
                    new.coins = vec![market.clone()];
                    Some((name.to_string(), market))
                }
                Err(e) => return refuse(StatusCode::BAD_REQUEST, "tape", &e),
            }
        }
        (BotMode::Replay, None) => {
            return refuse(
                StatusCode::BAD_REQUEST,
                "tape",
                "a REPLAY bot names its recording: tape",
            )
        }
        _ => None,
    };
    if mode == BotMode::Live {
        return refuse(
            StatusCode::BAD_REQUEST,
            "live_through_checklist",
            "a bot reaches LIVE through PAPER: make it a PAPER bot and move it to LIVE from Bots (F8)",
        );
    }
    if mode == BotMode::Live && !new.confirm_live {
        return refuse(
            StatusCode::BAD_REQUEST,
            "live_needs_confirmation",
            "a LIVE bot sends real orders from the account: confirm it in the window",
        );
    }
    let live = mode == BotMode::Live;
    match limits_of_a_new_bot(std::mem::take(&mut new.limits), new.max_order_usd, live) {
        Ok(limits) => new.limits = limits,
        Err(e) => return refuse(StatusCode::BAD_REQUEST, "limits", &e),
    }
    // the markets in the exchange's spelling, or which names are none (a tape's market is its own)
    if tape.is_none() {
        match exact_coins(&state, std::mem::take(&mut new.coins)).await {
            Ok(coins) => new.coins = coins,
            Err(answer) => return answer,
        }
    }
    let on = state
        .cfg
        .read()
        .map(|c| state.ext.enabled(&c))
        .unwrap_or(false);
    if !on {
        // PAPER: the API is switched on for this run; LIVE: never by itself
        if desk_live || mode == BotMode::Live {
            return refuse(
                StatusCode::CONFLICT,
                "api_off",
                "the automation API is off: switch it on in Setup -> Extensions & API first",
            );
        }
        let forced = state
            .cfg
            .read()
            .map(|c| state.ext.force_on(&c))
            .unwrap_or(Err("config lock poisoned".into()));
        if let Err(e) = forced {
            return refuse(StatusCode::INTERNAL_SERVER_ERROR, "api_on_failed", &e);
        }
    }
    // a name no bot may have is refused before the sample is asked to give way: it does not leave for nothing
    if let Err(e) = crate::bots::clean_name(&new.name) {
        return refuse(StatusCode::BAD_REQUEST, "bot_refused", &e);
    }
    bot_sample::gives_way(&state, &new.name, mode, &new.coins).await;
    match state.bots.create_with(
        &new.name,
        mode,
        new.coins,
        new.max_order_usd,
        new.limits,
        hl_core::now_ms(),
    ) {
        Ok((grant, token)) => {
            let grant = match &tape {
                Some((name, market)) => match state.bots.set_tape(grant.id, name, market) {
                    Ok(Some(grant)) => grant,
                    Ok(None) => grant,
                    Err(e) => return refuse(StatusCode::INTERNAL_SERVER_ERROR, "bot_failed", &e),
                },
                None => grant,
            };
            let base = format!("http://127.0.0.1:{}/hl/{token}", state.addr.port());
            // the token is in this answer and nowhere else, and only once
            Json(json!({ "bot": view(&grant), "token": token, "base_url": base })).into_response()
        }
        Err(e) => refuse(StatusCode::BAD_REQUEST, "bot_refused", &e),
    }
}

#[derive(serde::Deserialize)]
struct BotOptions {
    #[serde(default)]
    max_leverage: Option<u32>,
    #[serde(default)]
    strip_builder: Option<bool>,
    /// the most one order may be worth, USD; 0 = no limit
    #[serde(default)]
    max_order_usd: Option<f64>,
    /// the fields named here change, the others stay; `no_limits: true` alone takes them all off
    #[serde(default)]
    limits: Option<serde_json::Map<String, Value>>,
    /// Chaos in the sandbox (PAPER and REPLAY tokens)
    #[serde(default)]
    chaos: Option<bool>,
    /// a person has read that a position without an exchange stop is not protected when this machine stops
    #[serde(default)]
    ack_host_risk: Option<bool>,
    /// its markets (empty: every market the desk allows), from an empty world
    #[serde(default)]
    coins: Option<Vec<String>>,
}

#[derive(serde::Deserialize)]
struct WorldMove {
    #[serde(default)]
    world: Option<BotMode>,
    #[serde(default)]
    latency: Option<crate::bots::Latency>,
    /// REPLAY: the recording to play
    #[serde(default)]
    tape: Option<String>,
    /// REPLAY: when the recording starts to play; named for a bot that is on it already, it plays
    /// from its beginning again
    #[serde(default)]
    start: Option<crate::replay_tape::TapeStart>,
    /// LIVE: its first fills held to small orders (the run-in); on unless the person turns it off
    #[serde(default)]
    run_in: Option<bool>,
}

/// A sandbox stops when no bot is left in its world: PAPER's
/// ([`crate::sandbox::Sandbox::let_go_paper`]) and each recording's.
async fn sandboxes_left(state: &Shared) {
    let bots = state.bots.list();
    if !bots.iter().any(|g| g.mode == BotMode::Paper) {
        state.sandbox.let_go_paper().await;
    }
    let Some(dir) = state.cfg.read().ok().map(|c| c.dir()) else {
        return;
    };
    let used: Vec<std::path::PathBuf> = bots
        .iter()
        .filter(|g| g.mode == BotMode::Replay)
        .filter_map(|g| tape_of(&dir, g.tape.as_deref()?).ok())
        .map(|(path, _)| path)
        .collect();
    state.sandbox.let_go_tapes(&used).await;
}

/// What a bot holds in the world it is in now, as the bot would read it: (resting orders, positions).
/// A read in the bot's world, as the bot would make it: from the desk's core or from the sandbox of
/// its world.
async fn ask_world(state: &Shared, grant: &BotGrant, body: Value) -> Result<Value, String> {
    match sandbox_of(state, grant).await {
        Some(Ok((base, secret))) => {
            let answer = pass_on(
                &base,
                &secret,
                &grant.token_sha256,
                "info",
                grant,
                Bytes::from(body.to_string()),
            )
            .await;
            let status = answer.status();
            let bytes = axum::body::to_bytes(answer.into_body(), 1 << 22)
                .await
                .map_err(|e| e.to_string())?;
            let value = serde_json::from_slice::<Value>(&bytes).map_err(|e| e.to_string())?;
            if status.is_success() {
                Ok(value)
            } else {
                Err(value["msg"]
                    .as_str()
                    .unwrap_or("the sandbox refused")
                    .to_string())
            }
        }
        Some(Err(_)) => Err("the sandbox of its world does not answer".into()),
        None => {
            asked(
                state,
                ApiRequest::BotInfo {
                    grant: grant.clone(),
                    body,
                },
            )
            .await
        }
    }
}

/// `GET /api/bots/state`: every bot as the page shows it - its settings, its state in its world
/// (read through the gateway: the page's reads do not count as the bot's) and its checklist.
/// The longest the Bots screen's poll waits on one bot's state: past it the row says so and the list still comes (RC7: a
/// second window in LIVE stood at "Loading…" behind polls that each waited on the account's first read).
const STATE_WAIT: Duration = Duration::from_secs(3);

async fn state_route(State(state): State<Shared>) -> Response {
    let dir = state.cfg.read().ok().map(|c| c.dir());
    let mut rows = Vec::new();
    for grant in state.bots.list() {
        let mut row = view(&grant);
        row["sample"] = bot_sample::mark(&state, grant.id);
        row["gate"] = crate::gate_meter::bot_view(grant.id, hl_core::now_ms());
        row["journal"] = json!(refusals_of(grant.id)
            .into_iter()
            .take(50)
            .collect::<Vec<_>>());
        match tokio::time::timeout(
            STATE_WAIT,
            ask_world(
                &state,
                &grant,
                json!({ "type": "kerfState", "kerfGateway": true }),
            ),
        )
        .await
        {
            Ok(Ok(answer)) => row["state"] = answer,
            Ok(Err(e)) => row["state_error"] = json!(e),
            Err(_) => row["state_error"] = json!("the desk is still reading this bot's state"),
        }
        if let Some(dir) = &dir {
            let records = crate::chaos::records_for(dir, &grant);
            let fills = if grant.mode == BotMode::Live {
                let ask = json!({ "type": "kerfReceipts", "limit": 2_000, "kerfGateway": true });
                tokio::time::timeout(STATE_WAIT, ask_world(&state, &grant, ask))
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .and_then(|v| v.as_array().map(Vec::len))
                    .unwrap_or(0)
            } else {
                0
            };
            row["checklist"] = crate::chaos::checklist(&grant, &records, fills);
            row["chaos_journal"] = json!(crate::chaos::journal(&records));
        }
        rows.push(row);
    }
    let now = hl_core::now_ms();
    let door = json!({ "unknown_tokens_1m": unknown_tokens_last_minute(now), "gate": crate::gate_meter::gate_view() });
    Json(json!({ "bots": rows, "now_ms": now, "door": door })).into_response()
}

/// A bot's markets as the core's market list spells them (`crate::bots::exact_coins`), or the
/// refusal to answer: a name that is no Hyperliquid market is never kept.
async fn exact_coins(state: &Shared, coins: Vec<String>) -> Result<Vec<String>, Response> {
    let answer = asked(state, ApiRequest::BotCoins { coins })
        .await
        .map_err(|e| refuse(StatusCode::SERVICE_UNAVAILABLE, "markets", &e))?;
    if let Some(why) = answer["refused"].as_str() {
        return Err(refuse(StatusCode::BAD_REQUEST, "unknown_market", why));
    }
    Ok(serde_json::from_value(answer["coins"].clone()).unwrap_or_default())
}

/// Asks the core of the bot's world what the bot still has there.
async fn held_in_world(state: &Shared, grant: &BotGrant) -> Result<crate::bot_held::Held, String> {
    let body = json!({ "type": "kerfHeld", "user": "0x0", "kerfGateway": true });
    let answer = match sandbox_of(state, grant).await {
        Some(Ok((base, secret))) => {
            // the desk has no token, only its hash: the sandbox takes that with its secret
            let answer = pass_on(
                &base,
                &secret,
                &grant.token_sha256,
                "info",
                grant,
                Bytes::from(body.to_string()),
            )
            .await;
            let ok = answer.status().is_success();
            let bytes = axum::body::to_bytes(answer.into_body(), 1 << 22)
                .await
                .map_err(|e| e.to_string())?;
            let answer = serde_json::from_slice::<Value>(&bytes).map_err(|e| e.to_string())?;
            if !ok {
                return Err(answer["msg"]
                    .as_str()
                    .unwrap_or("the sandbox of its world does not answer")
                    .to_string());
            }
            answer
        }
        Some(Err(_)) => return Err("the PAPER sandbox does not answer".into()),
        None => {
            let grant = grant.clone();
            asked(state, ApiRequest::BotInfo { grant, body }).await?
        }
    };
    serde_json::from_value(answer).map_err(|e| format!("what the bot holds was not read: {e}"))
}

/// (resting orders, positions) of [`held_in_world`].
#[cfg(test)]
async fn held_now(state: &Shared, grant: &BotGrant) -> Result<(usize, usize), String> {
    let held = held_in_world(state, grant).await?;
    Ok((held.orders, held.positions.len()))
}

/// `POST /api/bots/:id/world` `{"world":"paper"|"live","latency":"laptop"|"server"|"none"}`: a person moves
/// a bot to another world. Only an empty world is left: no resting order and no position of the bot
/// in it. A move to LIVE needs what a LIVE token needs (its markets, its largest position, its
/// silence). A request of the bot admitted before the move is refused after it.
/// How long a move waits for the bot's requests that are inside the door (a round trip to the exchange and back).
const DOOR_WAITS: u32 = if cfg!(test) { 8 } else { 200 };
const DOOR_WAIT: Duration = Duration::from_millis(25);

async fn world_route(
    State(state): State<Shared>,
    Path(id): Path<u32>,
    Strict(new): Strict<WorldMove>,
) -> Response {
    let Some(grant) = state.bots.list().into_iter().find(|g| g.id == id) else {
        return refuse(
            StatusCode::NOT_FOUND,
            "no_such_bot",
            "no bot with that number",
        );
    };
    let leaves_paper = new.world.is_some_and(|w| w != BotMode::Paper);
    if let Some(no) = bot_sample::keeps(&state, id, leaves_paper, "world") {
        return no;
    }
    let to_tape = match (new.world.unwrap_or(grant.mode), new.tape.as_deref()) {
        (BotMode::Replay, Some(name)) => {
            let Some(dir) = state.cfg.read().ok().map(|c| c.dir()) else {
                return refuse(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "config",
                    "config lock poisoned",
                );
            };
            match tape_of(&dir, name) {
                Ok((path, market)) => Some((name.to_string(), market, path)),
                Err(e) => return refuse(StatusCode::BAD_REQUEST, "tape", &e),
            }
        }
        (BotMode::Replay, None) if grant.tape.is_none() => {
            return refuse(
                StatusCode::BAD_REQUEST,
                "tape",
                "a REPLAY bot names its recording: tape",
            )
        }
        _ => None,
    };
    // a move to LIVE with the checklist still open: said in the journal, not refused
    let mut checklist_open: Option<String> = None;
    let another_tape = to_tape.as_ref().is_some_and(|(name, _, _)| {
        grant.mode == BotMode::Replay && grant.tape.as_deref() != Some(name)
    });
    // the same recording from its beginning: asked for by naming when it starts
    let again = grant.mode == BotMode::Replay && to_tape.is_some() && new.start.is_some();
    // held until this route has answered: the look at the world the bot leaves and the move are two steps
    let _held_at_the_door;
    if let Some(to) = new
        .world
        .filter(|w| *w != grant.mode)
        .or((another_tape || again).then_some(BotMode::Replay))
    {
        let Some(hold) = state.bots.hold(id) else {
            return refuse(
                StatusCode::CONFLICT,
                "world_moving",
                "this bot is being moved already",
            );
        };
        _held_at_the_door = hold;
        // its requests that are inside the door are answered first: one of them could place an order after the look
        let mut inside = state.bots.passing(id);
        for _ in 0..DOOR_WAITS {
            if inside == 0 {
                break;
            }
            tokio::time::sleep(DOOR_WAIT).await;
            inside = state.bots.passing(id);
        }
        if inside > 0 {
            let text = format!(
                "{} has {inside} request(s) on their way: A bot moves to another world when they have been answered. Move it again in a moment",
                grant.name
            );
            return refuse(StatusCode::CONFLICT, "world_not_empty", &text);
        }
        if to == BotMode::Live {
            // the checklist is advice (owner 19.12): what is still open goes into the journal, it does not hold the move
            let dir = state.cfg.read().ok().map(|c| c.dir()).unwrap_or_default();
            if let Err(e) = crate::chaos::may_go_live(&grant, &dir) {
                checklist_open = Some(e);
            }
            if let Err(e) = grant.limits.check(true) {
                return refuse(StatusCode::BAD_REQUEST, "limits", &e);
            }
        }
        match held_in_world(&state, &grant).await {
            Ok(held) => {
                if let Some(text) = held.refusal(&grant.name, "A bot moves to another world") {
                    return refuse(StatusCode::CONFLICT, "world_not_empty", &text);
                }
            }
            Err(e) => return refuse(StatusCode::SERVICE_UNAVAILABLE, "world", &e),
        }
    }
    // asked before anything of the bot or of a recording is changed: a move that is refused leaves both as they were
    let market = to_tape.as_ref().map(|(_, market, _)| market.as_str());
    if let Some(taken) = state.bots.move_refusal(id, new.world, market) {
        return refuse(StatusCode::CONFLICT, "market_taken", &taken);
    }
    if let Some((name, _, path)) = &to_tape {
        // the recording plays from its beginning, unless another bot is on it now
        let shared = |g: &BotGrant| {
            g.id != id && g.mode == BotMode::Replay && g.tape.as_deref() == Some(name)
        };
        let moves = grant.mode != BotMode::Replay || another_tape || again;
        if moves && state.bots.list().iter().any(shared) {
            let text =
                format!("{name} plays already for another bot: this one joins it where it is");
            journal(id, "event", "world", text);
        } else if moves {
            let start = new.start.unwrap_or_default();
            state.sandbox.play_from_start(path, start).await;
        }
    }
    let to_live = new.world == Some(BotMode::Live) && grant.mode != BotMode::Live;
    let run_in = new.run_in.unwrap_or(true);
    if to_live && grant.limits.unchecked {
        let text = format!(
            "{} was made by a pre-release build: check its limits and save them on its card in Bots, then move it to LIVE",
            grant.name
        );
        return refuse(StatusCode::CONFLICT, "limits_unchecked", &text);
    }
    if to_live {
        // its first fills there are held to small orders unless the person turned that off; Chaos stays in the sandbox
        if let Err(e) = state.bots.update(id, |g| {
            g.run_in = run_in;
            g.chaos = false;
        }) {
            return refuse(StatusCode::INTERNAL_SERVER_ERROR, "bot_failed", &e);
        }
    }
    let from = mode_word(grant.mode);
    let tape = to_tape
        .as_ref()
        .map(|(name, market, _)| (name.as_str(), market.as_str()));
    let moved = state
        .bots
        .set_world_and_tape(id, new.world, new.latency, tape);
    match moved {
        Ok(Some(moved)) => {
            // an order let through between the look and the move is still on the exchange: the bot stays with it
            if grant.mode == BotMode::Live && moved.mode != BotMode::Live {
                let left = match held_in_world(&state, &grant).await {
                    Ok(held) => held.refusal(&grant.name, "A bot moves to another world"),
                    Err(e) => Some(e),
                };
                if let Some(text) = left {
                    let back = state.bots.update(id, |g| {
                        let epoch = g.world_epoch + 1;
                        *g = grant.clone();
                        g.world_epoch = epoch;
                    });
                    if let Err(e) = back {
                        return refuse(StatusCode::INTERNAL_SERVER_ERROR, "bot_failed", &e);
                    }
                    return refuse(StatusCode::CONFLICT, "world_not_empty", &text);
                }
            }
            let to = mode_word(moved.mode);
            if from != to {
                journal(id, "event", "world", format!("moved {from} → {to}"));
            }
            if to_live {
                if let Some(open) = &checklist_open {
                    journal(id, "event", "world", format!("moved to LIVE · {open}"));
                }
                if !run_in {
                    journal(
                        id,
                        "event",
                        "world",
                        "run-in turned off: its first LIVE orders are not held to small sizes"
                            .to_string(),
                    );
                }
            }
            sandboxes_left(&state).await;
            Json(json!({ "bot": view(&moved) })).into_response()
        }
        Ok(None) => refuse(
            StatusCode::NOT_FOUND,
            "no_such_bot",
            "no bot with that number",
        ),
        Err(e) => refuse(StatusCode::INTERNAL_SERVER_ERROR, "bot_failed", &e),
    }
}

/// `GET /api/bots/:id/checklist`: what the bot has shown in its sandboxes, item by item; green lets
/// a person move it to LIVE.
async fn checklist_route(State(state): State<Shared>, Path(id): Path<u32>) -> Response {
    let Some(grant) = state.bots.list().into_iter().find(|g| g.id == id) else {
        return refuse(
            StatusCode::NOT_FOUND,
            "no_such_bot",
            "no bot with that number",
        );
    };
    let Some(dir) = state.cfg.read().ok().map(|c| c.dir()) else {
        return refuse(
            StatusCode::INTERNAL_SERVER_ERROR,
            "config",
            "config lock poisoned",
        );
    };
    let live_fills = if grant.mode == BotMode::Live {
        let ask = json!({ "type": "kerfReceipts", "limit": 2_000, "kerfGateway": true });
        asked(
            &state,
            ApiRequest::BotInfo {
                grant: grant.clone(),
                body: ask,
            },
        )
        .await
        .ok()
        .and_then(|v| v.as_array().map(Vec::len))
        .unwrap_or(0)
    } else {
        0
    };
    let records = crate::chaos::records_for(&dir, &grant);
    Json(crate::chaos::checklist(&grant, &records, live_fills)).into_response()
}

/// `POST /api/bots/:id/checklist/reset`: a person starts a bot's checklist from 0 - its minutes and
/// what it met in its sandboxes go, and green is earned again. Not for a LIVE bot: its checklist is
/// what let it there.
async fn checklist_reset(State(state): State<Shared>, Path(id): Path<u32>) -> Response {
    let Some(grant) = state.bots.list().into_iter().find(|g| g.id == id) else {
        return refuse(
            StatusCode::NOT_FOUND,
            "no_such_bot",
            "no bot with that number",
        );
    };
    if grant.mode == BotMode::Live {
        return refuse(
            StatusCode::CONFLICT,
            "checklist",
            "a LIVE bot's checklist is what let it there: move it to PAPER first to start it over",
        );
    }
    let now = hl_core::now_ms();
    match state.bots.update(id, |g| g.checklist_from_ms = now) {
        Ok(Some(grant)) => {
            journal(
                id,
                "event",
                "checklist",
                "checklist started over from 0".into(),
            );
            let dir = state.cfg.read().ok().map(|c| c.dir()).unwrap_or_default();
            let records = crate::chaos::records_for(&dir, &grant);
            Json(json!({ "bot": view(&grant), "checklist": crate::chaos::checklist(&grant, &records, 0) }))
                .into_response()
        }
        Ok(None) => refuse(
            StatusCode::NOT_FOUND,
            "no_such_bot",
            "no bot with that number",
        ),
        Err(e) => refuse(StatusCode::INTERNAL_SERVER_ERROR, "bot_failed", &e),
    }
}

/// `POST /api/bots/:id/token`: a new token for the bot, shown once; the one it had opens nothing
/// from now on. A lost token is no reason to make the bot again without its checklist.
async fn token_route(State(state): State<Shared>, Path(id): Path<u32>) -> Response {
    if let Some(no) = bot_sample::keeps(&state, id, true, "token") {
        return no;
    }
    match state.bots.new_token(id) {
        Ok(Some((grant, token))) => {
            journal(
                id,
                "event",
                "token",
                "a new token: the old one opens nothing".into(),
            );
            let base = format!("http://127.0.0.1:{}/hl/{token}", state.addr.port());
            Json(json!({ "bot": view(&grant), "token": token, "base_url": base })).into_response()
        }
        Ok(None) => refuse(
            StatusCode::NOT_FOUND,
            "no_such_bot",
            "no bot with that number",
        ),
        Err(e) => refuse(StatusCode::INTERNAL_SERVER_ERROR, "bot_failed", &e),
    }
}

/// `POST /api/bots/:id/options`: the highest leverage the bot may set, and whether another builder's code is taken
/// off its orders.
async fn options(
    State(state): State<Shared>,
    Path(id): Path<u32>,
    Strict(new): Strict<BotOptions>,
) -> Response {
    // Chaos moves a PAPER bot between the desk and its sandbox, and new markets are another place to
    // trade: both from an empty world, as a move is
    let Some(was) = state.bots.list().into_iter().find(|g| g.id == id) else {
        return refuse(
            StatusCode::NOT_FOUND,
            "no_such_bot",
            "no bot with that number",
        );
    };
    let not_plain = new.chaos == Some(true) || new.coins.is_some();
    if let Some(no) = bot_sample::keeps(&state, id, not_plain, "options") {
        return no;
    }
    let new_coins = match new.coins.clone() {
        Some(coins) if was.mode != BotMode::Replay => match exact_coins(&state, coins).await {
            Ok(coins) => Some(coins),
            Err(answer) => return answer,
        },
        coins => coins.map(|c| {
            c.iter()
                .map(|c| c.trim().to_string())
                .filter(|c| !c.is_empty())
                .collect::<Vec<_>>()
        }),
    };
    let coins_change = new_coins.as_ref().is_some_and(|c| *c != was.coins);
    if coins_change && was.mode == BotMode::Replay {
        let text = "a REPLAY bot trades its tape's market: move it to PAPER to name others";
        return refuse(StatusCode::BAD_REQUEST, "coins", text);
    }
    let chaos_change = new.chaos.is_some_and(|c| c != was.chaos);
    if chaos_change || coins_change {
        match held_in_world(&state, &was).await {
            Ok(held) => {
                let what = if chaos_change {
                    "Chaos changes"
                } else {
                    "Its markets change"
                };
                if let Some(text) = held.refusal(&was.name, what) {
                    return refuse(StatusCode::CONFLICT, "world_not_empty", &text);
                }
            }
            Err(e) => return refuse(StatusCode::SERVICE_UNAVAILABLE, "world", &e),
        }
    }
    if let (true, Some(coins)) = (coins_change, new_coins) {
        match state.bots.set_coins(id, coins) {
            Ok(_) => {}
            Err(e) => return refuse(StatusCode::CONFLICT, "coins", &e),
        }
    }
    if new.chaos.is_some() || new.ack_host_risk.is_some() {
        let Some(grant) = state.bots.list().into_iter().find(|g| g.id == id) else {
            return refuse(
                StatusCode::NOT_FOUND,
                "no_such_bot",
                "no bot with that number",
            );
        };
        if new.chaos == Some(true) && grant.mode == BotMode::Live {
            return refuse(
                StatusCode::BAD_REQUEST,
                "chaos",
                "Chaos is for PAPER and REPLAY: a LIVE token meets the exchange as it is",
            );
        }
        let set = state.bots.update(id, |g| {
            g.chaos = new.chaos.unwrap_or(g.chaos);
            g.ack_host_risk = new.ack_host_risk.unwrap_or(g.ack_host_risk);
        });
        if let Err(e) = set {
            return refuse(StatusCode::INTERNAL_SERVER_ERROR, "bot_failed", &e);
        }
    }
    if new
        .max_order_usd
        .is_some_and(|usd| !usd.is_finite() || usd < 0.0)
    {
        let text = "the most one order may be worth must be a number, 0 or more";
        return refuse(StatusCode::BAD_REQUEST, "limits", text);
    }
    let mut limits = None;
    let mut max_order_usd = new.max_order_usd;
    if let Some(changes) = new.limits {
        let Some(grant) = state.bots.list().into_iter().find(|g| g.id == id) else {
            return refuse(
                StatusCode::NOT_FOUND,
                "no_such_bot",
                "no bot with that number",
            );
        };
        // NO LIMITS starts from none; a limit set after it ends it
        let mut all = if changes.get("no_limits") == Some(&json!(true)) {
            json!(Limits::none())
        } else if changes.is_empty() {
            json!(grant.limits)
        } else {
            json!(Limits {
                no_limits: false,
                ..grant.limits
            })
        };
        let known = all.as_object_mut().expect("limits are an object");
        for (name, value) in changes {
            if known.insert(name.clone(), value).is_none() {
                let text = format!("there is no limit `{name}`");
                return refuse(StatusCode::BAD_REQUEST, "limits", &text);
            }
        }
        let checked = serde_json::from_value::<Limits>(all)
            .map_err(|e| e.to_string())
            .and_then(|l| {
                l.check(grant.mode == BotMode::Live)?;
                no_cap_with_no_limits(&l, max_order_usd.unwrap_or(0.0))?;
                Ok(l)
            });
        match checked {
            Ok(l) => {
                // NO LIMITS takes the largest order off too
                if l.no_limits {
                    max_order_usd = Some(0.0);
                }
                limits = Some(l);
            }
            Err(e) => return refuse(StatusCode::BAD_REQUEST, "limits", &e),
        }
    }
    let set = state.bots.set_options(
        id,
        new.max_leverage,
        new.strip_builder,
        max_order_usd,
        limits,
    );
    match set {
        Ok(Some(grant)) => Json(json!({ "bot": view(&grant) })).into_response(),
        Ok(None) => refuse(
            StatusCode::NOT_FOUND,
            "no_such_bot",
            "no bot with that number",
        ),
        Err(e) => refuse(StatusCode::INTERNAL_SERVER_ERROR, "bot_failed", &e),
    }
}

/// A person lets a bot go on after its daily loss or after somebody else's trade on its market. The bot cannot do it with
/// its token.
async fn resume(State(state): State<Shared>, Path(id): Path<u32>) -> Response {
    if !state.bots.list().iter().any(|g| g.id == id) {
        return refuse(
            StatusCode::NOT_FOUND,
            "no_such_bot",
            "no bot with that number",
        );
    }
    // KERF's own sample bot has no program outside that waits to go on: its run ended with the stop
    if let Some(answer) = bot_sample::resumes(&state, id).await {
        return answer;
    }
    let grant = state.bots.list().into_iter().find(|g| g.id == id);
    // a bot in a sandbox is resumed there; one in the desk's core, in the core
    let answer = match grant {
        Some(grant) if sandbox_of(&state, &grant).await.is_some() => {
            act_in_world(&state, &grant, json!({ "type": "kerfResume" })).await
        }
        _ => asked(&state, ApiRequest::BotResume { bot: id }).await,
    };
    match answer {
        // the file last: while it says "stopped" the bot is refused, so a resume that could not be written is none
        Ok(answer) => match state.bots.keep_stop(id, false) {
            Ok(_) => Json(answer).into_response(),
            Err(e) => refuse(
                StatusCode::INTERNAL_SERVER_ERROR,
                "not_resumed",
                &format!("the bot stays stopped: the bots' file could not be written ({e})"),
            ),
        },
        Err(e) => refuse(StatusCode::CONFLICT, "not_resumed", &e),
    }
}

/// The token dies at once (its open sockets within a second); then the bot's resting orders are canceled, but not its
/// reduce-only ones: a position it leaves keeps its stops (the position and they are the account's from now). The
/// answer says what the exchange said of them.
async fn remove(State(state): State<Shared>, Path(id): Path<u32>) -> Response {
    let grant = state.bots.list().into_iter().find(|g| g.id == id);
    match state.bots.remove(id) {
        Ok(true) => {
            if let Ok(mut map) = buckets().lock() {
                map.remove(&id);
            }
            crate::gate_meter::forget(id);
            // (owner 19.12) a bot is held by its own limits only: the extension cap is for extensions, not bots
            let cap_usd = NO_CAP;
            let mut left = None;
            if let Some(grant) = grant {
                // The bot's world is told that it is removed: its orders that open are taken off, and it is on no
                // market any more. A PAPER sandbox that runs is another process and hears it through its door (it
                // heard nothing, and the orders of a removed bot stayed resting there); none is started to be told.
                let action = json!({ "type": "kerfRemoved" });
                let desk_live = state.core.read().await.exec_mode == crate::config::ExecMode::Live;
                let in_sandbox = grant.mode == BotMode::Paper && (desk_live || grant.chaos);
                let answer = if in_sandbox {
                    match state.sandbox.is_running().await {
                        true => act_in_world(&state, &grant, action).await,
                        false => Ok(json!({ "status": "ok" })),
                    }
                } else {
                    let exit = ApiRequest::BotAction {
                        grant,
                        action,
                        cap_usd,
                        request: None,
                    };
                    asked(&state, exit).await
                };
                left = match answer {
                    Ok(answer) if answer["status"] == "ok" => None,
                    Ok(answer) => answer["response"].as_str().map(str::to_string),
                    Err(e) => Some(e),
                };
            }
            sandboxes_left(&state).await;
            Json(json!({ "ok": true, "orders_canceled": left.is_none(), "note": left }))
                .into_response()
        }
        Ok(false) => refuse(
            StatusCode::NOT_FOUND,
            "no_such_bot",
            "no bot with that number",
        ),
        Err(e) => refuse(StatusCode::INTERNAL_SERVER_ERROR, "bot_failed", &e),
    }
}

pub fn ui_router() -> Router<Shared> {
    Router::new()
        .route("/api/bots", get(list).post(create))
        .route("/api/bots/state", get(state_route))
        .route("/api/bots/:id", delete(remove))
        .route("/api/bots/:id/options", post(options))
        .route("/api/bots/:id/resume", post(resume))
        .route("/api/bots/:id/stop", post(stop_route))
        .route("/api/bots/:id/world", post(world_route))
        .route("/api/bots/:id/checklist", get(checklist_route))
        .route("/api/bots/:id/checklist/reset", post(checklist_reset))
        .route("/api/bots/:id/token", post(token_route))
        .route("/api/bots/sample", post(bot_sample::start))
        .route("/api/bots/:id/name", post(bot_name::rename))
}

// KERF's own sample bot: one PAPER bot the desk runs through this door (v1.3.1).
#[path = "bot_sample.rs"]
mod bot_sample;

#[path = "bot_name.rs"]
mod bot_name;

#[cfg(test)]
#[path = "audit130_gateway_tests.rs"]
mod audit130_gateway_tests;

#[cfg(test)]
mod tests {
    use super::*;

    /// (owner 20.12) a held-back read says in words whose reads filled the minute, and the bot's journal gets one line a
    /// half-minute, counted.
    #[tokio::test]
    async fn a_held_back_read_says_why_and_leaves_one_counted_line_in_the_journal() {
        let bot = 4_207;
        let body = |r: Response| async move {
            let bytes = axum::body::to_bytes(r.into_body(), 1 << 16).await.unwrap();
            serde_json::from_slice::<Value>(&bytes).unwrap()
        };
        let past = budget_refusal(bot, "3500|760|1200|720|700|720");
        assert_eq!(past.status(), StatusCode::TOO_MANY_REQUESTS);
        let past = body(past).await;
        assert_eq!(
            past["msg"],
            "KERF: this bot used 700 of 720 weight this minute, retry in 4 s"
        );
        assert_eq!(past["budget"]["bot_used"], 700);
        let busy = body(budget_refusal(bot, "900|890|1200|900|40|720")).await;
        assert_eq!(
            busy["msg"],
            "KERF: this address's minute is busy (890 of 1200 weight, 300 kept for the desk's orders); this bot used 40 of 720, retry in 1 s"
        );
        // another bot's reads are not called this one's
        let others = body(budget_refusal(bot + 1, "3500|760|1200|720|40|720|700")).await;
        assert_eq!(
            others["msg"],
            "KERF: the bots together used 700 of their 720 weight this minute (this bot 40), retry in 4 s"
        );
        let lines: Vec<Value> = refusals_of(bot)
            .into_iter()
            .filter(|j| j["rule"] == "throttled")
            .collect();
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert!(
            lines[0]["text"]
                .as_str()
                .unwrap()
                .starts_with("throttled ×2: this address's minute is busy"),
            "{}",
            lines[0]
        );
    }

    /// RC7 (owner 20.12): in its first minute a bot's read waits up to 8 s at the door, after it 2 s; a bot back
    /// after ten minutes away starts again.
    #[test]
    fn a_bot_waits_longer_at_the_door_in_its_first_minute() {
        let bot = 4_000_000 + (hl_core::now_ms() % 1_000) as u32;
        let t0 = 1_000_000_000;
        assert_eq!(read_wait(bot, t0), START_READ_WAIT);
        assert_eq!(read_wait(bot, t0 + 59_000), START_READ_WAIT);
        assert_eq!(read_wait(bot, t0 + 61_000), READ_WAIT);
        assert_eq!(
            read_wait(bot, t0 + 61_000 + AWAY_READ_MS + 1),
            START_READ_WAIT
        );
    }

    #[test]
    fn a_librarys_start_up_actions_are_routine_not_refusals() {
        let approve = Bytes::from(
            r#"{"action":{"type":"approveBuilderFee","maxFeeRate":"0.01%"},"nonce":1}"#,
        );
        let referrer = Bytes::from(r#"{"action":{"type":"setReferrer","code":"X"},"nonce":1}"#);
        let order = Bytes::from(
            r#"{"action":{"type":"order","orders":[]},"nonce":1,"note":"approveBuilderFee"}"#,
        );
        assert_eq!(routine_action(&approve), Some("approveBuilderFee"));
        assert_eq!(routine_action(&referrer), Some("setReferrer"));
        assert_eq!(routine_action(&order), None);
    }

    #[test]
    fn the_journal_keeps_each_refusal_in_the_servers_words() {
        let limit = "limit max_order: this order is worth $120, above the $50 limit of this bot";
        let order = json!({ "status": "ok", "response": { "type": "order", "data": { "statuses": [
            { "resting": { "oid": 1 } }, { "error": limit } ] } } });
        assert_eq!(
            refusals_in(StatusCode::OK, &order),
            vec![("max_order".to_string(), limit.to_string())]
        );
        let whole =
            json!({ "status": "err", "response": "a person stops and resumes a bot, in the desk" });
        assert_eq!(refusals_in(StatusCode::OK, &whole)[0].0, "refused");
        let http =
            json!({ "code": "checklist", "msg": "goes to LIVE once its checklist is green" });
        assert_eq!(
            refusals_in(StatusCode::CONFLICT, &http)[0],
            (
                "checklist".to_string(),
                "goes to LIVE once its checklist is green".to_string()
            )
        );
        assert!(refusals_in(StatusCode::OK, &json!({ "status": "ok", "response": { "type": "cancel", "data": { "statuses": ["success"] } } })).is_empty());
        // the journal tells KERF's refusals from the exchange's own answer to an order KERF let through
        let cross = "Post only order would have immediately matched, bbo was 100@101";
        let crossed = json!({ "status": "ok", "response": { "type": "order", "data": { "statuses": [{ "error": cross }] } } });
        assert!(exchange_said(StatusCode::OK, &crossed, cross));
        assert!(!exchange_said(StatusCode::OK, &order, limit));
        assert!(!exchange_said(
            StatusCode::OK,
            &whole,
            "a person stops and resumes a bot, in the desk"
        ));
        assert!(!exchange_said(
            StatusCode::CONFLICT,
            &http,
            "goes to LIVE once its checklist is green"
        ));
        // a cancel after the fill is late, not a no
        assert!(late_cancel(
            "Order was never placed, already canceled, or filled. asset=0"
        ));
        assert!(!late_cancel(cross));
        // a bot cannot stop or resume itself
        assert!(by_person_only(&Bytes::from(
            json!({ "action": { "type": "kerfResume" } }).to_string()
        )));
        assert!(!by_person_only(&Bytes::from(
            json!({ "action": { "type": "kerfExit" } }).to_string()
        )));
        // nor say of itself that it is removed
        assert!(by_person_only(&Bytes::from(
            json!({ "action": { "type": "kerfRemoved" } }).to_string()
        )));
    }

    fn with(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in pairs {
            headers.insert(*name, value.parse().unwrap());
        }
        headers
    }

    #[test]
    fn a_frame_keeps_the_exchanges_bytes_and_gets_its_number_and_age() {
        let frame = r#"{"channel":"bbo","data":{"coin":"BTC","time":5}}"#;
        let out: Value = serde_json::from_str(&stamp(frame, 42, 7)).unwrap();
        assert_eq!(out["channel"], "bbo");
        assert_eq!(out["data"], json!({ "coin": "BTC", "time": 5 }));
        assert_eq!(out["kerf"], json!({ "seq": 42, "stale_ms": 7 }));
    }

    /// The connection was away for 30 s: the trades the bot was sent before it are not sent
    /// again, the ones of those 30 s are, oldest first.
    #[test]
    fn a_gap_of_thirty_seconds_is_filled_with_the_trades_the_bot_was_not_sent() {
        let trade = |tid: u64, time: u64| json!({ "coin": "BTC", "px": "1", "sz": "1", "time": time, "tid": tid });
        let mut seen = VecDeque::new();
        note_trades(&mut seen, &json!([trade(1, 99_000), trade(2, 99_900)]));
        let from_ms = 100_000;
        // what the exchange answers after the reconnect, newest first: it reaches back past the gap
        let rows = vec![
            trade(6, 130_500),
            trade(5, 121_000),
            trade(4, 110_000),
            trade(3, 100_200),
            trade(2, 99_900),
            trade(1, 99_000),
        ];
        let (missing, whole) = missing_trades(&rows, &seen, from_ms);
        let tids: Vec<u64> = missing.iter().map(|r| r["tid"].as_u64().unwrap()).collect();
        assert_eq!(tids, vec![3, 4, 5, 6]);
        assert!(
            whole,
            "the answer starts before the gap: nothing is missing"
        );
        // the live stream sent 6 meanwhile: it is not repeated
        note_trades(&mut seen, &json!([trade(6, 130_500)]));
        let (missing, _) = missing_trades(&rows, &seen, from_ms);
        assert_eq!(missing.len(), 3);
        // a busy market: the answer holds only the last trades and does not reach the gap's start
        let (missing, whole) = missing_trades(&rows[..2], &VecDeque::new(), from_ms);
        assert_eq!(missing.len(), 2);
        assert!(!whole, "the bot is told that trades are still missing");
        // a trade from long before the gap that this socket never saw is not part of the gap
        let (missing, _) = missing_trades(&[trade(9, 50_000)], &VecDeque::new(), from_ms);
        assert!(missing.is_empty());
    }

    /// What a bot's sandboxes keep after a clean run of Chaos in both worlds, and the host risk read:
    /// its checklist is green.
    fn green(state: &Shared, id: u32) {
        use crate::chaos::{Outcome, Record, SCENARIO};
        let dir = state.cfg.read().unwrap().dir();
        let folders = [
            ("paper", dir.join("sandbox").join("checklist")),
            (
                "replay",
                dir.join("sandbox")
                    .join("replay")
                    .join("t")
                    .join("checklist"),
            ),
        ];
        for (world, folder) in folders {
            std::fs::create_dir_all(&folder).unwrap();
            let record = Record {
                bot: id,
                world: world.into(),
                at_work_ms: 61 * 60_000,
                outcomes: SCENARIO
                    .iter()
                    .map(|s| Outcome {
                        situation: *s,
                        at_ms: 1,
                        ok: true,
                        what: String::new(),
                    })
                    .collect(),
                ..Record::default()
            };
            std::fs::write(
                folder.join(format!("{id}.json")),
                serde_json::to_vec(&record).unwrap(),
            )
            .unwrap();
        }
        state.bots.update(id, |g| g.ack_host_risk = true).unwrap();
    }

    /// A desk of the tests that listens: (its state, its address).
    async fn listening(
        name: &str,
        secret: Option<&str>,
        sandbox: Option<crate::sandbox::Sandbox>,
    ) -> (Shared, std::net::SocketAddr) {
        listening_with(name, secret, sandbox, None).await
    }

    /// [`listening`] with the Chaos of a sandbox.
    async fn listening_with(
        name: &str,
        secret: Option<&str>,
        sandbox: Option<crate::sandbox::Sandbox>,
        chaos_period_ms: Option<u64>,
    ) -> (Shared, std::net::SocketAddr) {
        let dir = std::env::temp_dir().join(format!("kerf-{name}-{}", hl_core::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cfg = crate::config::Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            ..Default::default()
        };
        cfg.extensions.enabled = true;
        cfg.extensions.max_order_usd = 1_000.0;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mut state = crate::api::offline_state_in(cfg, addr);
        std::sync::Arc::get_mut(&mut state)
            .expect("only this test holds it")
            .sandbox_secret = secret.map(String::from);
        if let Some(sandbox) = sandbox {
            std::sync::Arc::get_mut(&mut state).unwrap().sandbox = sandbox;
        }
        if let Some(period) = chaos_period_ms {
            std::sync::Arc::get_mut(&mut state).unwrap().chaos = Some(std::sync::Arc::new(
                crate::chaos::Chaos::new(&dir, "paper", period),
            ));
        }
        let served = state.clone();
        tokio::spawn(async move { axum::serve(listener, crate::api::router(served)).await });
        (state, addr)
    }

    /// (a newcomer on a running desk, 23.12) The order PAUSE BOTS holds back never left the desk: it is the desk's
    /// refusal under the rule "pause". The bot's journal called it "rejected by the exchange", and it was in no count.
    #[test]
    fn an_order_held_back_by_pause_is_the_desks_refusal_and_not_the_exchanges() {
        let text = format!(
            "{}: PAUSE BOTS holds the bots, no new order until RESUME BOTS",
            crate::core::BOTS_PAUSED
        );
        let answer = json!({ "status": "ok", "response": { "type": "order", "data": { "statuses": [{ "error": text }] } } });
        let found = refusals_in(StatusCode::OK, &answer);
        let theirs = exchange_said(StatusCode::OK, &answer, &text);
        println!("PPV_REACHED the pause in the journal: {found:?}, said by the exchange: {theirs}");
        assert_eq!(found, vec![("pause".to_string(), text.clone())]);
        assert!(!theirs, "the desk said it");
        // the exchange's own no to an order that went out stays the exchange's
        let crossed = "Post only order would have immediately matched, bbo was 9.9@10.";
        assert!(exchange_said(StatusCode::OK, &answer, crossed));
    }

    /// `KERF_SANDBOX_SECRET` in the environment of a desk that trades LIVE: rights written into a header by somebody who
    /// knows that secret are not taken - not for LIVE, and not while the desk is LIVE. In a PAPER desk they are, as the
    /// sandbox needs.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn rights_in_a_header_are_not_taken_by_a_desk_that_trades_live() {
        let secret = "0123456789abcdef0123456789abcdef0123456789abcdef";
        let (desk, _) = listening("not-a-sandbox", Some(secret), None).await;
        let (made, token) = desk
            .bots
            .create("mm", BotMode::Paper, Vec::new(), 1_000.0, 1)
            .unwrap();
        // the rights as somebody would write them: a bot the desk's list does not have
        let written = |mode: BotMode| {
            let grant = BotGrant {
                id: 77,
                name: "written".into(),
                mode,
                ..made.clone()
            };
            let mut headers = HeaderMap::new();
            headers.insert(crate::sandbox::SECRET_HEADER, secret.parse().unwrap());
            headers.insert(
                crate::sandbox::GRANT_HEADER,
                serde_json::to_string(&grant).unwrap().parse().unwrap(),
            );
            headers
        };
        let taken = |mode: BotMode| sandbox_grant(&desk, &token, &written(mode)).map(|g| g.id);
        assert_eq!(taken(BotMode::Paper), Some(77), "a PAPER desk is a sandbox");
        assert_eq!(taken(BotMode::Live), None, "a sandbox has no LIVE bots");
        desk.core.write().await.exec_mode = crate::config::ExecMode::Live;
        assert_eq!(taken(BotMode::Paper), None, "a LIVE desk is no sandbox");
        assert_eq!(taken(BotMode::Live), None);
        assert!(
            admit(&desk, &token, &written(BotMode::Live)).is_ok_and(|g| g.id == made.id),
            "the token's own rights, from the desk's list"
        );
    }

    /// A PAPER bot of a LIVE desk trades in the sandbox through the desk's own address: its order
    /// rests there and not on the desk, its socket is joined there, and the sandbox takes the
    /// token's rights only with its secret.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_paper_bot_of_a_live_desk_trades_in_the_sandbox_through_the_same_address() {
        let secret = "0123456789abcdef0123456789abcdef0123456789abcdef";
        let (sandbox, sandbox_at) = listening("sandbox", Some(secret), None).await;
        let at = crate::sandbox::Sandbox::at(sandbox_at.to_string(), secret.into(), None);
        let (desk, desk_at) = listening("live", None, Some(at)).await;
        desk.core.write().await.exec_mode = crate::config::ExecMode::Live;
        let (grant, token) = desk
            .bots
            .create("mm", BotMode::Paper, Vec::new(), 1_000.0, 1)
            .unwrap();
        let grant = desk
            .bots
            .set_world(grant.id, None, Some(crate::bots::Latency::None))
            .unwrap()
            .unwrap();
        let body = |response: Response| async {
            let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await;
            serde_json::from_slice::<Value>(&bytes.unwrap()).unwrap()
        };
        let send = |nonce: u64| {
            let request = json!({ "nonce": nonce, "signature": {}, "action": { "type": "order", "grouping": "na",
                "orders": [{ "a": 0, "b": true, "p": "9", "s": "100", "r": false, "t": { "limit": { "tif": "Alo" } } }] } });
            exchange(
                State(desk.clone()),
                Path(token.clone()),
                HeaderMap::new(),
                Bytes::from(request.to_string()),
            )
        };
        // the sandbox takes orders from its first book on
        let mut nonce = 1_000;
        loop {
            let answer = body(send(nonce).await).await;
            if answer.to_string().contains("resting") {
                break;
            }
            assert!(nonce < 1_100, "no book in the sandbox: {answer}");
            nonce += 1;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let open = |state: Shared| {
            let grant = grant.clone();
            async move {
                asked(
                    &state,
                    ApiRequest::BotInfo {
                        grant,
                        body: json!({ "type": "openOrders" }),
                    },
                )
                .await
                .unwrap()
                .as_array()
                .unwrap()
                .len()
            }
        };
        assert_eq!(
            open(sandbox.clone()).await,
            1,
            "the order rests in the sandbox"
        );
        assert_eq!(open(desk.clone()).await, 0, "and not on the LIVE desk");
        // a read through the desk answers from the sandbox
        let read = info(
            State(desk.clone()),
            Path(token.clone()),
            HeaderMap::new(),
            Bytes::from(json!({ "type": "openOrders", "user": "0x0" }).to_string()),
        )
        .await;
        assert_eq!(body(read).await.as_array().map(Vec::len), Some(1));

        // the socket: joined to the sandbox's, a subscription is answered from there
        use futures_util::{SinkExt, StreamExt};
        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{desk_at}/hl/{token}/ws"))
            .await
            .expect("the desk takes the socket");
        ws.send(tokio_tungstenite::tungstenite::Message::Text(
            json!({ "method": "subscribe", "subscription": { "type": "orderUpdates", "user": "0x0" } }).to_string(),
        ))
        .await
        .unwrap();
        let heard = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("an answer within 5 s")
            .unwrap()
            .unwrap();
        assert!(
            heard.to_string().contains("subscriptionResponse"),
            "{heard}"
        );
        // `post` over the socket: the same door as /info and /exchange, passed on to the sandbox, answered by id
        macro_rules! posted {
            ($id:expr, $request:expr $(,)?) => {
                async {
                    let id: u64 = $id;
                    let frame = json!({ "method": "post", "id": id, "request": $request }).to_string();
                    ws.send(tokio_tungstenite::tungstenite::Message::Text(frame))
                        .await
                        .unwrap();
                    loop {
                        let heard = tokio::time::timeout(Duration::from_secs(5), ws.next())
                            .await
                            .expect("a post is answered within 5 s")
                            .unwrap()
                            .unwrap();
                        let v: Value = serde_json::from_str(&heard.to_string()).unwrap_or(Value::Null);
                        if v["channel"] == "post" && v["data"]["id"] == id {
                            break v["data"]["response"].clone();
                        }
                    }
                }
            };
        }
        let read = posted!(
            7,
            json!({ "type": "info", "payload": { "type": "openOrders", "user": "0x0" } }),
        )
        .await;
        assert_eq!(read["type"], "info", "{read}");
        assert_eq!(read["payload"]["type"], "openOrders");
        assert_eq!(
            read["payload"]["data"].as_array().map(Vec::len),
            Some(1),
            "{read}"
        );
        let order = json!({ "type": "order", "grouping": "na", "orders": [{ "a": 0, "b": true, "p": "9", "s": "100", "r": false, "t": { "limit": { "tif": "Alo" } } }] });
        let acted = posted!(8, json!({ "type": "action", "payload": { "action": order, "nonce": nonce + 1, "signature": {} } })).await;
        assert_eq!(acted["type"], "action", "{acted}");
        assert_eq!(acted["payload"]["status"], "ok", "{acted}");
        let wrong = posted!(9, json!({ "type": "transfer", "payload": {} })).await;
        assert_eq!(wrong["type"], "error", "{wrong}");

        // without the secret the sandbox knows no such token
        let wrong = pass_on(
            &sandbox_at.to_string(),
            "not-the-secret-of-this-sandbox-0000000000000",
            &token,
            "info",
            &grant,
            Bytes::from(json!({ "type": "openOrders", "user": "0x0" }).to_string()),
        )
        .await;
        assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);
        // a LIVE desk's own PAPER desk: nothing is passed on
        desk.core.write().await.exec_mode = crate::config::ExecMode::Paper;
        assert!(sandbox_of(&desk, &grant).await.is_none());
    }

    /// (23.12, a real desk) The recording's market is another bot's: the answer was a 500 and the bot was left in PAPER
    /// with that one market and the recording.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_move_to_a_recording_whose_market_is_taken_is_a_409_and_changes_nothing() {
        use crate::replay_tape::tests::{write_tape, Rec};
        let (state, _) = listening("tape-taken", None, None).await;
        let folder = state.cfg.read().unwrap().dir().join(crate::l2rec::SUBDIR);
        std::fs::create_dir_all(&folder).unwrap();
        let start = 1_790_000_000_000;
        let book = |t| Rec::Book(t, vec![(1_000, 500)], vec![(1_001, 500)]);
        let recs = [book(start), book(start + 1_000)];
        write_tape(&folder.join("one.kl2"), "SOAK0", start, (2, 2), &recs);
        let made = |name: &str, mode, coins: Vec<String>| {
            let limits = Limits::default();
            let made = state.bots.create_with(name, mode, coins, 100.0, limits, 1);
            made.unwrap().0
        };
        let theirs = made("ra", BotMode::Replay, vec!["SOAK0".into()]);
        state
            .bots
            .set_tape(theirs.id, "one.kl2", "SOAK0")
            .unwrap()
            .unwrap();
        let bot = made("pc", BotMode::Paper, vec![]);
        let to_the_tape = || async {
            let answer = world_route(
                State(state.clone()),
                Path(bot.id),
                Strict(WorldMove {
                    world: Some(BotMode::Replay),
                    latency: None,
                    tape: Some("one.kl2".into()),
                    start: None,
                    run_in: None,
                }),
            )
            .await;
            let code = answer.status();
            let bytes = axum::body::to_bytes(answer.into_body(), 1 << 20).await;
            let said: Value = serde_json::from_slice(&bytes.unwrap()).unwrap();
            (code, said)
        };
        let now = || {
            let grant = state.bots.list().into_iter().find(|g| g.id == bot.id);
            serde_json::to_value(grant.expect("it is there")).unwrap()
        };
        let before = now();
        let (code, said) = to_the_tape().await;
        assert_eq!(code, StatusCode::CONFLICT, "{said}");
        assert_eq!(said["code"], "market_taken", "{said}");
        assert!(said.to_string().contains("SOAK0 already belongs to ra"));
        assert_eq!(now(), before, "a refused move changes nothing");
        // the other bot is gone: the same move goes through
        assert!(state.bots.remove(theirs.id).unwrap());
        let (code, said) = to_the_tape().await;
        assert_eq!(code, StatusCode::OK, "{said}");
        let moved = now();
        assert_eq!(moved["coins"], json!(["SOAK0"]), "{moved}");
        assert_eq!(moved["tape"], "one.kl2", "{moved}");
        assert_eq!(moved["mode"], "replay", "{moved}");
    }

    /// A person moves a bot to LIVE: not while it holds an order where it is, and not without what
    /// a LIVE token needs; each move is counted. A PAPER request and its answer take the token's latency.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_bot_leaves_its_world_with_nothing_behind_and_paper_is_as_far_as_the_exchange() {
        let (state, _) = listening("world", None, None).await;
        // asset 0 of the offline desk
        let coin = "SOAK0".to_string();
        let limits = Limits {
            max_position_usd: 1_000.0,
            max_day_loss_usd: 100.0,
            silence_s: Some(0),
            ..Limits::default()
        };
        let (grant, token) = state
            .bots
            .create_with("w", BotMode::Paper, vec![coin], 1_000.0, limits, 1)
            .unwrap();
        let body = |response: Response| async {
            let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await;
            serde_json::from_slice::<Value>(&bytes.unwrap()).unwrap()
        };
        let send = |action: Value| {
            let request = json!({ "nonce": hl_core::now_ms(), "signature": {}, "action": action });
            exchange(
                State(state.clone()),
                Path(token.clone()),
                HeaderMap::new(),
                Bytes::from(request.to_string()),
            )
        };
        // a laptop's distance each way: a refused order still takes the time
        let started = Instant::now();
        let refused =
            body(send(json!({ "type": "order", "grouping": "na", "orders": [] })).await).await;
        assert!(
            started.elapsed() >= Duration::from_millis(760),
            "{:?} {refused}",
            started.elapsed()
        );
        let moved = |world: Option<BotMode>, latency: Option<crate::bots::Latency>| {
            world_route(
                State(state.clone()),
                Path(grant.id),
                Strict(WorldMove {
                    world,
                    latency,
                    tape: None,
                    start: None,
                    run_in: None,
                }),
            )
        };
        let fast = body(moved(None, Some(crate::bots::Latency::None)).await).await;
        assert_eq!(
            (
                fast["bot"]["latency"].as_str(),
                fast["bot"]["world_epoch"].as_u64()
            ),
            (Some("none"), Some(0)),
            "{fast}"
        );
        // an order rests: the bot cannot leave
        let order = json!({ "type": "order", "grouping": "na",
            "orders": [{ "a": 0, "b": true, "p": "9", "s": "100", "r": false, "t": { "limit": { "tif": "Alo" } } }] });
        let (mut oid, mut last) = (None, Value::Null);
        for _ in 0..100 {
            let answer = body(send(order.clone()).await).await;
            last = answer.clone();
            oid = answer["response"]["data"]["statuses"][0]["resting"]["oid"].as_u64();
            if oid.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let oid = oid.unwrap_or_else(|| panic!("the order rests: {last}"));
        // the checklist is advice (owner 19.12): what holds the move is the resting order
        let early = moved(Some(BotMode::Live), None).await;
        assert_eq!(early.status(), StatusCode::CONFLICT);
        let said = body(early).await["msg"].as_str().unwrap().to_string();
        assert!(said.contains("1 resting order where"), "{said}");
        green(&state, grant.id);
        let list = body(checklist_route(State(state.clone()), Path(grant.id)).await).await;
        assert_eq!(list["green"], true, "{list}");
        let held = moved(Some(BotMode::Live), None).await;
        assert_eq!(held.status(), StatusCode::CONFLICT);
        assert!(body(held).await["msg"]
            .as_str()
            .unwrap()
            .contains("1 resting order where"));
        let gone =
            body(send(json!({ "type": "cancel", "cancels": [{ "a": 0, "o": oid }] })).await).await;
        assert_eq!(gone["status"], "ok", "{gone}");
        let live = body(moved(Some(BotMode::Live), None).await).await;
        assert_eq!(
            (
                live["bot"]["mode"].as_str(),
                live["bot"]["world_epoch"].as_u64()
            ),
            (Some("live"), Some(1)),
            "{live}"
        );
        assert_eq!(
            (
                live["bot"]["run_in"].as_bool(),
                live["bot"]["chaos"].as_bool()
            ),
            (Some(true), Some(false)),
            "{live}"
        );
        // a bot with no limits (on a market of its own: w holds SOAK0), its checklist not green, the run-in turned off: it goes to LIVE (limits and the
        // checklist are the person's choice, owner 19.12), and its journal says what was open and that the run-in is off
        let (bare, _) = state
            .bots
            .create("bare", BotMode::Paper, vec!["SOAK2".to_string()], 0.0, 1)
            .unwrap();
        let went = body(
            world_route(
                State(state.clone()),
                Path(bare.id),
                Strict(WorldMove {
                    world: Some(BotMode::Live),
                    latency: None,
                    tape: None,
                    start: None,
                    run_in: Some(false),
                }),
            )
            .await,
        )
        .await;
        assert_eq!(
            (
                went["bot"]["mode"].as_str(),
                went["bot"]["run_in"].as_bool()
            ),
            (Some("live"), Some(false)),
            "{went}"
        );
        let said: Vec<String> = refusals_of(bare.id)
            .iter()
            .filter_map(|line| line["text"].as_str().map(String::from))
            .collect();
        assert!(
            said.iter().any(|t| t.starts_with("moved PAPER → LIVE")),
            "{said:?}"
        );
        assert!(
            said.iter()
                .any(|t| t.starts_with("moved to LIVE · checklist ")
                    && t.ends_with(" of 6 (advice)")),
            "{said:?}"
        );
        assert!(
            said.iter().any(|t| t.starts_with("run-in turned off")),
            "{said:?}"
        );
    }

    /// Chaos at a sandbox's door: a 429 on `/info` as the exchange gives it (no body), and an order
    /// whose answer is lost (502) stands all the same. A token without chaos meets none of it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_door_of_a_sandbox_brings_in_the_faults() {
        let secret = "0123456789abcdef0123456789abcdef0123456789abcdef";
        let (state, _) = listening_with("chaos", Some(secret), None, Some(300)).await;
        // the books are there before the scenario starts: an order of a token without chaos rests
        let (plain_grant, plain) = state
            .bots
            .create("p", BotMode::Paper, vec!["SOAK0".into()], 1_000.0, 1)
            .unwrap();
        state
            .bots
            .update(plain_grant.id, |g| g.latency = crate::bots::Latency::None)
            .unwrap();
        let plain_send = |action: Value| {
            let request = json!({ "nonce": hl_core::now_ms(), "signature": {}, "action": action });
            exchange(
                State(state.clone()),
                Path(plain.clone()),
                HeaderMap::new(),
                Bytes::from(request.to_string()),
            )
        };
        let probe = json!({ "type": "order", "grouping": "na",
            "orders": [{ "a": 0, "b": true, "p": "9", "s": "100", "r": false, "t": { "limit": { "tif": "Alo" } } }] });
        for _ in 0..100 {
            let answer = plain_send(probe.clone()).await;
            let bytes = axum::body::to_bytes(answer.into_body(), 1 << 20)
                .await
                .unwrap();
            let answer = serde_json::from_slice::<Value>(&bytes).unwrap_or_default();
            if let Some(oid) = answer["response"]["data"]["statuses"][0]["resting"]["oid"].as_u64()
            {
                plain_send(json!({ "type": "cancel", "cancels": [{ "a": 0, "o": oid }] })).await;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(state.bots.remove(plain_grant.id).unwrap());
        let (grant, token) = state
            .bots
            .create("c", BotMode::Paper, vec!["SOAK0".into()], 1_000.0, 1)
            .unwrap();
        state
            .bots
            .update(grant.id, |g| {
                g.chaos = true;
                g.latency = crate::bots::Latency::None;
            })
            .unwrap();
        let read = |q: Value| {
            info(
                State(state.clone()),
                Path(token.clone()),
                HeaderMap::new(),
                Bytes::from(q.to_string()),
            )
        };
        let send = |action: Value| {
            let request = json!({ "nonce": hl_core::now_ms(), "signature": {}, "action": action });
            exchange(
                State(state.clone()),
                Path(token.clone()),
                HeaderMap::new(),
                Bytes::from(request.to_string()),
            )
        };
        let book = json!({ "type": "openOrders", "user": "0x0" });
        assert_eq!(read(book.clone()).await.status(), StatusCode::OK);
        tokio::time::sleep(Duration::from_millis(350)).await;
        // the 429 is armed: the desk's own read of the bot's state passes it by, and leaves it armed
        let chaotic = state
            .bots
            .list()
            .into_iter()
            .find(|g| g.id == grant.id)
            .unwrap();
        let desk = with(&[(crate::sandbox::SECRET_HEADER, secret)]);
        let mut desk = desk;
        desk.insert(
            crate::sandbox::GRANT_HEADER,
            serde_json::to_string(&chaotic).unwrap().parse().unwrap(),
        );
        let state_read = json!({ "type": "kerfState", "kerfGateway": true });
        let by_desk = info(
            State(state.clone()),
            Path(chaotic.token_sha256.clone()),
            desk,
            Bytes::from(state_read.to_string()),
        )
        .await;
        assert_ne!(
            by_desk.status(),
            StatusCode::TOO_MANY_REQUESTS,
            "the desk's read is no word of the bot"
        );
        // a bot that marks its own read is met all the same
        let mut marked = book.clone();
        marked["kerfGateway"] = json!(true);
        let refused = read(marked).await;
        assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
        let bytes = axum::body::to_bytes(refused.into_body(), 1 << 10)
            .await
            .unwrap();
        assert!(bytes.is_empty(), "the exchange's 429 has no body");
        tokio::time::sleep(Duration::from_millis(350)).await;
        let order = json!({ "type": "order", "grouping": "na",
            "orders": [{ "a": 0, "b": true, "p": "9", "s": "100", "r": false, "c": format!("0x{:032x}", 77), "t": { "limit": { "tif": "Alo" } } }] });
        let lost = send(order).await;
        assert_eq!(lost.status(), StatusCode::BAD_GATEWAY);
        let open = read(json!({ "type": "openOrders", "user": "0x0" })).await;
        let open = serde_json::from_slice::<Value>(
            &axum::body::to_bytes(open.into_body(), 1 << 20)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            open.as_array().map(Vec::len),
            Some(1),
            "the order stands: {open}"
        );
        let record = state
            .chaos
            .as_ref()
            .unwrap()
            .record(grant.id, hl_core::now_ms());
        assert_eq!(record.orders, 1);
        // a token without chaos on the same door
        let (_, other) = state
            .bots
            .create("q", BotMode::Paper, vec!["SOAKQ".into()], 1_000.0, 1)
            .unwrap();
        for _ in 0..3 {
            let answer = info(
                State(state.clone()),
                Path(other.clone()),
                HeaderMap::new(),
                Bytes::from(book.to_string()),
            )
            .await;
            assert_ne!(answer.status(), StatusCode::TOO_MANY_REQUESTS);
            tokio::time::sleep(Duration::from_millis(350)).await;
        }
    }

    /// A token renewed in the desk closes the sockets opened with the old one, not only its next requests.
    #[tokio::test]
    async fn a_renewed_token_closes_the_sockets_opened_with_the_old_one() {
        use futures_util::StreamExt;
        let (state, at) = listening("renew", None, None).await;
        let (grant, token) = state
            .bots
            .create("mm", BotMode::Paper, Vec::new(), 1_000.0, 1)
            .unwrap();
        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{at}/hl/{token}/ws"))
            .await
            .expect("the desk takes the socket");
        state.bots.new_token(grant.id).unwrap().unwrap();
        let heard = tokio::time::timeout(Duration::from_secs(5), async {
            let mut heard = String::new();
            while let Some(Ok(frame)) = ws.next().await {
                heard.push_str(&frame.to_string());
            }
            heard
        })
        .await
        .expect("the socket is closed within 5 s");
        assert!(heard.contains("token was renewed"), "{heard}");
    }

    /// The answer of `kerfHistory` written frame by frame is, to the byte, the one that was built whole.
    #[test]
    fn a_history_written_frame_by_frame_reads_as_before() {
        let texts = [
            r#"{"channel":"l2Book","data":{"time":5,"coin":"ETH","levels":[[{"px":"10.10","sz":"2.0","n":3}],[]]}}"#,
            r#"{"channel":"trades","data":[{"tid":7,"side":"B","px":"1.50","users":["0xa","0xb"]},{"tid":8,"px":"\u00e9"}]}"#,
            r#"{"channel":"bbo"}"#,
        ];
        let sub = json!({ "type": "l2Book", "coin": "ETH", "fast": true });
        let kept = |n: usize, text: &&str| hl_core::ws_hub::Kept {
            seq: n as u64 + 1,
            heard_ms: 1_000 + n as u64,
            text: std::sync::Arc::from(*text),
        };
        let rows: Vec<Value> = texts
            .iter()
            .enumerate()
            .map(|(n, text)| {
                let frame: Value = serde_json::from_str(text).unwrap();
                json!({ "seq": n + 1, "heard_ms": 1_000 + n, "data": frame["data"] })
            })
            .collect();
        let whole = json!({ "subscription": sub, "followed": true, "since": 900, "frames": rows });
        let heard = Heard {
            followed: true,
            frames: texts.iter().enumerate().map(|(n, t)| kept(n, t)).collect(),
            since: 900,
            subscription: sub.clone(),
        };
        assert_eq!(serde_json::to_string(&heard).unwrap(), whole.to_string());
    }

    /// (24.12.2026, on the running program) The exchange cuts the connection on a market it does not have, and the
    /// connection is every bot's: such a name never gets there, over the socket or as a question to `/info`.
    #[tokio::test]
    async fn a_market_that_does_not_exist_is_refused_at_the_door_and_never_reaches_the_shared_socket(
    ) {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message;
        let (state, at) = listening("no-market", None, None).await;
        let (grant, token) = state
            .bots
            .create("typo", BotMode::Paper, Vec::new(), 1_000.0, 1)
            .unwrap();
        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{at}/hl/{token}/ws"))
            .await
            .expect("the desk takes the socket");
        let url = state.core.read().await.network.ws_url().to_string();
        let hub = hub_for(&url).expect("the hub of the desk's network");
        for sub in [
            json!({ "type": "bbo", "coin": "NOPE" }),
            json!({ "type": "candle", "coin": "NOPE", "interval": "1m" }),
            json!({ "type": "trades", "coin": "" }),
        ] {
            let ask = json!({ "method": "subscribe", "subscription": sub }).to_string();
            ws.send(Message::Text(ask)).await.unwrap();
            let heard = tokio::time::timeout(Duration::from_secs(30), async {
                loop {
                    let Some(Ok(Message::Text(text))) = ws.next().await else {
                        panic!("the socket stays open");
                    };
                    let frame: Value = serde_json::from_str(&text).unwrap();
                    if frame["channel"] == "error" {
                        return frame["data"].as_str().unwrap().to_string();
                    }
                }
            })
            .await
            .expect("an answer");
            assert!(heard.starts_with("Invalid subscription"), "{heard}");
            assert!(hub.history(&sub, 0).is_none(), "{sub} is not followed");
        }
        for body in [
            json!({ "type": "l2Book", "coin": "NOPE" }),
            json!({ "type": "candleSnapshot", "req": { "coin": "NOPE", "interval": "1m", "startTime": 1, "endTime": 2 } }),
        ] {
            let ask = ApiRequest::BotInfo {
                grant: grant.clone(),
                body,
            };
            let _ = asked(&state, ask).await;
        }
        for sub in [
            json!({ "type": "l2Book", "coin": "NOPE" }),
            json!({ "type": "candle", "coin": "NOPE", "interval": "1m" }),
        ] {
            assert!(hub.history(&sub, 0).is_none(), "{sub} is not followed");
        }
    }

    /// (24.12.2026, against the types of @nktkas/hyperliquid) `modify` was `ok` whatever became of the order, with the
    /// error inside: a bot that reads `status` believed its order had moved.
    #[test]
    fn a_modify_is_answered_as_the_exchange_answers_it() {
        let of = |kind: &str, status: Value| {
            let answer = json!({ "status": "ok", "response": { "type": kind, "data": { "statuses": [status] } } });
            moved_words(kind, answer)
        };
        let why = "Cannot modify canceled or filled order";
        assert_eq!(
            of("modify", json!({ "error": why })),
            json!({ "status": "err", "response": why })
        );
        let moved = of("modify", json!({ "resting": { "oid": 7 } }));
        assert_eq!(moved["status"], "ok");
        assert_eq!(moved["response"]["type"], "default");
        assert_eq!(
            moved["response"]["data"]["statuses"][0]["resting"]["oid"],
            7
        );
        let batch = of("batchModify", json!({ "error": why }));
        assert_eq!(batch["response"]["type"], "order");
        assert_eq!(batch["response"]["data"]["statuses"][0]["error"], why);
        let refused = json!({ "status": "err", "response": "no" });
        assert_eq!(moved_words("modify", refused.clone()), refused);
        let body = |kind: &str| format!(r#"{{"action":{{"type":"{kind}"}},"nonce":1}}"#);
        assert_eq!(moves_of(body("modify").as_bytes()), Some("modify"));
        assert_eq!(moves_of(body("order").as_bytes()), None);
    }

    /// The same through the door: the bot of a desk asks to move an order that is not there.
    #[tokio::test]
    async fn a_modify_of_an_order_that_is_gone_is_err_at_the_door() {
        let (state, at) = listening("modify-gone", None, None).await;
        let (_, token) = state
            .bots
            .create("mover", BotMode::Paper, Vec::new(), 1_000.0, 1)
            .unwrap();
        let order = json!({ "a": 0, "b": true, "p": "9", "s": "5", "r": false, "t": { "limit": { "tif": "Gtc" } } });
        let ask = json!({ "action": { "type": "modify", "oid": 999_999, "order": order }, "nonce": 1, "signature": {} });
        let answer = reqwest::Client::new()
            .post(format!("http://{at}/hl/{token}/exchange"))
            .json(&ask)
            .send()
            .await
            .unwrap();
        assert_eq!(answer.status().as_u16(), 200);
        let answer: Value = answer.json().await.unwrap();
        assert_eq!(answer["status"], "err", "{answer}");
        assert!(answer["response"].is_string(), "{answer}");
    }

    /// A question at fault keeps the exchange's own status, and so does "too many requests"; what failed on the way is 502.
    #[test]
    fn a_refused_question_keeps_the_status_of_the_exchange() {
        let of = |text: &str| info_status(text).as_u16();
        assert_eq!(
            of("http error: 422 Unprocessable Entity: Failed to deserialize"),
            422
        );
        assert_eq!(of(&hl_core::Error::RateLimited.to_string()), 429);
        assert_eq!(of("http error: 500 Internal Server Error: null"), 502);
        assert_eq!(of("http error: connection reset"), 502);
        assert_eq!(of("rate limited"), 502);
    }

    /// A socket opened for the account's channels alone reads the desk's frames all the same: unread,
    /// they stayed in memory while it was open, and its first market subscription began with them.
    #[tokio::test]
    async fn a_socket_with_no_market_streams_does_not_hold_the_frames_of_the_others() {
        use hl_core::ws_hub::{HubEvent, HubFrame};
        let (state, at) = listening("quiet", None, None).await;
        let (_, token) = state
            .bots
            .create("mm", BotMode::Paper, Vec::new(), 1_000.0, 1)
            .unwrap();
        let (_ws, _) = tokio_tungstenite::connect_async(format!("ws://{at}/hl/{token}/ws"))
            .await
            .expect("the desk takes the socket");
        let url = state.core.read().await.network.ws_url().to_string();
        let hub = hub_for(&url).expect("the hub of the desk's network");
        let until = std::time::Instant::now() + Duration::from_secs(5);
        while hub.listeners() == 0 && std::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(hub.listeners() > 0, "the socket listens to the hub");
        for seq in 1..=200 {
            hub.hand_out(HubEvent::Frame(std::sync::Arc::new(HubFrame {
                key: "l2Book:QUIET".into(),
                seq,
                heard_ms: hl_core::now_ms(),
                text: "{}".into(),
                value: json!({}),
            })));
        }
        while hub.waiting() > 0 && std::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(hub.waiting(), 0, "every frame was read and let go");
    }

    /// Limits by the person's choice (owner 19.12): a bot made with none trades in PAPER at a size the
    /// extension cap would have refused (that cap is for extensions, not bots), and a bot with one limit
    /// is cut by that limit and by nothing else.
    #[tokio::test]
    async fn a_bot_with_no_limits_trades_in_paper_and_one_with_one_limit_is_cut_only_by_it() {
        let dir = std::env::temp_dir().join(format!("kerf-free-{}", hl_core::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cfg = crate::config::Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            ..Default::default()
        };
        cfg.extensions.enabled = true;
        // an extension cap well under the orders below: a bot does not meet it
        cfg.extensions.max_order_usd = 100.0;
        let state = crate::api::offline_state_in(cfg, "127.0.0.1:1".parse().unwrap());
        let none = crate::bot_wall::Limits {
            max_orders_min: 0,
            ..Default::default()
        };
        assert!(
            none.check(true).is_ok(),
            "no limit is required, LIVE neither"
        );
        let make = |name: &str, max_order: f64| {
            let (grant, token) = state
                .bots
                .create_with(name, BotMode::Paper, Vec::new(), max_order, none.clone(), 1)
                .unwrap();
            let grant = state
                .bots
                .set_world(grant.id, None, Some(crate::bots::Latency::None))
                .unwrap()
                .unwrap();
            (grant, token)
        };
        let (free, free_token) = make("free", 0.0);
        assert_eq!(
            (free.max_order_usd, free.limits.max_position_usd),
            (0.0, 0.0)
        );
        // the rate of a bot goes by its number for the whole process, and the first bot of every desk of these tests has
        // the same one: told to wait for the others' requests, it asks again
        let ask = |token: String, request: Value| {
            let state = state.clone();
            async move {
                loop {
                    let answer = exchange(
                        State(state.clone()),
                        Path(token.clone()),
                        HeaderMap::new(),
                        Bytes::from(request.to_string()),
                    )
                    .await;
                    let bytes = axum::body::to_bytes(answer.into_body(), 1 << 20).await;
                    let told: Value = serde_json::from_slice(&bytes.unwrap()).unwrap();
                    if told["code"] != "rate_limited" {
                        return told;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }
        };
        let send = |token: String, nonce: u64, size: &str| {
            let request = json!({ "nonce": nonce, "signature": {}, "action": { "type": "order", "grouping": "na",
                "orders": [{ "a": 0, "b": true, "p": "9", "s": size, "r": false, "t": { "limit": { "tif": "Alo" } } }] } });
            ask(token, request)
        };
        // the paper exchange takes orders from its first book on: $900 each, nine times the extension cap
        let mut probe = 1_000;
        while !send(free_token.clone(), probe, "100")
            .await
            .to_string()
            .contains("resting")
        {
            assert!(probe < 1_100, "no book");
            probe += 1;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // no limits: $4,500 rests
        let big = send(free_token.clone(), 2_000, "500").await;
        assert!(big.to_string().contains("resting"), "{big}");
        // a market is one bot's at a time, the one that has an order or a position there: the first bot takes its
        // orders off and is removed before the next one comes
        let leave = json!({ "nonce": 2_001, "signature": {}, "action": { "type": "kerfExit" } });
        let left = ask(free_token.clone(), leave).await;
        assert_eq!(left["status"], "ok", "{left}");
        state.bots.remove(free.id).unwrap();
        let (one, one_token) = make("one", 1_000.0);
        // one limit, the largest order $1,000: $900 rests, $4,500 is refused by that rule and no other
        let small = send(one_token.clone(), 3_000, "100").await;
        assert!(small.to_string().contains("resting"), "{small}");
        let cut = send(one_token.clone(), 3_001, "500").await.to_string();
        assert!(
            cut.contains("max_order") && cut.contains("$1000.00"),
            "{cut}"
        );
        assert!(!cut.contains("extension cap"), "{cut}");
        assert_eq!(one.limits.max_position_usd, 0.0);
    }

    /// The move of a bot to another world looks whether the bot has left anything in the world it leaves, then moves
    /// it. A request of the bot between the two placed an order in the old world after the look. The bot is held at
    /// the door for the move, and the move waits for its requests that are inside.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_bot_being_moved_to_another_world_is_held_at_the_door() {
        let dir = std::env::temp_dir().join(format!("kerf-move-{}", hl_core::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cfg = crate::config::Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            ..Default::default()
        };
        cfg.extensions.enabled = true;
        let state = crate::api::offline_state_in(cfg, "127.0.0.1:1".parse().unwrap());
        let limits = crate::bot_wall::Limits {
            max_orders_min: 0,
            ..Default::default()
        };
        let (bot, token) = state
            .bots
            .create_with("mm", BotMode::Paper, Vec::new(), 0.0, limits, 1)
            .unwrap();
        state
            .bots
            .set_world(bot.id, None, Some(crate::bots::Latency::None))
            .unwrap();
        let order = |nonce: u64| {
            let request = json!({ "nonce": nonce, "signature": {}, "action": { "type": "order", "grouping": "na",
                "orders": [{ "a": 0, "b": true, "p": "9", "s": "2", "r": false, "t": { "limit": { "tif": "Alo" } } }] } });
            let (state, token) = (state.clone(), token.clone());
            async move {
                let answer = exchange(
                    State(state),
                    Path(token),
                    HeaderMap::new(),
                    Bytes::from(request.to_string()),
                )
                .await;
                let bytes = axum::body::to_bytes(answer.into_body(), 1 << 20).await;
                String::from_utf8_lossy(&bytes.unwrap()).to_string()
            }
        };
        // while the bot is being moved its order is not done, and it is told to send it again
        let hold = state.bots.hold(bot.id).expect("held");
        let held = order(1_000).await;
        assert!(
            held.contains("mm is being moved to another world; send it again"),
            "{held}"
        );
        drop(hold);
        // a request of the bot is inside the door: the move waits for it, and is refused when it does not end
        let inside = state.bots.pass(bot.id).expect("the door is open again");
        let to_live = serde_json::from_value::<WorldMove>(json!({ "world": "live" })).unwrap();
        let refused = world_route(State(state.clone()), Path(bot.id), Strict(to_live)).await;
        assert_eq!(refused.status(), StatusCode::CONFLICT);
        let bytes = axum::body::to_bytes(refused.into_body(), 1 << 20).await;
        let text = String::from_utf8_lossy(&bytes.unwrap()).to_string();
        assert!(
            text.contains("world_not_empty") && text.contains("1 request(s) on their way"),
            "{text}"
        );
        assert_eq!(
            state.bots.list()[0].mode,
            BotMode::Paper,
            "it was not moved"
        );
        drop(inside);
        // and the refused move let the bot go: its next request is done (or waits for a book, as any order)
        let after = order(2_000).await;
        assert!(!after.contains("is being moved"), "{after}");
    }

    /// (L-16) A person stopped a bot; KERF was started again; the bot's program, which had run all the while, sent
    /// its order again, and it was taken: "stopped" was in the core's memory only. The stop is in the bots' file
    /// before the desk answers, the file is read before the door opens, and only a person's Resume takes it out. The
    /// stop of the daily loss and what the bot had lost that day are kept the same way: a PAPER account starts anew
    /// with the process, and a restart gave the bot its whole daily loss again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_stopped_bot_is_stopped_after_a_restart_of_the_desk_until_a_person_resumes_it() {
        let dir = std::env::temp_dir().join(format!("kerf-l16-{}", hl_core::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let desk_on = |dir: &std::path::Path| {
            let mut cfg = crate::config::Config {
                path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
                ..Default::default()
            };
            cfg.extensions.enabled = true;
            crate::api::offline_state_in(cfg, "127.0.0.1:1".parse().unwrap())
        };
        // A desk that has ended writes nothing more: its look at the day may be at work still, and would write what it
        // saw over the file the next desk has read (two desks never have one folder outside a test).
        async fn ended(desk: Shared) {
            let gone = std::sync::Arc::downgrade(&desk);
            drop(desk);
            while gone.strong_count() > 0 {
                tokio::task::yield_now().await;
            }
        }
        let body = |response: Response| async {
            let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await;
            serde_json::from_slice::<Value>(&bytes.unwrap()).unwrap()
        };
        // the bot's order, sent until the desk has a book and says what it does with it: rests, or is held by a limit
        async fn order_of_the_bot(state: &Shared, token: &str, nonce: u64) -> String {
            let mut last = String::new();
            for step in 0..200u64 {
                // (2 at 9: an order under $10 is refused for its size, whatever else holds)
                let request = json!({ "nonce": nonce + step, "signature": {}, "action": { "type": "order", "grouping": "na",
                    "orders": [{ "a": 0, "b": true, "p": "9", "s": "2", "r": false, "t": { "limit": { "tif": "Alo" } } }] } });
                let answer = exchange(
                    State(state.clone()),
                    Path(token.to_string()),
                    HeaderMap::new(),
                    Bytes::from(request.to_string()),
                )
                .await;
                let bytes = axum::body::to_bytes(answer.into_body(), 1 << 20).await;
                let text = String::from_utf8_lossy(&bytes.unwrap()).to_string();
                if text.contains("resting") || text.contains("limit ") {
                    return text;
                }
                last = text;
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            panic!("the order neither rested nor met a limit: {last}");
        }
        let kept_of = |state: &Shared| state.bots.list()[0].kept.clone();
        let first = desk_on(&dir);
        let limits = crate::bot_wall::Limits {
            max_orders_min: 0,
            max_day_loss_usd: 25.0,
            ..Default::default()
        };
        let (bot, token) = first
            .bots
            .create_with("mm", BotMode::Paper, Vec::new(), 0.0, limits, 1)
            .unwrap();
        first
            .bots
            .set_world(bot.id, None, Some(crate::bots::Latency::None))
            .unwrap();
        let placed = order_of_the_bot(&first, &token, 1_000).await;
        assert!(placed.contains("resting"), "{placed}");
        // Stop on the bot's card
        let stopped = stop_route(State(first.clone()), Path(bot.id), None).await;
        assert!(stopped.status().is_success(), "{:?}", body(stopped).await);
        let written = std::fs::read_to_string(dir.join("kerf-bots.json")).unwrap();
        assert!(written.contains("\"by_person\": true"), "{written}");
        let held = order_of_the_bot(&first, &token, 2_000).await;
        assert!(held.contains("limit stopped: "), "{held}");
        ended(first).await;
        // KERF starts again on the same folder; the bot's program sends the same order
        let second = desk_on(&dir);
        assert!(kept_of(&second).by_person);
        let held = order_of_the_bot(&second, &token, 3_000).await;
        assert!(
            held.contains("limit stopped: this bot was stopped by a person"),
            "after a restart: {held}"
        );
        // a person's Resume, and nothing else, lets it go on - after the next restart too
        let resumed = resume(State(second.clone()), Path(bot.id)).await;
        assert!(resumed.status().is_success(), "{:?}", body(resumed).await);
        assert!(!kept_of(&second).by_person);
        let placed = order_of_the_bot(&second, &token, 4_000).await;
        assert!(placed.contains("resting"), "{placed}");
        // What the bot had lost today, as the look of every second wrote it before KERF stopped: over its limit of
        // 25. The new PAPER account knows nothing of it.
        let today = hl_core::now_ms() / 86_400_000;
        ended(second).await;
        let file = crate::bots::BotBook::open(&dir);
        let bot = file.list().remove(0);
        assert!(file.keep_day(&bot, today, 30.0, false).unwrap());
        drop(file);
        let third = desk_on(&dir);
        let held = order_of_the_bot(&third, &token, 5_000).await;
        assert!(held.contains("limit day_loss: "), "{held}");
        // the bot was told its limit stopped it: that is in the file by then
        assert!(kept_of(&third).day_loss, "{:?}", kept_of(&third));
        ended(third).await;
        let fourth = desk_on(&dir);
        let held = order_of_the_bot(&fourth, &token, 6_000).await;
        assert!(held.contains("limit day_loss: "), "{held}");
        let resumed = resume(State(fourth.clone()), Path(bot.id)).await;
        assert!(resumed.status().is_success(), "{:?}", body(resumed).await);
        let kept = kept_of(&fourth);
        assert!(!kept.day_loss && kept.lost_usd == 0.0, "{kept:?}");
        let placed = order_of_the_bot(&fourth, &token, 7_000).await;
        assert!(placed.contains("resting"), "{placed}");
        // the look of every second finds nothing lost since, and writes nothing over the day
        keep_days(&fourth, false).await;
        assert_eq!(kept_of(&fourth).lost_usd, 0.0);
        // PAUSE BOTS goes with the grant to the bot's world (a sandbox is another process, with flags of its own)
        fourth
            .ext
            .flags
            .paused
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let grant = admit(&fourth, &token, &HeaderMap::new()).unwrap();
        assert!(grant.kept.pause_all);
        assert!(!kept_of(&fourth).pause_all, "it is not the file's");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Looking for the desk's mark in an answer must not break the answer or the door. The first version looked by
    /// indexing to write: an answer that is a refusal in words (`"response": "..."`), an info answer that is a list
    /// and a body that is plain text each ended the request with a panic (four tests of the door, and a socket's
    /// `post` that was never answered), and an answer with no `response` got one written into it.
    #[test]
    fn looking_for_the_desks_mark_leaves_every_other_answer_as_it_is() {
        let untouched = [
            json!({ "status": "err", "response": "limit coins: SOL is not in this bot's list" }),
            json!([{ "coin": "ETH", "oid": 7 }]),
            json!("502 Bad Gateway"),
            json!({ "status": "ok" }),
            json!({ "status": "ok", "response": { "type": "cancel" } }),
            json!({ "status": "ok", "response": { "type": "order", "data": "none" } }),
            json!({ "status": "ok", "response": { "type": "order", "data": { "statuses": ["success"] } } }),
            json!(null),
        ];
        for answer in untouched {
            let mut read = answer.clone();
            assert!(take_not_sent(&mut read).is_empty(), "{answer}");
            assert_eq!(read, answer);
        }
        let mut marked = json!({ "status": "ok", "response": { "type": "order", "data": { "statuses": [
            { "resting": { "oid": 3 } },
            { "error": "not sent: the order is larger than the bot may send", crate::core::NOT_SENT: true },
            { "error": "Insufficient margin to place order." },
        ] } } });
        assert_eq!(
            take_not_sent(&mut marked),
            ["not sent: the order is larger than the bot may send"]
        );
        assert_eq!(
            marked["response"]["data"]["statuses"],
            json!([
                { "resting": { "oid": 3 } },
                { "error": "not sent: the order is larger than the bot may send" },
                { "error": "Insufficient margin to place order." },
            ])
        );
    }

    /// (the audit of 23.12) An order the desk itself refused is the desk's refusal in the bot's journal, whatever its
    /// words begin with, and the bot's answer carries no mark of the desk's. It was written "rejected by the
    /// exchange", which never saw it.
    #[tokio::test]
    async fn what_the_desk_refused_is_its_own_refusal_in_the_journal_and_the_bot_sees_no_mark() {
        let dir = std::env::temp_dir().join(format!("kerf-own-no-{}", hl_core::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cfg = crate::config::Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            ..Default::default()
        };
        cfg.extensions.enabled = true;
        let state = crate::api::offline_state_in(cfg, "127.0.0.1:1".parse().unwrap());
        let none = crate::bot_wall::Limits {
            max_orders_min: 0,
            ..Default::default()
        };
        let (grant, token) = state
            .bots
            .create_with("own-no", BotMode::Paper, Vec::new(), 0.0, none, 1)
            .unwrap();
        state
            .bots
            .set_world(grant.id, None, Some(crate::bots::Latency::None))
            .unwrap()
            .unwrap();
        let body = |response: Response| async {
            let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await;
            serde_json::from_slice::<Value>(&bytes.unwrap()).unwrap()
        };
        let send = |nonce: u64, tif: &str, px: &str| {
            let request = json!({ "nonce": nonce, "signature": {}, "action": { "type": "order", "grouping": "na",
                "orders": [{ "a": 0, "b": true, "p": px, "s": "100", "r": false, "t": { "limit": { "tif": tif } } }] } });
            exchange(
                State(state.clone()),
                Path(token.clone()),
                HeaderMap::new(),
                Bytes::from(request.to_string()),
            )
        };
        // the paper exchange takes orders from its first book on
        let mut probe = 1_000;
        while !body(send(probe, "Alo", "9").await)
            .await
            .to_string()
            .contains("resting")
        {
            assert!(probe < 1_100, "no book");
            probe += 1;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // (the refusals are kept by the bot's number, and the desks of the tests beside this one have a bot 1 as well)
        let journal_of = |answer: &Value| {
            let said = &answer["response"]["data"]["statuses"][0]["error"];
            let mut rows = refusals_of(grant.id).into_iter();
            rows.find(|row| row["text"] == *said).unwrap_or_default()
        };
        // a time in force the desk does not know: it is refused on the desk and nothing is sent
        let answer = body(send(2_000, "Fok", "9").await).await;
        let newest = journal_of(&answer);
        println!("PPV_REACHED the desk's own no: the bot is answered {answer}; its journal says {newest}");
        let status = &answer["response"]["data"]["statuses"][0];
        assert!(
            status["error"].as_str().unwrap().starts_with("unknown tif"),
            "{answer}"
        );
        assert_eq!(
            (newest["kind"].as_str(), newest["rule"].as_str()),
            (Some("refusal"), Some("refused")),
            "{newest}"
        );
        assert!(
            !answer.to_string().contains("kerfNotSent"),
            "the mark is the door's: {answer}"
        );
        // the simulated exchange's no to an order that went out is still the exchange's
        let crossed = body(send(2_001, "Alo", "11").await).await;
        assert!(crossed.to_string().contains("error"), "{crossed}");
        let newest = journal_of(&crossed);
        assert_eq!(
            (newest["kind"].as_str(), newest["rule"].as_str()),
            (Some("rejected"), Some("exchange")),
            "{newest}"
        );
        assert!(!crossed.to_string().contains("kerfNotSent"), "{crossed}");
    }

    /// The sample bot gets a new token at every start: the answers kept for the old one went nowhere, a hundred of them
    /// a start, for as long as KERF ran. What is kept is what a token of a bot that is there may ask for again.
    #[tokio::test]
    async fn the_answers_of_a_token_that_is_no_more_are_not_kept() {
        let dir = std::env::temp_dir().join(format!("kerf-door-{}", hl_core::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let desk = |dir: &std::path::Path| {
            let cfg = crate::config::Config {
                path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
                ..Default::default()
            };
            crate::api::offline_state_in(cfg, "127.0.0.1:1".parse().unwrap())
        };
        let state = desk(&dir);
        let make = |name: &str| {
            let made = state
                .bots
                .create(name, BotMode::Paper, Vec::new(), 1_000.0, 1);
            made.unwrap().0
        };
        let (beside, mut grant) = (make("beside"), make("mm"));
        let gone = make("gone");
        let kept = || {
            let seen = asked_before().lock().unwrap();
            seen.values().filter(|of| of.desk == dir).count()
        };
        assert!(repeats(&state, &beside, "1:a").is_ok());
        assert!(repeats(&state, &gone, "1:a").is_ok());
        state.bots.remove(gone.id).unwrap();
        for _ in 0..30 {
            assert!(repeats(&state, &grant, "1:a").is_ok(), "new to this token");
            assert!(repeats(&state, &grant, "1:a").is_err(), "asked already");
            grant = state.bots.new_token(grant.id).unwrap().unwrap().0;
        }
        assert!(repeats(&state, &grant, "1:a").is_ok());
        assert_eq!(kept(), 2, "the tokens that are there, and no other");
        assert!(
            repeats(&state, &beside, "1:a").is_err(),
            "a repeat of the bot beside it is still known"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A bot asks with a new token, and before its request has the lock another one gets a token and asks with it: the
    /// first of the two does not take the other's answer for one of a token that is no more.
    #[tokio::test]
    async fn a_token_given_a_moment_ago_keeps_its_answers() {
        let dir = std::env::temp_dir().join(format!("kerf-door-{}", hl_core::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = crate::config::Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            ..Default::default()
        };
        let state = crate::api::offline_state_in(cfg, "127.0.0.1:1".parse().unwrap());
        let make = |name: &str| {
            let made = state
                .bots
                .create(name, BotMode::Paper, Vec::new(), 1_000.0, 1);
            made.unwrap().0
        };
        let first = make("first");
        let second = std::thread::scope(|threads| {
            let mut seen = asked_before().lock().unwrap();
            let asking = threads.spawn(|| repeats(&state, &first, "1:a").is_ok());
            // (a machine so slow that the request is not at the lock by now only makes the test an easier one)
            std::thread::sleep(std::time::Duration::from_millis(300));
            let second = make("second");
            let (_, told) = tokio::sync::watch::channel(None);
            let asked = Asked {
                desk: dir.clone(),
                last: VecDeque::from([("1:a".to_string(), told)]),
            };
            seen.insert(second.token_sha256.clone(), asked);
            drop(seen);
            assert!(asking.join().unwrap(), "new to this token");
            second
        });
        assert!(
            repeats(&state, &second, "1:a").is_err(),
            "the repeat would have traded again"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The client lost the answer and sent the same signed request again: one order, the same answer. A new
    /// nonce is a new order. A removed bot leaves nothing resting, and its number is not given again.
    #[tokio::test]
    async fn a_request_sent_twice_places_one_order_and_a_removed_bot_leaves_none() {
        let dir = std::env::temp_dir().join(format!("kerf-door-{}", hl_core::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cfg = crate::config::Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            ..Default::default()
        };
        cfg.extensions.enabled = true;
        cfg.extensions.max_order_usd = 1_000.0;
        let state = crate::api::offline_state_in(cfg, "127.0.0.1:1".parse().unwrap());
        // the requests of a bot are counted by its number for the whole process: a number no other test has
        for n in 0..40 {
            let (grant, _) = state
                .bots
                .create(&format!("n{n}"), BotMode::Paper, Vec::new(), 1_000.0, 1)
                .unwrap();
            state.bots.remove(grant.id).unwrap();
        }
        let (grant, token) = state
            .bots
            .create("mm", BotMode::Paper, Vec::new(), 1_000.0, 1)
            .unwrap();
        // the test does not wait for a laptop's distance
        let grant = state
            .bots
            .set_world(grant.id, None, Some(crate::bots::Latency::None))
            .unwrap()
            .unwrap();
        let body = |response: Response| async {
            let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await;
            serde_json::from_slice::<Value>(&bytes.unwrap()).unwrap()
        };
        let meta = asked(
            &state,
            ApiRequest::BotInfo {
                grant: grant.clone(),
                body: json!({ "type": "openOrders" }),
            },
        )
        .await;
        assert_eq!(meta, Ok(json!([])));
        let send = |nonce: u64| {
            let request = json!({ "nonce": nonce, "signature": {}, "action": { "type": "order", "grouping": "na",
                "orders": [{ "a": 0, "b": true, "p": "9", "s": "100", "r": false, "t": { "limit": { "tif": "Alo" } } }] } });
            exchange(
                State(state.clone()),
                Path(token.clone()),
                HeaderMap::new(),
                Bytes::from(request.to_string()),
            )
        };
        let resting = || async {
            let question = ApiRequest::BotInfo {
                grant: grant.clone(),
                body: json!({ "type": "openOrders" }),
            };
            asked(&state, question)
                .await
                .unwrap()
                .as_array()
                .unwrap()
                .len()
        };
        // the paper exchange takes orders from its first book on
        let mut probe = 1_000;
        while !body(send(probe).await)
            .await
            .to_string()
            .contains("resting")
        {
            assert!(probe < 1_100, "no book");
            probe += 1;
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let (first, second) = tokio::join!(send(7), send(7));
        let (first, second) = (body(first).await, body(second).await);
        assert!(first.to_string().contains("resting"), "{first}");
        assert_eq!(first, second, "the same answer");
        assert_eq!(body(send(7).await).await, first, "and later too");
        assert_eq!(resting().await, 2);
        assert_ne!(body(send(8).await).await, first);
        assert_eq!(resting().await, 3);

        // the request's own `expiresAfter` is kept, and one that is no time is refused
        let expiring = |at: Value| {
            let request = json!({ "nonce": 9, "signature": {}, "expiresAfter": at, "action": { "type": "order",
                "grouping": "na", "orders": [{ "a": 0, "b": true, "p": "9", "s": "100", "r": false,
                    "t": { "limit": { "tif": "Alo" } } }] } });
            exchange(
                State(state.clone()),
                Path(token.clone()),
                HeaderMap::new(),
                Bytes::from(request.to_string()),
            )
        };
        for at in [json!("soon"), json!(1)] {
            let answer = body(expiring(at).await).await;
            assert!(
                answer["status"] == "err" && answer.to_string().contains("expiresAfter"),
                "{answer}"
            );
        }
        assert_eq!(resting().await, 3);

        // the bot's rate is spent: an order is held back, a cancel goes at once
        while buckets()
            .lock()
            .unwrap()
            .get_mut(&grant.id)
            .unwrap()
            .take(Instant::now())
            .is_ok()
        {}
        let asked_at = Instant::now();
        let cancel = json!({ "nonce": 10, "signature": {}, "action": { "type": "cancel", "cancels": [{ "a": 0, "o": 1 }] } });
        let answer = exchange(
            State(state.clone()),
            Path(token.clone()),
            HeaderMap::new(),
            Bytes::from(cancel.to_string()),
        )
        .await;
        assert_eq!(answer.status(), StatusCode::OK);
        assert!(asked_at.elapsed() < Duration::from_millis(40));

        // a question about an account the desk does not answer: 422 and why, not an answer about a stranger
        let question = json!({ "type": "referral", "user": format!("0x{}", "2".repeat(40)) });
        let answer = info(
            State(state.clone()),
            Path(token.clone()),
            HeaderMap::new(),
            Bytes::from(question.to_string()),
        )
        .await;
        assert_eq!(answer.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(body(answer).await["code"], "not_served");

        // no LIVE token is made outright: a bot reaches LIVE through PAPER, REPLAY and its checklist
        let full = json!({ "name": "live", "mode": "live", "confirm_live": true, "coins": ["BTC"],
            "limits": { "max_position_usd": 100.0, "max_day_loss_usd": 20.0, "silence_s": 60 } });
        let answer = create(
            State(state.clone()),
            Strict(serde_json::from_value(full).unwrap()),
        )
        .await;
        assert_eq!(answer.status(), StatusCode::BAD_REQUEST);
        assert_eq!(body(answer).await["code"], "live_through_checklist");

        // Chaos and the markets change from an empty world only: the bot holds an order
        let hold = BotOptions {
            max_leverage: None,
            strip_builder: None,
            max_order_usd: None,
            limits: None,
            chaos: Some(true),
            ack_host_risk: None,
            coins: None,
        };
        let answer = options(State(state.clone()), Path(grant.id), Strict(hold)).await;
        assert_eq!(answer.status(), StatusCode::CONFLICT);
        let said = body(answer).await;
        assert!(
            said["code"] == "world_not_empty"
                && said["msg"]
                    .as_str()
                    .unwrap_or_default()
                    .contains("Chaos changes"),
            "{said}"
        );
        let coins = BotOptions {
            max_leverage: None,
            strip_builder: None,
            max_order_usd: None,
            limits: None,
            chaos: None,
            ack_host_risk: None,
            // a market the offline desk lists (SOAK*): a name it does not list is refused first, as unknown
            coins: Some(vec!["SOAK0".into()]),
        };
        let answer = options(State(state.clone()), Path(grant.id), Strict(coins)).await;
        assert_eq!(answer.status(), StatusCode::CONFLICT);
        assert_eq!(body(answer).await["code"], "world_not_empty");
        // the token's options are kept in the file
        let new = BotOptions {
            max_leverage: Some(5),
            strip_builder: Some(true),
            max_order_usd: None,
            limits: json!({ "max_total_usd": 900.0 }).as_object().cloned(),
            chaos: None,
            ack_host_risk: None,
            coins: None,
        };
        let set = body(options(State(state.clone()), Path(grant.id), Strict(new)).await).await;
        assert!(
            set["bot"]["max_leverage"] == 5
                && set["bot"]["strip_builder"] == true
                && set["bot"]["limits"]["max_total_usd"] == 900.0
                && set["bot"]["limits"]["max_price_bps"] == 200.0,
            "{set}"
        );
        // the limits a person sets on the bot's card, and NO LIMITS, which is a choice too
        let change = |usd: Option<f64>, limits: Value| BotOptions {
            max_leverage: None,
            strip_builder: None,
            max_order_usd: usd,
            limits: limits.as_object().cloned(),
            chaos: None,
            ack_host_risk: None,
            coins: None,
        };
        let send = |new: BotOptions| options(State(state.clone()), Path(grant.id), Strict(new));
        let set = body(send(change(Some(75.0), json!({ "max_position_usd": 300.0 }))).await).await;
        assert_eq!(set["bot"]["max_order_usd"], 75.0, "{set}");
        assert_eq!(set["bot"]["limits"]["max_position_usd"], 300.0);
        assert_eq!(set["bot"]["limits"]["max_total_usd"], 900.0, "it stays");
        assert_eq!(set["bot"]["limits"]["no_limits"], false);
        let set = body(send(change(Some(0.0), json!({ "no_limits": true }))).await).await;
        assert_eq!(
            set["bot"]["limits"],
            json!(crate::bot_wall::Limits::none()),
            "{set}"
        );
        assert_eq!(set["bot"]["max_order_usd"], 0.0);
        for (usd, limits) in [
            (None, json!({ "no_limits": true, "max_total_usd": 1.0 })),
            (Some(20.0), json!({ "no_limits": true })),
            (Some(-1.0), json!({})),
        ] {
            let answer = send(change(usd, limits)).await;
            assert_eq!(answer.status(), StatusCode::BAD_REQUEST);
        }
        // the same word when a bot is made; with a limit beside it, it is refused and no bot is made
        for (limits, cap, made) in [
            (json!({ "no_limits": true }), 0.0, true),
            (
                json!({ "no_limits": true, "max_position_usd": 5.0 }),
                0.0,
                false,
            ),
            (json!({ "no_limits": true }), 5.0, false),
        ] {
            let limits: Limits = serde_json::from_value(limits).unwrap();
            let got = limits_of_a_new_bot(limits, cap, false);
            assert_eq!(got.is_ok(), made, "{got:?}");
            assert!(got.is_err() || got == Ok(Limits::none()));
        }
        // the word alone takes the largest order off too
        send(change(Some(75.0), json!({ "max_total_usd": 9.0 }))).await;
        let set = body(send(change(None, json!({ "no_limits": true }))).await).await;
        assert_eq!(set["bot"]["max_order_usd"], 0.0, "{set}");
        // a limit after it ends it
        let set = body(send(change(None, json!({ "max_total_usd": 50.0 }))).await).await;
        assert_eq!(set["bot"]["limits"]["no_limits"], false, "{set}");
        assert_eq!(set["bot"]["limits"]["max_orders_min"], 0);
        let wrong = BotOptions {
            max_leverage: None,
            strip_builder: None,
            max_order_usd: None,
            limits: json!({ "max_totl_usd": 1.0 }).as_object().cloned(),
            chaos: None,
            ack_host_risk: None,
            coins: None,
        };
        let answer = options(State(state.clone()), Path(grant.id), Strict(wrong)).await;
        assert_eq!(answer.status(), StatusCode::BAD_REQUEST);
        let again = crate::bots::BotBook::open(&dir)
            .find(&token)
            .expect("the bot");
        assert!(again.max_leverage == 5 && again.strip_builder);

        let removed = body(remove(State(state.clone()), Path(grant.id)).await).await;
        assert_eq!(removed["orders_canceled"], true, "{removed}");
        assert_eq!(resting().await, 0);
        let (next, _) = state
            .bots
            .create("mm2", BotMode::Paper, Vec::new(), 1.0, 2)
            .unwrap();
        assert!(next.id > grant.id, "a number is not given twice");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn an_order_waits_half_a_second_at_most_and_a_cancel_does_not_wait() {
        let bot = 4_000_000_001;
        for _ in 0..40 {
            assert!(turn(bot, ORDER_WAIT).await.unwrap().as_millis() < 100);
        }
        let waited = turn(bot, ORDER_WAIT).await.unwrap();
        assert!(
            waited.as_millis() >= 10 && waited < Duration::from_secs(1),
            "{waited:?}"
        );
        // sixty at once, twenty a second: those who would wait longer are told when to come
        let many: Vec<_> = (0..60)
            .map(|_| tokio::spawn(turn(bot, ORDER_WAIT)))
            .collect();
        let (mut sent, mut refused) = (0, 0);
        for one in many {
            match one.await.unwrap() {
                Ok(waited) => {
                    sent += 1;
                    assert!(waited < Duration::from_millis(900), "{waited:?}");
                }
                Err(answer) => {
                    refused += 1;
                    assert_eq!(answer.status(), StatusCode::TOO_MANY_REQUESTS);
                    let body = axum::body::to_bytes(answer.into_body(), 1 << 16)
                        .await
                        .unwrap();
                    let body: Value = serde_json::from_slice(&body).unwrap();
                    assert!(body["retry_after_ms"].as_u64().unwrap() > 0, "{body}");
                }
            }
        }
        assert!(
            (5..=20).contains(&sent) && refused >= 40,
            "{sent} {refused}"
        );
        for kind in ["cancel", "cancelByCloid", "scheduleCancel", "kerfExit"] {
            assert!(goes_first(&json!({ "type": kind })), "{kind}");
        }
        for kind in ["order", "modify", "batchModify", "updateLeverage"] {
            assert!(!goes_first(&json!({ "type": kind })), "{kind}");
        }
    }

    #[test]
    fn a_bot_that_fell_behind_is_told_on_each_of_its_accounts_channels() {
        let gap = |kind: &str| account_gap(&json!({ "type": kind, "user": "0xab" }), 7);
        let fills = gap("userFills").unwrap();
        assert_eq!(fills["channel"], "kerfGap");
        assert!(fills["data"]["skipped"] == 7 && fills["data"]["complete"] == true);
        let orders = gap("orderUpdates").unwrap();
        assert_eq!(orders["data"]["complete"], false);
        assert_eq!(orders["data"]["ask"], json!(["openOrders", "orderStatus"]));
        assert!(gap("l2Book").is_none(), "a market stream has its own");
    }

    #[test]
    fn nodes_fetch_is_a_local_program_and_a_page_is_not() {
        // curl, the Python SDK, node:http
        assert!(!from_web_page(&with(&[(
            "content-type",
            "application/json"
        )])));
        // Node's built-in fetch: Sec-Fetch-Mode and nothing else of a browser
        assert!(!from_web_page(&with(&[
            ("sec-fetch-mode", "cors"),
            ("user-agent", "node")
        ])));
        // a page: a cross-origin fetch, a same-origin one, an image or a form of another site
        assert!(from_web_page(&with(&[("origin", "https://example.com")])));
        assert!(from_web_page(&with(&[
            ("sec-fetch-mode", "cors"),
            ("sec-fetch-site", "same-origin")
        ])));
        assert!(from_web_page(&with(&[
            ("sec-fetch-mode", "no-cors"),
            ("sec-fetch-dest", "image")
        ])));
        assert!(from_web_page(&with(&[("sec-fetch-user", "?1")])));
    }
}

#[cfg(test)]
#[path = "audit130c_gateway_tests.rs"]
mod audit130c_gateway_tests;

#[cfg(test)]
#[path = "bots_route_tests.rs"]
mod bots_route_tests;

#[cfg(test)]
#[path = "hl_compat_review_tests.rs"]
mod review_tests;
