// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A local MCP (Model Context Protocol) server: an AI assistant on this machine can read the desk
//! (microstructure, order flow, X-Ray, the journal, the portfolio's risk) and, when allowed, run a
//! KERF Script backtest and propose orders. An agent can only propose: no tool places, changes or
//! cancels an order. A proposal waits in the desk's queue (`crate::core::McpProposalOp`) until a
//! person confirms it on the desk's own page, which no MCP token reaches.
//!
//! * `POST /mcp` on the desk's loopback listener, JSON-RPC 2.0 as MCP's Streamable HTTP transport
//!   describes it, answered with one JSON body (no server-sent stream: the server never speaks
//!   first). `GET` and `DELETE` answer 405;
//! * a client's name belongs to its session, not to the transport: `initialize` answers with an
//!   `Mcp-Session-Id` header, the client sends it back on every later request, and the request is
//!   attributed to the name that session gave. An id the desk does not know (it expired, or the
//!   desk restarted) answers 404, and the client initializes again, as the transport says. A
//!   request with no id at all (a client from before sessions) is still served, but under the name
//!   `unknown (no session)`, never under another agent's;
//! * off until switched on (Setup -> MCP). While off every call answers 403;
//! * every call carries `Authorization: Bearer <token>`; the token is a random 256-bit value in
//!   `kerf-mcp.token` next to the config (owner-only), made when MCP is first switched on;
//! * behind the desk's Host / Origin check (a web page cannot reach it) and outside the browser
//!   session;
//! * read-only by default; `run_script_backtest` is offered only when the desk was started with
//!   `--mcp-allow-backtest` and read-only is switched off; `propose_order` and `get_proposals`
//!   only with read-only switched off; `propose_theme` and `propose_layout` (a look an agent
//!   proposes and a person applies, never an order) only with read-only switched off AND the
//!   separate switch "May propose themes and layouts" on (it is on unless the person switched it off);
//! * every call is written to the audit log (`kerf-mcp-audit.jsonl`, 1 MiB then one older file),
//!   the last 200 also kept for Setup; what became of each proposal is written there too, by the
//!   core (`proposal/<event>` rows), and the last 200 of both kinds are what Setup lists;
//! * `kerf --mcp` is the same server over stdio: a bridge that passes each line it reads to this
//!   endpoint of the desk running on the same config, with the token read from the file
//!   (`crate::mcp_stdio`).

use std::collections::{HashMap, VecDeque};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock, PoisonError, RwLock};
use std::time::Instant;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header::AUTHORIZATION, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use hl_core::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::Shared;
use crate::ext_api::constant_time_eq;

pub const MCP_PATH: &str = "/mcp";
/// The protocol versions this server speaks, newest first.
pub const PROTOCOL_VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
/// Says which transport a call came by (`stdio` from the bridge); plain HTTP clients send none.
pub const TRANSPORT_HEADER: &str = "x-kerf-mcp-transport";
/// The header MCP's Streamable HTTP transport names for the session id (lower case: header names
/// are not case-sensitive).
pub const SESSION_HEADER: &str = "mcp-session-id";
/// The name a request that carries no session id is attributed to: it cannot be told from another
/// client of the same kind, so it never borrows a name another client gave.
pub const NO_SESSION_NAME: &str = "unknown (no session)";
/// Sessions kept at most: when the table is full the one unused longest goes.
const SESSIONS_KEPT: usize = 64;
/// A session nobody used for this long is gone; its next request answers 404 and the client
/// initializes again.
const SESSION_IDLE_MS: u64 = 6 * 3_600_000;
pub const SETTINGS_FILE: &str = "kerf-mcp.json";
pub const AUDIT_FILE: &str = "kerf-mcp-audit.jsonl";
const SETTINGS_SCHEMA: u32 = 1;
const AUDIT_KEPT: usize = 200;
const AUDIT_ROTATE_BYTES: u64 = 1 << 20;
/// A request body larger than this is refused.
pub const MAX_BODY_BYTES: usize = 256 * 1024;
/// A tool's answer is cut down to about this size.
pub const MAX_RESULT_BYTES: usize = 256 * 1024;
const ARGS_SHOWN: usize = 300;
const CLIENTS_KEPT: usize = 8;

/// JSON-RPC error codes.
const PARSE_ERROR: i64 = -32700;
const INVALID_REQUEST: i64 = -32600;
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;
/// The server's own: MCP is off, or the token is wrong.
const REFUSED: i64 = -32001;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct McpSettings {
    pub enabled: bool,
    pub read_only: bool,
    /// "May propose themes and layouts": whether the two look tools are offered when proposals are
    /// on at all (MCP on, read-only off). On by default; a person who lets an agent propose orders
    /// can still say no to the look of the desk. It never offers a tool that read-only withholds.
    pub propose_look: bool,
}

impl Default for McpSettings {
    fn default() -> Self {
        McpSettings {
            enabled: false,
            read_only: true,
            propose_look: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AuditRow {
    pub t_ms: u64,
    pub client: String,
    pub transport: String,
    pub method: String,
    pub tool: Option<String>,
    pub args: String,
    pub ok: bool,
    pub error: Option<String>,
    pub ms: f64,
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ClientSeen {
    pub name: String,
    pub version: String,
    pub transport: String,
    pub last_ms: u64,
}

/// One client's session: the name it gave in `initialize` (cleaned, bounded) and when it was last
/// used.
#[derive(Debug, Clone)]
struct McpSession {
    name: String,
    last_ms: u64,
}

/// The MCP server's state in the desk.
pub struct McpRuntime {
    dir: PathBuf,
    settings: Mutex<McpSettings>,
    token: RwLock<Option<String>>,
    backtest_flag: AtomicBool,
    /// `--mcp-server`: MCP is on for this run whatever the saved switch says (and the saved
    /// switch is never written from it)
    run_on: AtomicBool,
    clients: Mutex<Vec<ClientSeen>>,
    /// session id -> session (bounded, idle ones expire)
    sessions: Mutex<HashMap<String, McpSession>>,
    /// the switches the core reads: whether an agent may propose follows MCP's own settings
    flags: OnceLock<std::sync::Arc<crate::core::ExtFlags>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl McpRuntime {
    /// The settings and the token of the config folder `dir` (both absent the first time).
    pub fn open(dir: &Path) -> McpRuntime {
        let settings = match crate::schema::read_json::<McpSettings>(
            &dir.join(SETTINGS_FILE),
            SETTINGS_SCHEMA,
            |_, data| Ok(data),
        ) {
            crate::schema::Loaded::Read(settings) => settings,
            crate::schema::Loaded::Missing => McpSettings::default(),
            crate::schema::Loaded::SetAside(why) => {
                tracing::warn!("MCP settings: {why}");
                McpSettings::default()
            }
        };
        McpRuntime {
            dir: dir.to_path_buf(),
            settings: Mutex::new(settings),
            token: RwLock::new(crate::config::load_mcp_token(dir)),
            backtest_flag: AtomicBool::new(false),
            run_on: AtomicBool::new(false),
            clients: Mutex::new(Vec::new()),
            sessions: Mutex::new(HashMap::new()),
            flags: OnceLock::new(),
        }
    }

    /// The desk's shared switches: from now on they say whether an agent may propose (MCP on and
    /// Read-only off), so a kill switch knows the proposal bus is something to hold.
    pub fn attach(&self, flags: std::sync::Arc<crate::core::ExtFlags>) {
        let _ = self.flags.set(flags);
        self.publish();
    }

    /// Tells the shared switches whether an agent may propose now.
    fn publish(&self) {
        if let Some(flags) = self.flags.get() {
            let settings = self.settings();
            flags
                .agents_propose
                .store(settings.enabled && !settings.read_only, Ordering::SeqCst);
        }
    }

    /// `--mcp-allow-backtest`: the desk may offer backtests (still only with read-only off).
    pub fn allow_backtest(&self, on: bool) {
        self.backtest_flag.store(on, Ordering::SeqCst);
    }

    /// The switches in force: the saved ones, with MCP on when `--mcp-server` asked for it.
    pub fn settings(&self) -> McpSettings {
        let mut settings = *lock(&self.settings);
        settings.enabled |= self.run_on.load(Ordering::SeqCst);
        settings
    }

    /// `kerf run --mcp-server`: MCP is on for this run, the saved switch untouched. The token is
    /// made next to the config if it is not there yet.
    pub fn force_on(&self) -> Result<(), String> {
        if self.token().is_none() {
            self.rotate_token()?;
        }
        self.run_on.store(true, Ordering::SeqCst);
        self.publish();
        Ok(())
    }

    /// MCP is on for this run by the start option.
    pub fn forced(&self) -> bool {
        self.run_on.load(Ordering::SeqCst)
    }

    pub fn backtest_allowed(&self) -> bool {
        self.backtest_flag.load(Ordering::SeqCst) && !self.settings().read_only
    }

    /// Switches MCP on or off and read-only on or off; the first switch on makes the token.
    pub fn configure(&self, enabled: Option<bool>, read_only: Option<bool>) -> Result<(), String> {
        self.configure_all(enabled, read_only, None)
    }

    /// The three switches, any of them: MCP, read-only, and "May propose themes and layouts".
    pub fn configure_all(
        &self,
        enabled: Option<bool>,
        read_only: Option<bool>,
        propose_look: Option<bool>,
    ) -> Result<(), String> {
        if enabled == Some(false) && self.forced() {
            return Err(
                "MCP is on for this run (kerf run --mcp-server): stop the desk to switch it off"
                    .into(),
            );
        }
        // the saved switches, not the ones in force: a run-only switch is never written
        let mut next = *lock(&self.settings);
        if let Some(on) = enabled {
            next.enabled = on;
        }
        if let Some(on) = read_only {
            next.read_only = on;
        }
        if let Some(on) = propose_look {
            next.propose_look = on;
        }
        if next.enabled && self.token().is_none() {
            self.rotate_token()?;
        }
        crate::schema::write_json(&self.dir.join(SETTINGS_FILE), SETTINGS_SCHEMA, &next)
            .map_err(|e| format!("the MCP settings could not be saved: {e:#}"))?;
        *lock(&self.settings) = next;
        self.publish();
        Ok(())
    }

    pub fn token(&self) -> Option<String> {
        self.token
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// A new token: clients holding the old one are refused at once.
    pub fn rotate_token(&self) -> Result<String, String> {
        let token = crate::config::rotate_mcp_token(&self.dir).map_err(|e| format!("{e:#}"))?;
        *self.token.write().unwrap_or_else(PoisonError::into_inner) = Some(token.clone());
        Ok(token)
    }

    fn accepts(&self, headers: &HeaderMap) -> bool {
        let Some(token) = self.token() else {
            return false;
        };
        headers
            .get(AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .is_some_and(|given| constant_time_eq(given.trim().as_bytes(), token.as_bytes()))
    }

    fn remember_client(&self, name: &str, version: &str, transport: &str) {
        let mut clients = lock(&self.clients);
        clients.retain(|c| !(c.name == name && c.transport == transport));
        clients.insert(
            0,
            ClientSeen {
                name: name.into(),
                version: version.into(),
                transport: transport.into(),
                last_ms: now_ms(),
            },
        );
        clients.truncate(CLIENTS_KEPT);
    }

    fn touch_client(&self, name: &str, transport: &str) {
        if let Some(c) = lock(&self.clients)
            .iter_mut()
            .find(|c| c.name == name && c.transport == transport)
        {
            c.last_ms = now_ms();
        }
    }

    /// A client sent `initialize`: a new session, named by what it said (cleaned and bounded
    /// like every name an agent gives). The id goes back in the `Mcp-Session-Id` header.
    fn open_session(&self, name: &str, now: u64) -> (String, String) {
        let name = clean_client_name(name);
        let id = hl_core::random_hex(16);
        let mut sessions = lock(&self.sessions);
        sessions.retain(|_, s| now.saturating_sub(s.last_ms) <= SESSION_IDLE_MS);
        while sessions.len() >= SESSIONS_KEPT {
            let Some(oldest) = sessions
                .iter()
                .min_by_key(|(_, s)| s.last_ms)
                .map(|(id, _)| id.clone())
            else {
                break;
            };
            sessions.remove(&oldest);
        }
        sessions.insert(
            id.clone(),
            McpSession {
                name: name.clone(),
                last_ms: now,
            },
        );
        (id, name)
    }

    /// The name of the session `id` names, which is thereby used now. `None`: the desk does not
    /// know that id (never made, expired, or the desk started again since).
    fn session_name(&self, id: &str, now: u64) -> Option<String> {
        let mut sessions = lock(&self.sessions);
        let session = sessions.get_mut(id)?;
        if now.saturating_sub(session.last_ms) > SESSION_IDLE_MS {
            sessions.remove(id);
            return None;
        }
        session.last_ms = now;
        Some(session.name.clone())
    }

    /// Tests: every session was last used `by_ms` earlier than it was (there is no test clock in
    /// the core, so a test makes the sessions old instead of waiting).
    #[cfg(test)]
    fn age_sessions(&self, by_ms: u64) {
        for session in lock(&self.sessions).values_mut() {
            session.last_ms = session.last_ms.saturating_sub(by_ms);
        }
    }

    #[cfg(test)]
    fn session_count(&self) -> usize {
        lock(&self.sessions).len()
    }

    /// Keeps a row in memory and appends it to the audit file (1 MiB, then one older file).
    pub fn audit(&self, row: AuditRow) {
        write_audit_row(&self.dir, &row);
    }

    /// The last 200 rows written to this folder's audit file by this process, newest first: the
    /// MCP endpoint's tool calls and the core's `proposal/<event>` rows alike.
    pub fn audit_rows(&self) -> Vec<AuditRow> {
        lock(recent_audit())
            .get(&self.dir)
            .map(|rows| rows.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn clients(&self) -> Vec<ClientSeen> {
        lock(&self.clients).clone()
    }
}

/// The rows last written to each folder's audit file by this process, newest first (what Setup
/// lists). Kept by folder, next to the file itself, because the core writes the proposal rows and
/// has no handle on the MCP runtime of the page.
fn recent_audit() -> &'static Mutex<HashMap<PathBuf, VecDeque<AuditRow>>> {
    static RECENT: OnceLock<Mutex<HashMap<PathBuf, VecDeque<AuditRow>>>> = OnceLock::new();
    RECENT.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Appends one row to the audit file in `dir` (1 MiB, then one older file) and keeps it among the
/// last 200 Setup lists. The MCP endpoint and the core (which writes what became of a proposal) both
/// write it: one writer at a time.
pub(crate) fn write_audit_row(dir: &Path, row: &AuditRow) {
    static WRITING: Mutex<()> = Mutex::new(());
    let _one_at_a_time = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
    {
        let mut recent = lock(recent_audit());
        let rows = recent.entry(dir.to_path_buf()).or_default();
        if rows.len() >= AUDIT_KEPT {
            rows.pop_back();
        }
        rows.push_front(row.clone());
    }
    let path = dir.join(AUDIT_FILE);
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > AUDIT_ROTATE_BYTES) {
        let _ = std::fs::rename(&path, dir.join(format!("{AUDIT_FILE}.1")));
    }
    if let Ok(line) = serde_json::to_string(row) {
        let written = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .and_then(|mut file| writeln!(file, "{line}"));
        if let Err(error) = written {
            tracing::warn!("MCP audit log {}: {error}", path.display());
        }
    }
}

/// A tool as `tools/list` describes it.
pub struct ToolSpec {
    pub name: &'static str,
    pub title: &'static str,
    pub description: &'static str,
    pub schema: fn() -> Value,
    /// runs only with the start flag and read-only off
    pub backtest: bool,
    /// one of the proposal tools: offered only with read-only off
    pub proposals: bool,
    /// one of the tools that propose a theme or a layout: besides read-only being off, the switch
    /// "May propose themes and layouts" must be on
    pub look: bool,
    /// the tool puts something in the desk's queue (a proposal): not a read
    pub creates: bool,
}

/// Who is calling: the name the client gave in `initialize` for the session of this request
/// (untrusted text, cleaned and bounded) and the transport.
pub struct Caller {
    pub client: String,
    pub transport: String,
}

/// What a client calls itself, as the desk keeps it: control and invisible characters gone, at
/// most 40 characters, `unknown` when nothing is left. Untrusted text, shown as text only.
fn clean_client_name(name: &str) -> String {
    let name = crate::core::clean_text(name, crate::core::CLIENT_MAX_CHARS);
    if name.is_empty() {
        "unknown".to_string()
    } else {
        name
    }
}

/// Why a tool is not offered now, `None` when it is.
fn why_off(runtime: &McpRuntime, tool: &ToolSpec) -> Option<String> {
    let settings = runtime.settings();
    if tool.proposals && settings.read_only {
        return Some(if tool.look {
            "switch read-only off in Setup -> MCP to let an agent propose a theme or a layout (a person still applies each one at the desk)".into()
        } else {
            "switch read-only off in Setup -> MCP to let an agent propose orders (a person still confirms each one at the desk)".into()
        });
    }
    if tool.look && !settings.propose_look {
        return Some(
            "switch \"May propose themes and layouts\" on in Setup -> MCP to let an agent propose a theme or a layout (a person still applies each one at the desk)".into(),
        );
    }
    if !tool.backtest || runtime.backtest_allowed() {
        return None;
    }
    Some(if !runtime.backtest_flag.load(Ordering::SeqCst) {
        "start the desk with --mcp-allow-backtest to offer backtests".into()
    } else {
        "switch read-only off in Setup -> MCP to offer backtests".into()
    })
}

fn rpc_error(id: &Value, code: i64, message: impl Into<String>) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message.into() } })
}

fn rpc_result(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn refused(status: StatusCode, message: &str) -> Response {
    (status, Json(rpc_error(&Value::Null, REFUSED, message))).into_response()
}

/// The arguments as the audit log shows them: compact JSON, cut short.
fn shown_args(args: &Value) -> String {
    let text = args.to_string();
    if text.chars().count() <= ARGS_SHOWN {
        text
    } else {
        format!("{}...", text.chars().take(ARGS_SHOWN).collect::<String>())
    }
}

/// The protocol version to answer `initialize` with: the client's when this server speaks it,
/// otherwise the newest this server has.
pub fn negotiate(requested: Option<&str>) -> &'static str {
    requested
        .and_then(|v| PROTOCOL_VERSIONS.iter().find(|known| **known == v))
        .copied()
        .unwrap_or(PROTOCOL_VERSIONS[0])
}

const INSTRUCTIONS: &str = "KERF is a local execution desk for Hyperliquid. These tools read what the desk sees: \
the order book's microstructure (weighted imbalance, VPIN, absorptions), the order flow and open interest it \
recorded, the large orders and accounts X-Ray found, the trade journal and the portfolio's risk. You can only \
propose: propose_order puts an order in the desk's queue and a person confirms or rejects it on the desk's \
own page; nothing is sent to the exchange before that, and no tool places, changes or cancels an order. \
propose_theme and propose_layout propose a look for the desk (colours and fonts, or an arrangement of panels): \
a person previews and applies or rejects it at the desk, and neither can carry an order. \
Prices are in USD; bps are hundredths of a percent.";

pub async fn mcp_post(State(state): State<Shared>, headers: HeaderMap, body: Bytes) -> Response {
    let runtime = &state.mcp;
    if !runtime.settings().enabled {
        return refused(
            StatusCode::FORBIDDEN,
            "MCP is off in this desk: switch it on in Setup -> MCP",
        );
    }
    if !runtime.accepts(&headers) {
        return refused(
            StatusCode::UNAUTHORIZED,
            "unauthorized: send Authorization: Bearer <token> with the token from Setup -> MCP",
        );
    }
    if body.len() > MAX_BODY_BYTES {
        return refused(
            StatusCode::PAYLOAD_TOO_LARGE,
            "the request is larger than 256 KiB",
        );
    }
    let transport = headers
        .get(TRANSPORT_HEADER)
        .and_then(|v| v.to_str().ok())
        .filter(|v| *v == "stdio")
        .unwrap_or("http")
        .to_string();
    let message: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(rpc_error(
                    &Value::Null,
                    PARSE_ERROR,
                    format!("not JSON: {e}"),
                )),
            )
                .into_response()
        }
    };
    if message.is_array() {
        return (
            StatusCode::BAD_REQUEST,
            Json(rpc_error(
                &Value::Null,
                INVALID_REQUEST,
                "batches are not supported: send one message at a time",
            )),
        )
            .into_response();
    }
    let Some(method) = message["method"].as_str().map(str::to_string) else {
        // a response or garbage: nothing this server asked for
        return StatusCode::ACCEPTED.into_response();
    };
    if message["jsonrpc"] != "2.0" {
        return (
            StatusCode::BAD_REQUEST,
            Json(rpc_error(
                &message["id"],
                INVALID_REQUEST,
                "jsonrpc must be \"2.0\"",
            )),
        )
            .into_response();
    }
    // whose request it is: the session its id names. `initialize` starts a new one whatever id it
    // carries; any other request with an id the desk does not know (expired, or the desk started
    // again) is told so with 404 and the client initializes again; one with no id at all is a
    // client from before sessions
    let now = now_ms();
    let presented = headers
        .get(SESSION_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let mut client = NO_SESSION_NAME.to_string();
    if method != "initialize" {
        if let Some(presented) = presented {
            match runtime.session_name(presented, now) {
                Some(name) => client = name,
                None => {
                    return refused(
                        StatusCode::NOT_FOUND,
                        "no such MCP session: it ended, or this desk started again. Send initialize again, without an Mcp-Session-Id, to open a new one",
                    )
                }
            }
        }
    }
    let Some(id) = message.get("id").cloned().filter(|id| !id.is_null()) else {
        // a notification (initialized, cancelled...): nothing to answer
        return StatusCode::ACCEPTED.into_response();
    };
    let params = message.get("params").cloned().unwrap_or(json!({}));
    let mut new_session = None;
    if method == "initialize" {
        let info = &params["clientInfo"];
        let (session, name) = runtime.open_session(info["name"].as_str().unwrap_or("unknown"), now);
        runtime.remember_client(
            &name,
            &crate::core::clean_text(
                info["version"].as_str().unwrap_or(""),
                crate::core::CLIENT_MAX_CHARS,
            ),
            &transport,
        );
        client = name;
        new_session = Some(session);
    }
    let started = Instant::now();
    let (answer, tool, args, failure) =
        handle(&state, &method, &params, &transport, &client, &id).await;
    let text = answer.to_string();
    if method != "ping" {
        runtime.touch_client(&client, &transport);
        runtime.audit(AuditRow {
            t_ms: now_ms(),
            client,
            transport,
            method,
            tool,
            args,
            ok: failure.is_none(),
            error: failure,
            ms: started.elapsed().as_secs_f64() * 1_000.0,
            bytes: text.len() as u64,
        });
    }
    let mut response = (
        StatusCode::OK,
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        text,
    )
        .into_response();
    if let Some(session) = new_session.and_then(|s| HeaderValue::from_str(&s).ok()) {
        response
            .headers_mut()
            .insert(HeaderName::from_static(SESSION_HEADER), session);
    }
    response
}

/// One request: the answer, the tool it called, its arguments for the audit, and what failed.
async fn handle(
    state: &Shared,
    method: &str,
    params: &Value,
    transport: &str,
    client: &str,
    id: &Value,
) -> (Value, Option<String>, String, Option<String>) {
    let runtime = &state.mcp;
    match method {
        "initialize" => {
            let version = negotiate(params["protocolVersion"].as_str());
            let result = json!({
                "protocolVersion": version,
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": {
                    "name": "kerf",
                    "title": "KERF desk (an agent proposes, a person confirms)",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "instructions": INSTRUCTIONS,
            });
            (rpc_result(id, result), None, shown_args(params), None)
        }
        "ping" => (rpc_result(id, json!({})), None, String::new(), None),
        "tools/list" => {
            let tools: Vec<Value> = crate::mcp_tools::TOOLS
                .iter()
                .filter(|t| why_off(runtime, t).is_none())
                .map(|t| {
                    json!({
                        "name": t.name,
                        "title": t.title,
                        "description": t.description,
                        "inputSchema": (t.schema)(),
                        "annotations": {
                            "title": t.title,
                            "readOnlyHint": !t.creates,
                            "destructiveHint": false,
                            "idempotentHint": !t.backtest && !t.creates,
                            "openWorldHint": false,
                        },
                    })
                })
                .collect();
            (
                rpc_result(id, json!({ "tools": tools })),
                None,
                String::new(),
                None,
            )
        }
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or_default().to_string();
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            let shown = shown_args(&args);
            let Some(tool) = crate::mcp_tools::TOOLS.iter().find(|t| t.name == name) else {
                let message = format!("there is no tool {name:?}");
                return (
                    rpc_error(id, INVALID_PARAMS, &message),
                    Some(name),
                    shown,
                    Some(message),
                );
            };
            if let Some(why) = why_off(runtime, tool) {
                return (
                    rpc_error(id, INVALID_PARAMS, &why),
                    Some(name),
                    shown,
                    Some(why),
                );
            }
            if !args.is_object() {
                let message = "arguments must be an object".to_string();
                return (
                    rpc_error(id, INVALID_PARAMS, &message),
                    Some(name),
                    shown,
                    Some(message),
                );
            }
            let caller = Caller {
                client: client.to_string(),
                transport: transport.to_string(),
            };
            match crate::mcp_tools::call(state, &name, &args, &caller).await {
                Ok(value) => {
                    let value = crate::mcp_tools::fit(value, MAX_RESULT_BYTES);
                    let text = serde_json::to_string_pretty(&value).unwrap_or_default();
                    let result = json!({
                        "content": [{ "type": "text", "text": text }],
                        "structuredContent": value,
                        "isError": false,
                    });
                    (rpc_result(id, result), Some(name), shown, None)
                }
                Err(error) => {
                    // a tool that ran and failed answers a result the model can read
                    let result = json!({
                        "content": [{ "type": "text", "text": error }],
                        "isError": true,
                    });
                    (rpc_result(id, result), Some(name), shown, Some(error))
                }
            }
        }
        "resources/list" => (
            rpc_result(id, json!({ "resources": [] })),
            None,
            String::new(),
            None,
        ),
        other => {
            let message = format!("method {other:?} is not served here");
            (
                rpc_error(id, METHOD_NOT_FOUND, &message),
                None,
                shown_args(params),
                Some(message),
            )
        }
    }
}

async fn mcp_not_streamed() -> Response {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(axum::http::header::ALLOW, "POST")],
        "this MCP server answers POST only: it never opens a stream of its own",
    )
        .into_response()
}

/// The MCP endpoint itself (bearer token, outside the browser session).
pub fn router() -> Router<Shared> {
    Router::new().route(
        MCP_PATH,
        post(mcp_post)
            .get(mcp_not_streamed)
            .delete(mcp_not_streamed)
            .layer(axum::extract::DefaultBodyLimit::max(MAX_BODY_BYTES + 1)),
    )
}

/// What Setup shows: the switches, the tools, how to connect, the clients and the audit log.
pub fn view(state: &Shared) -> Value {
    let runtime = &state.mcp;
    let settings = runtime.settings();
    let config_path = state
        .cfg
        .read()
        .map(|c| c.path.display().to_string())
        .unwrap_or_default();
    let command = std::env::current_exe()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|_| "kerf".into());
    let mut args = vec!["--mcp".to_string(), "--config".to_string(), config_path];
    // a desk started with --bind is not where its config says: the block names the address, as the test uses it
    let listens = state.addr.to_string();
    let written = state.cfg.read().map(|c| c.bind.trim() == listens);
    if !written.unwrap_or(true) {
        args.extend(["--bind".to_string(), listens]);
    }
    let tools: Vec<Value> = crate::mcp_tools::TOOLS
        .iter()
        .map(|t| {
            let off = why_off(runtime, t);
            json!({
                "name": t.name,
                "title": t.title,
                "description": t.description,
                "enabled": settings.enabled && off.is_none(),
                "why_off": if settings.enabled { off } else { Some("MCP is off".to_string()) },
            })
        })
        .collect();
    let token_hint = runtime
        .token()
        .map(|t| format!("{}…", &t[..4.min(t.len())]));
    json!({
        "enabled": settings.enabled,
        "forced": runtime.forced(),
        "read_only": settings.read_only,
        "propose_look": settings.propose_look,
        "backtest_flag": runtime.backtest_flag.load(Ordering::SeqCst),
        "tools": tools,
        "http": { "url": format!("http://{}{MCP_PATH}", state.addr) },
        "stdio": { "command": command, "args": args },
        "client_config": { "mcpServers": { "kerf": { "command": command, "args": args } } },
        "token_hint": token_hint,
        "clients": runtime.clients(),
        "audit": runtime.audit_rows(),
    })
}

#[derive(Deserialize)]
struct ConfigBody {
    enabled: Option<bool>,
    read_only: Option<bool>,
    propose_look: Option<bool>,
}

fn answer(result: Result<Value, String>) -> Response {
    match result {
        Ok(data) => Json(json!({ "ok": true, "data": data })).into_response(),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": error })),
        )
            .into_response(),
    }
}

async fn ui_view(State(state): State<Shared>) -> Response {
    answer(Ok(view(&state)))
}

async fn ui_config(State(state): State<Shared>, Json(body): Json<ConfigBody>) -> Response {
    let result = state
        .mcp
        .configure_all(body.enabled, body.read_only, body.propose_look)
        .map(|_| view(&state));
    answer(result)
}

/// The token for the page's copy button (the desk's own page only: behind the browser session).
async fn ui_token(State(state): State<Shared>) -> Response {
    answer(
        state
            .mcp
            .token()
            .map(|token| json!({ "token": token }))
            .ok_or_else(|| "switch MCP on first: that makes its token".to_string()),
    )
}

async fn ui_rotate(State(state): State<Shared>) -> Response {
    answer(state.mcp.rotate_token().map(|_| view(&state)))
}

/// Setup's routes (behind the browser session).
pub fn ui_router() -> Router<Shared> {
    Router::new()
        .route("/api/mcp", get(ui_view))
        .route("/api/mcp/config", post(ui_config))
        .route("/api/mcp/token", post(ui_token))
        .route("/api/mcp/rotate-token", post(ui_rotate))
}

#[cfg(test)]
#[path = "mcp_tests.rs"]
mod tests;
