// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Local HTTP + WebSocket API and the embedded web UI.
//!
//! The server binds to loopback only, and every request passes three checks:
//!
//! * `Host` must name this machine (127.0.0.1, localhost, [::1]), against DNS rebinding;
//! * `Origin`, when there is one, must be the desk's own page on the port it listens on. No other
//!   page gets in, not even one from another local web server, and that includes the WebSocket
//!   (CORS does not cover WebSockets);
//! * the desk's endpoints and WebSocket need the browser session: a random secret made at every
//!   launch, handed over in the URL the launcher opens (`/?k=<secret>`) and kept as an HttpOnly,
//!   SameSite=Strict cookie. Other programs on this machine use the automation API
//!   (`/api/ext/v1`, bearer tokens).

use crate::config::{Config, ExecMode};
use crate::core::{
    self, ApiRequest, ChaseParams, CoreHandle, LadderParams, PairParams, PairWatchParams,
    RiskParams, TwapParams, UiTx,
};
use crate::ext_api::constant_time_eq;
use crate::strict::{self, asked, Asked, Strict};
use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, Request, State};
use axum::http::header::{
    ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_SECURITY_POLICY, CONTENT_TYPE,
    COOKIE, HOST, LOCATION, ORIGIN, REFERRER_POLICY, SET_COOKIE, VARY, X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use hl_core::candles::Interval;
use hl_core::client::HlClient;
use hl_core::signing::{Address, ApproveAgent, ApproveBuilderFee, Signature};
use hl_core::{now_ms, Network};
use hl_engines::bracket::BracketConfig;
use hl_engines::hip3_guard::{weekend, GuardConfig};
use serde::Deserialize;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, PoisonError, RwLock};
use tokio::sync::broadcast::error::RecvError;

/// The built web UI (`ui/dist`), compiled into the binary gzip-compressed (see build.rs).
mod ui_assets {
    include!(concat!(env!("OUT_DIR"), "/ui_assets.rs"));
}

/// The media type of a file of the web UI, by its extension: the few kinds a Vite build writes
/// (a whole MIME database would cost the binary about 90 KB for these).
fn content_type(path: &str) -> &'static str {
    let ext = path
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "webp" => "image/webp",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// The gzip bytes of a file of the web UI.
fn ui_asset(path: &str) -> Option<&'static [u8]> {
    ui_assets::FILES
        .iter()
        .find(|(name, _)| *name == path)
        .map(|(_, bytes)| *bytes)
}

/// Whether the request takes a gzip body: `gzip` or `*` in Accept-Encoding, not with `q=0`.
fn accepts_gzip(headers: &HeaderMap) -> bool {
    headers
        .get_all(ACCEPT_ENCODING)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|coding| {
            let mut parts = coding.split(';');
            let name = parts.next().unwrap_or_default().trim();
            let refused = parts.any(|param| {
                param
                    .trim()
                    .strip_prefix("q=")
                    .and_then(|q| q.trim().parse::<f32>().ok())
                    .is_some_and(|q| q <= 0.0)
            });
            (name.eq_ignore_ascii_case("gzip") || name == "*") && !refused
        })
}

/// A gzip body unpacked, for a client that does not take gzip.
fn gunzip(bytes: &[u8]) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let mut out = Vec::new();
    flate2::read::GzDecoder::new(bytes).read_to_end(&mut out)?;
    Ok(out)
}

pub struct AppState {
    pub cfg: RwLock<Config>,
    pub core: crate::ext_api::DeskLock,
    pub ui: UiTx,
    /// QUIT ENGINE: wakes the graceful shutdown (same path as Ctrl+C).
    pub quit: tokio::sync::Notify,
    /// Local Extensions & Automation API: token, modules, event stream.
    pub ext: crate::ext_api::ExtRuntime,
    /// Where the desk listens, a `--bind` override included (it is never written to kerf.toml).
    pub addr: SocketAddr,
    pub session: UiSession,
    /// Set once QUIT ENGINE or Ctrl+C started the shutdown: nothing new may start any more.
    pub stopping: AtomicBool,
    /// The desk's own window, when it is shown in one.
    pub shell: std::sync::OnceLock<crate::window::ShellLink>,
    /// What starts a core for a network, mode and account (`core::spawn`; tests use an offline one).
    spawn_core: SpawnCore,
    /// One-time links that sign the system browser in to connect a wallet.
    pub connect_links: ConnectLinks,
    /// Desks of other accounts running in the background (`crate::desks`).
    pub desks: tokio::sync::Mutex<Vec<crate::desks::Desk>>,
    /// The copy between desks, while it runs.
    pub copy: tokio::sync::Mutex<Option<crate::desks::CopyRunner>>,
    /// What the desks share beside these locks, and the order they are taken in.
    pub board: desks_api::Board,
    /// Strategies running from scripts (`crate::script_runner`).
    pub strategies: crate::script_runner::Strategies,
    /// The local MCP server (`crate::mcp`): its switches, token and audit log.
    pub mcp: crate::mcp::McpRuntime,
    /// Opens a URL in the system browser (tests record it instead).
    opener: fn(&str),
    /// Shows a folder in the system's file manager (tests record it instead).
    folder_opener: fn(&std::path::Path) -> Result<(), String>,
    /// The switch of the reference feeds (`api_reference.rs`).
    pub reference: reference_api::ReferenceSwitch,
    /// The switch of Top traders, the leaderboard host's gate (`api_top_traders.rs`).
    pub top_traders: top_traders_api::TopTradersSwitch,
    /// The pages connected to this desk, and the one that controls it.
    pub ui_sessions: UiSessions,
    /// The entries the pages sent under a key: each is done once (`request_key.rs`).
    pub request_keys: crate::request_key::RequestKeys,
    /// The bots that connect through the Hyperliquid-shaped door (`bots.rs`, `hl_compat.rs`).
    pub bots: crate::bots::BotBook,
    /// Where PAPER bots of a LIVE desk trade (`sandbox.rs`), and the secret this desk takes a
    /// bot's rights with when it is a sandbox itself.
    pub sandbox: crate::sandbox::Sandbox,
    pub sandbox_secret: Option<String>,
    /// Chaos: only a sandbox has it (`chaos.rs`)
    pub chaos: Option<Arc<crate::chaos::Chaos>>,
    /// The desk of a person's own server, reached over the system's ssh (`remote_desk.rs`).
    pub remote: Arc<crate::remote_desk::RemoteDesk>,
}

/// The header a page sends with its requests: the number of its own desk connection.
pub const CONNECTION_HEADER: &str = "x-kerf-connection";
/// How the refusal of a view-only page begins.
pub const VIEW_ONLY: &str = "view_only";

/// What a page that does not control the desk may not ask for: everything that starts trading or
/// changes how the desk trades. Cancels, closes, FLATTEN ALL and reads are never refused - a
/// second window can always take risk off.
const CONTROLLER_ONLY: &[&str] = &[
    "/api/oneclick/arm",
    "/api/oneclick/order",
    "/api/order/market",
    "/api/order/limit",
    "/api/chase/start",
    "/api/chase/take",
    "/api/ladder/start",
    "/api/ladder/move",
    "/api/iceberg/start",
    "/api/twap/start",
    "/api/entry/start",
    "/api/entry/move",
    "/api/pairs/start",
    "/api/basket",
    "/api/positions/reverse",
    "/api/positions/stop",
    "/api/positions/protect",
    "/api/orders/move",
    "/api/copy/start",
    "/api/copy/config",
    "/api/script/run",
    // a strategy starts trading (or, in Propose mode, asking): stopping one is a cancel and stays open
    "/api/script/strategy/start",
    "/api/rules/save",
    "/api/rules/enable",
    "/api/alerts",
    "/api/leverage",
    "/api/dms",
    "/api/session",
    "/api/live/unlock",
    "/api/accounts/select",
];

/// The pages (tabs, windows) connected to one desk. Two pages open on one engine - a window and a
/// browser tab on a `--headless` desk - each run their own client-side triggers (an alert that
/// places an order, a hotkey, a one-click level): the same trigger would fire twice. So one page
/// is the controller - the first to connect, until another takes over - and the others are
/// view-only: they see everything and may cancel and close, and what starts trading is refused.
#[derive(Default)]
pub struct UiSessions {
    /// (the open connections, the controller's number or 0)
    inner: std::sync::Mutex<(std::collections::BTreeSet<u64>, u64)>,
}

impl UiSessions {
    fn lock(&self) -> std::sync::MutexGuard<'_, (std::collections::BTreeSet<u64>, u64)> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn frame(open: &std::collections::BTreeSet<u64>, controller: u64) -> Value {
        json!({ "t": "ui_sessions", "count": open.len(), "controller": controller })
    }

    /// The frame every page gets when the set changes.
    pub fn view(&self) -> Value {
        let inner = self.lock();
        Self::frame(&inner.0, inner.1)
    }

    /// A page connected: the first one controls.
    pub fn opened(&self, connection: u64) -> Value {
        let mut inner = self.lock();
        inner.0.insert(connection);
        if !inner.0.contains(&inner.1) {
            inner.1 = connection;
        }
        Self::frame(&inner.0, inner.1)
    }

    /// A page went away: when it was the controller, the oldest page left takes over.
    pub fn closed(&self, connection: u64) -> Value {
        let mut inner = self.lock();
        inner.0.remove(&connection);
        if inner.1 == connection {
            inner.1 = inner.0.iter().next().copied().unwrap_or(0);
        }
        Self::frame(&inner.0, inner.1)
    }

    /// `POST /api/ui/takeover`: the page `connection` controls the desk from now on.
    pub fn take_over(&self, connection: u64) -> Result<Value, String> {
        let mut inner = self.lock();
        if !inner.0.contains(&connection) {
            return Err("this page has no open connection to the desk: reload it".into());
        }
        inner.1 = connection;
        Ok(Self::frame(&inner.0, inner.1))
    }

    /// Whether `connection` is a page beside the controlling one. A lone page controls whatever
    /// its number, and so does a request that names no page (a script with the session cookie).
    pub fn is_view_only(&self, connection: u64) -> bool {
        let inner = self.lock();
        inner.0.len() > 1 && inner.0.contains(&connection) && inner.1 != connection
    }
}

/// How long a wallet connection link works.
pub const CONNECT_LINK_TTL_MS: u64 = 10 * 60_000;
/// Links issued and not yet used or expired, at most.
const CONNECT_LINKS_MAX: usize = 4;

/// One-time links for connecting a wallet. The desk's own window has no wallet extension, so the
/// window asks for a link and the desk opens it in the system browser, where MetaMask, Rabby and
/// the like live: `http://127.0.0.1:<port>/connect-wallet?token=<64 hex>`. The link signs that
/// browser in (the same session cookie as `/?k=`) and opens the wallet page; it works once, within
/// [`CONNECT_LINK_TTL_MS`]. The agent key is still generated by the desk and kept in its key
/// store: the browser only sees the agent's address and signs the approval in the wallet.
#[derive(Default)]
pub struct ConnectLinks {
    issued: std::sync::Mutex<Vec<(String, u64)>>,
}

impl ConnectLinks {
    /// A new token valid until `now + CONNECT_LINK_TTL_MS`; the oldest goes when too many wait.
    pub fn issue(&self, now: u64) -> String {
        let token = hl_core::random_hex(32);
        let mut issued = self.issued.lock().unwrap_or_else(PoisonError::into_inner);
        issued.retain(|(_, until)| *until > now);
        while issued.len() >= CONNECT_LINKS_MAX {
            issued.remove(0);
        }
        issued.push((token.clone(), now + CONNECT_LINK_TTL_MS));
        token
    }

    /// Whether `token` is a live link; it is used up either way it matched.
    pub fn redeem(&self, token: &str, now: u64) -> bool {
        let mut issued = self.issued.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(at) = issued
            .iter()
            .position(|(known, _)| constant_time_eq(known.as_bytes(), token.as_bytes()))
        else {
            return false;
        };
        let (_, until) = issued.remove(at);
        until > now
    }
}

type SpawnCore = fn(Config, Network, ExecMode, UiTx, core::ExtLink) -> Result<CoreHandle, String>;

impl AppState {
    pub fn new(
        cfg: Config,
        core: CoreHandle,
        ui: UiTx,
        ext: crate::ext_api::ExtRuntime,
        addr: SocketAddr,
    ) -> Self {
        let mcp = crate::mcp::McpRuntime::open(&cfg.dir());
        let bots_dir = cfg.dir();
        let server = crate::server_cli::is_server_desk(&cfg.path);
        let remote = crate::remote_desk::RemoteDesk::new(&bots_dir, addr.port(), server);
        // the kill switches hold the proposal bus of a desk where an agent may propose
        mcp.attach(ext.flags.clone());
        let board = desks_api::Board::new(&core, &cfg);
        AppState {
            mcp,
            cfg: RwLock::new(cfg),
            core: crate::ext_api::DeskLock::new(core),
            ui,
            quit: tokio::sync::Notify::new(),
            ext,
            session: UiSession::new(addr.port()),
            addr,
            stopping: AtomicBool::new(false),
            shell: std::sync::OnceLock::new(),
            spawn_core: core::spawn,
            connect_links: ConnectLinks::default(),
            desks: tokio::sync::Mutex::new(Vec::new()),
            copy: tokio::sync::Mutex::new(None),
            board,
            strategies: Arc::default(),
            opener: crate::app::open_in_browser,
            folder_opener: crate::app::open_folder,
            reference: reference_api::ReferenceSwitch::process(),
            top_traders: top_traders_api::TopTradersSwitch::process(),
            ui_sessions: UiSessions::default(),
            request_keys: Default::default(),
            bots: crate::bots::BotBook::open(&bots_dir),
            sandbox: crate::sandbox::Sandbox::default(),
            sandbox_secret: crate::sandbox::secret().map(String::from),
            chaos: crate::chaos::Chaos::of_this_process(&bots_dir),
            remote,
        }
    }

    /// What opens a URL in the system browser.
    pub(crate) fn opener(&self) -> fn(&str) {
        self.opener
    }
}

pub type Shared = Arc<AppState>;

/// One random 256-bit secret per launch. The browser gets it once, in the URL the launcher opens,
/// and keeps it as a cookie.
pub struct UiSession {
    secret: String,
    /// `kerf_ui_<port>`: cookies ignore ports, so two desks on two ports must not share a name.
    cookie: String,
}

impl UiSession {
    pub fn new(port: u16) -> Self {
        UiSession {
            secret: hl_core::random_hex(32),
            cookie: format!("kerf_ui_{port}"),
        }
    }

    pub fn secret(&self) -> &str {
        &self.secret
    }

    /// A `Cookie` header value for a signed-in browser (scripts, tests).
    pub fn cookie_header(&self) -> String {
        format!("{}={}", self.cookie, self.secret)
    }

    pub fn sign_in_url(&self, addr: SocketAddr) -> String {
        format!("http://{addr}/?k={}", self.secret)
    }

    fn matches(&self, presented: &str) -> bool {
        constant_time_eq(presented.as_bytes(), self.secret.as_bytes())
    }

    /// Whether the request carries this session's cookie (compared in constant time).
    fn accepts(&self, headers: &HeaderMap) -> bool {
        headers
            .get_all(COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(';'))
            .filter_map(|pair| pair.trim().split_once('='))
            .any(|(name, value)| name == self.cookie && self.matches(value.trim()))
    }

    /// Answer to `/?k=<secret>`: sets the cookie and redirects to `/`, so the secret does not stay
    /// in the address bar.
    fn sign_in(&self) -> Response {
        self.sign_in_to("/")
    }

    /// Sets the cookie and redirects to `location` of the desk.
    fn sign_in_to(&self, location: &str) -> Response {
        Response::builder()
            .status(StatusCode::SEE_OTHER)
            .header(LOCATION, location)
            .header(
                SET_COOKIE,
                format!(
                    "{}={}; HttpOnly; SameSite=Strict; Path=/",
                    self.cookie, self.secret
                ),
            )
            .header(CACHE_CONTROL, "no-store")
            .header(REFERRER_POLICY, "no-referrer")
            .body(Body::empty())
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
    }
}

/// Messages the browser channel keeps for a client that reads slowly. Every slot holds its message
/// until it is overwritten, full state pushes of several hundred KB included, so this bounds the
/// desk's memory (512 slots grew it to about 230 MB under load). About two seconds of a busy feed:
/// a browser that falls further behind is disconnected and resyncs when it reconnects.
pub(crate) const UI_CHANNEL_CAPACITY: usize = 128;

/// WebSocket close code for a browser that fell behind the desk's feed ("try again later"): the
/// page reconnects a second later and gets a fresh snapshot (hello, markets, state...).
const CLOSE_LAGGED: u16 = 1013;

/// Answer to anything new once the shutdown has begun.
const STOPPING: &str = "KERF is shutting down: nothing new starts";

/// Whether a request only takes risk off (cancels, closes) and so still runs while KERF shuts
/// down (QUIT ENGINE, Ctrl+C): CANCEL ALL and FLATTEN ALL are never refused. Anything that could
/// open or add to a position is refused from the first moment of the shutdown.
pub(crate) fn reduces_risk(request: &ApiRequest) -> bool {
    matches!(
        request,
        ApiRequest::CancelAll
            | ApiRequest::FlattenAll { .. }
            | ApiRequest::FlattenForce
            | ApiRequest::Flatten { .. }
            | ApiRequest::ClosePosition { .. }
            | ApiRequest::ChaseClose(_)
            | ApiRequest::PositionsBulk(_)
            | ApiRequest::AlertRemove { .. }
            | ApiRequest::CancelOrder { .. }
            | ApiRequest::OneClickCancelLevel { .. }
            | ApiRequest::ChaseCancel { .. }
            | ApiRequest::TwapCancel { .. }
            | ApiRequest::CancelMarket { .. }
            | ApiRequest::LadderPull { .. }
            | ApiRequest::LadderCancel { .. }
            | ApiRequest::CancelLast { .. }
            | ApiRequest::IcebergCancel { .. }
            | ApiRequest::EntryCancel { .. }
            | ApiRequest::PairClose { .. }
            | ApiRequest::ChaseExit(_)
    ) || matches!(request, ApiRequest::MarketOrder(order) if order.reduce_only)
}
/// Answer of a desk request without the browser session.
const NOT_SIGNED_IN: &str =
    "not signed in: start KERF again (or run `kerf attach`), it opens the desk signed in (scripts use /api/ext/v1)";

pub fn router(state: Shared) -> Router {
    let routes = Router::new()
        .route("/ws", get(ws_upgrade))
        .route("/api/health", get(health))
        .route("/api/quit", post(quit))
        .route("/api/window/show", post(window_show))
        .route("/api/layouts", get(layouts_list))
        .route("/api/layouts/save", post(layouts_save))
        .route("/api/layouts/remove", post(layouts_remove))
        .route("/api/layouts/rename", post(layouts_rename))
        .route("/api/prefs", get(prefs_get).post(prefs_save))
        .route("/api/window/browser", post(window_browser))
        .route("/api/window/notifications", post(window_notifications))
        .route(
            "/api/window/notifications/test",
            post(window_notifications_test),
        )
        .route("/api/oneclick/arm", post(oneclick_arm))
        .route("/api/oneclick/order", post(oneclick_order))
        .route("/api/oneclick/cancel-level", post(oneclick_cancel_level))
        .route("/api/accounts/save", post(accounts_save))
        .route("/api/accounts/select", post(accounts_select))
        .route("/api/accounts/remove", post(accounts_remove))
        .route("/api/accounts/overview", post(accounts_overview))
        .route("/api/accounts/discover", post(accounts_discover))
        .route("/api/desks", get(desks_api::desks_list))
        .route("/api/desks/start", post(desks_api::desks_start))
        .route("/api/desks/stop", post(desks_api::desks_stop))
        .route("/api/copy", get(desks_api::copy_get))
        .route("/api/copy/config", post(desks_api::copy_save))
        .route("/api/copy/start", post(desks_api::copy_start))
        .route("/api/copy/stop", post(desks_api::copy_stop))
        .route(
            "/api/copy/followers/add",
            post(desks_api::copy_follower_add),
        )
        .route("/api/copy/preview", post(desks_api::copy_preview))
        .route("/api/copy/flatten-all", post(desks_api::copy_flatten_all))
        .route("/api/copy/align", post(desks_api::copy_align))
        .route("/api/script/run", post(script_api::script_run))
        .route("/api/script/backtest", post(script_api::script_backtest))
        .route("/api/script/library", get(script_api::script_library))
        .route("/api/script/bars", post(script_api::script_bars))
        .route("/api/scripts", get(script_api::scripts_list))
        .route("/api/scripts/save", post(script_api::scripts_save))
        .route("/api/scripts/remove", post(script_api::scripts_remove))
        .route("/api/script/strategies", get(script_api::strategies_list))
        .route(
            "/api/script/strategy/start",
            post(script_api::strategy_start),
        )
        .route("/api/script/strategy/stop", post(script_api::strategy_stop))
        .route("/api/select", post(select))
        .route("/api/xray", get(xray_view))
        .route("/api/xray/config", post(xray_config))
        .route("/api/xray/watch", post(xray_watch))
        .route("/api/xray/dossier", post(xray_dossier))
        .route("/api/xray/alert-next", post(xray_alert_next))
        .route("/api/top-traders", get(top_traders_api::view_get))
        .route("/api/top-traders/config", post(top_traders_api::config_set))
        .route(
            "/api/top-traders/switch",
            get(top_traders_api::switch_get).post(top_traders_api::switch_set),
        )
        .route("/api/positions/chase-exit", post(position_chase_exit))
        .route("/api/order/market", post(order_market))
        .route("/api/order/limit", post(order_limit))
        .route("/api/orders/cancel-last", post(order_cancel_last))
        .route("/api/tilt", get(tilt_view))
        .route("/api/tilt/config", post(tilt_config))
        .route("/api/rules", get(rules_view))
        .route("/api/rules/save", post(rules_save))
        .route("/api/rules/remove", post(rules_remove))
        .route("/api/rules/pause", post(rules_pause))
        .route("/api/rules/enable", post(rules_enable))
        .route(
            "/api/crash-mode",
            get(crash_api::mode_get).post(crash_api::mode_set),
        )
        .route("/api/news/test", post(news_test))
        .route("/api/keep-awake", post(keep_awake))
        .route(
            "/api/import",
            get(imports_list)
                .post(import_file)
                .layer(axum::extract::DefaultBodyLimit::max(
                    crate::import::MAX_IMPORT_BYTES + 1,
                )),
        )
        .route("/api/import/remove", post(import_remove))
        .route("/api/chase/start", post(chase_start))
        .route("/api/chase/cancel", post(chase_cancel))
        .route("/api/chase/take", post(chase_take))
        .route("/api/ladder/preview", post(ladder_preview))
        .route("/api/ladder/start", post(ladder_start))
        .route("/api/ladder/pull", post(ladder_pull))
        .route("/api/ladder/cancel", post(ladder_cancel))
        .route("/api/ladder/move", post(ladder_move))
        .route("/api/order/plan", post(order_plan))
        .route("/api/iceberg/start", post(iceberg_start))
        .route("/api/iceberg/cancel", post(iceberg_cancel))
        .route("/api/positions/reverse", post(position_reverse))
        .route("/api/positions/chase-close", post(position_chase_close))
        .route("/api/entry/start", post(entry_start))
        .route("/api/entry/preview", post(entry_preview))
        .route("/api/entry/cancel", post(entry_cancel))
        .route("/api/entry/move", post(entry_move))
        .route("/api/radar/view", post(radar_view))
        .route("/api/pairs/watch", post(pair_watch))
        .route("/api/risk", post(risk))
        .route("/api/cancel-all", post(cancel_all))
        .route("/api/flatten-all", post(flatten_all))
        .route(
            "/api/flatten/config",
            get(flatten_config_get).post(flatten_config_set),
        )
        .route("/api/flatten/force", post(flatten_force))
        .route("/api/pairs/start", post(pair_start))
        .route("/api/pairs/stats", post(pair_stats))
        .route("/api/positions/bulk", post(positions_bulk))
        .route("/api/positions/stress", post(positions_stress))
        .route("/api/record/status", get(record_api::status))
        .route("/api/record/size", post(record_api::set_size))
        .route("/api/alerts", post(alert_add))
        .route("/api/alerts/remove", post(alert_remove))
        .route("/api/record/trades", get(record_trades))
        .route("/api/record/books", get(record_books))
        .route("/api/record/flow", get(record_flow))
        .route("/api/record/oi-profile", get(record_oi_profile))
        .route("/api/l2/status", get(l2_api::status))
        .route("/api/l2/recordings", get(l2_api::recordings))
        .route("/api/l2/record/start", post(l2_api::start))
        .route("/api/l2/record/stop", post(l2_api::stop))
        .route("/api/l2/recordings/delete", post(l2_api::delete))
        .route("/api/l2/open-folder", post(l2_api::open_folder))
        .route("/api/l2/replay/start", post(l2_api::replay_start))
        .route("/api/l2/replay", get(l2_api::replay_get))
        .route("/api/l2/replay/cancel", post(l2_api::replay_cancel))
        .route("/api/basket", post(basket))
        .route("/api/pairs/close", post(pair_close))
        .route("/api/carry/preview", post(carry_preview))
        .route("/api/dms", post(dms_enable))
        .route("/api/impact", post(impact))
        .route("/api/cost/estimate", post(cost_api::estimate))
        .route("/api/cost/fill", get(cost_api::fill))
        .route("/api/cost/receipt", get(cost_api::receipt))
        .route("/api/cost/accuracy", get(cost_api::accuracy))
        .route("/api/cost/today", get(cost_api::today))
        .route("/api/priority", get(priority))
        .route("/api/queue/fit", get(queue_fit))
        .route("/api/priority/allow", post(priority_allow))
        .route("/api/ticket/open", post(cost_api::ticket_open))
        .route("/api/guard/oracle-stop", post(guard_oracle_stop))
        .route("/api/guard/config", post(guard_config))
        .route("/api/guard/profile", post(guard_profile))
        .route("/api/guard/weekend", post(guard_weekend))
        .route("/api/guard/watch", post(guard_watch))
        .route("/api/guard/drill", post(guard_drill))
        .route("/api/orders/cancel", post(order_cancel))
        .route("/api/positions/flatten", post(flatten))
        .route("/api/positions/close", post(position_close))
        .route("/api/positions/stop", post(position_stop))
        .route("/api/dismiss", post(dismiss))
        .route("/api/ui/takeover", post(ui_takeover))
        .route("/api/ui/sessions", get(ui_sessions_view))
        .route("/api/session", post(session))
        .route("/api/live/unlock", post(live_unlock))
        .route("/api/live/lock", post(live_lock))
        .route("/api/accounts/preview", post(accounts_preview))
        .route(
            "/api/reference-feeds",
            get(reference_api::feeds_get).post(reference_api::feeds_set),
        )
        .route(
            "/api/read-endpoints",
            get(read_endpoints_api::list).post(read_endpoints_api::save),
        )
        .route("/api/read-endpoints/test", post(read_endpoints_api::test))
        .route("/api/fee-tier", get(fee_tier))
        .route("/api/referral/apply", post(referral_apply))
        .route("/api/config/open-folder", post(config_open_folder))
        .route("/api/onboarding/account", post(onboarding_account))
        .route("/api/onboarding/agent", post(onboarding_agent))
        .route("/api/onboarding/typed-data", post(onboarding_typed_data))
        .route("/api/onboarding/submit", post(onboarding_submit))
        .route("/api/onboarding/check", post(onboarding_check))
        .route("/api/markets/refresh", post(markets_refresh))
        .route(
            "/api/onboarding/connect-link",
            post(onboarding_connect_link),
        )
        .route("/connect-wallet", get(connect_wallet))
        .route("/api/diagnostics", post(diagnostics))
        .route("/api/drill/reconnect", post(drill_reconnect))
        .route("/api/session.csv", get(session_csv))
        .route("/api/leverage", post(leverage))
        .route(
            "/api/positions/breakeven",
            get(breakeven_preview).post(breakeven),
        )
        .route("/api/fills/history", get(fills_history))
        .route("/api/exec-log", get(exec_log))
        .route("/api/demo", post(paper_demo))
        .route("/api/candles/watch", post(candles_watch))
        .route("/api/twap/start", post(twap_start))
        .route("/api/twap/preview", post(twap_preview))
        .route("/api/twap/cancel", post(twap_cancel))
        .route("/api/venues", post(venues))
        .route("/api/positions/protect", post(position_protect))
        .route("/api/size-pct", post(size_pct))
        .route("/api/cancel-market", post(cancel_market))
        .route("/api/orders/move", post(order_move))
        .route("/api/journal", get(journal_summary))
        .route("/api/journal.csv", get(journal_csv))
        .route("/api/analytics", get(analytics))
        .route("/api/analytics/tca", get(tca_api::tca))
        .route("/api/analytics/leaks", get(tca_api::leaks))
        .route("/api/analytics/leaks.csv", get(tca_api::leaks_csv))
        .route("/api/analytics.csv", get(analytics_csv))
        .route("/api/proposals", get(proposals_api::view))
        .route("/api/proposals/settings", post(proposals_api::settings))
        .route("/api/proposals/scorecard", get(proposals_api::scorecard))
        .route("/api/proposals/:id/confirm", post(proposals_api::confirm))
        .route("/api/proposals/:id/reject", post(proposals_api::reject))
        .route("/api/look-proposals/:id", get(proposals_api::look_read))
        .route(
            "/api/look-proposals/:id/apply",
            post(proposals_api::look_apply),
        )
        .route(
            "/api/look-proposals/:id/undo",
            post(proposals_api::look_undo),
        )
        .route(
            "/api/theme",
            get(theme_api::view)
                .post(theme_api::save)
                .delete(theme_api::reset)
                .layer(theme_api::body_limit()),
        )
        .route("/api/theme/background", get(theme_api::background))
        .route("/api/theme/file", get(theme_api::file))
        .merge(crate::ext_api::ui_router())
        .merge(crate::ext_api::hook_router())
        .merge(crate::mcp::router())
        .merge(crate::mcp::ui_router())
        .merge(crate::remote_desk::ui_router())
        .merge(crate::ext_api::router(state.clone()))
        .merge(crate::hl_compat::router(state.clone()))
        .merge(crate::hl_compat::ui_router());
    // Another builder address: developer builds only. A release build has no such route.
    #[cfg(any(debug_assertions, feature = "dev-custom-builder"))]
    let routes = routes.route("/api/onboarding/builder", post(onboarding_builder));
    // Layers run outside in: the local-only check first, then the browser session, the page that controls, and
    // last the key of an entry (a request that was refused before it is no request of a key).
    routes
        .fallback(static_asset)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            crate::request_key::once,
        ))
        .layer(middleware::from_fn_with_state(state.clone(), ui_controller))
        .layer(middleware::from_fn_with_state(state.clone(), ui_session))
        .layer(middleware::from_fn_with_state(state.clone(), local_only))
        .with_state(state)
}

/// The Vite dev server (`npm run dev`), accepted as an origin by developer builds only.
const DEV_UI_PORT: u16 = 5173;

/// `host` or `host:port` (`[v6]`, `[v6]:port`) with an all-digit port: `(host, port)`.
fn split_authority(authority: &str) -> Option<(&str, Option<u16>)> {
    let (host, port) = if authority.starts_with('[') {
        let end = authority.find(']')?;
        let (host, rest) = authority.split_at(end + 1);
        if rest.is_empty() {
            (host, None)
        } else {
            (host, Some(rest.strip_prefix(':')?))
        }
    } else {
        match authority.rsplit_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (authority, None),
        }
    };
    let port = match port {
        None => None,
        Some(digits)
            if !digits.is_empty()
                && digits.len() <= 5
                && digits.bytes().all(|b| b.is_ascii_digit()) =>
        {
            Some(digits.parse::<u16>().ok()?)
        }
        Some(_) => return None,
    };
    Some((host, port))
}

fn is_loopback_name(host: &str) -> bool {
    ["127.0.0.1", "localhost", "[::1]"]
        .iter()
        .any(|name| host.eq_ignore_ascii_case(name))
}

/// A `Host` naming this machine: 127.0.0.1, localhost or [::1], with a numeric port or none.
fn is_local_host(authority: &str) -> bool {
    split_authority(authority).is_some_and(|(host, _)| is_loopback_name(host))
}

/// The desk's own page: `http://` + a loopback name + exactly the port the desk listens on (and the
/// Vite dev server's in developer builds). A page of any other local web server is another origin,
/// and so is `null` (sandboxed pages, files).
fn is_desk_origin(origin: &str, port: u16) -> bool {
    let Some((host, origin_port)) = origin.strip_prefix("http://").and_then(split_authority) else {
        return false;
    };
    let origin_port = origin_port.unwrap_or(80);
    is_loopback_name(host)
        && (origin_port == port || (cfg!(debug_assertions) && origin_port == DEV_UI_PORT))
}

async fn local_only(State(state): State<Shared>, request: Request, next: Next) -> Response {
    // Evaluated in its own scope so no borrow of the request is held across the awaits below.
    let allowed = {
        let headers = request.headers();
        // HTTP/1.1 always sends Host; HTTP/2 and absolute-form requests carry it in the URI. A
        // missing, unreadable or repeated value is refused, never waved through.
        let host = match headers.get(HOST) {
            Some(value) => value.to_str().ok().map(str::to_string),
            None => request
                .uri()
                .authority()
                .map(|authority| authority.as_str().to_string()),
        };
        let host_ok =
            headers.get_all(HOST).iter().count() <= 1 && host.as_deref().is_some_and(is_local_host);
        let origin_ok = headers.get_all(ORIGIN).iter().count() <= 1
            && headers.get(ORIGIN).is_none_or(|value| {
                value
                    .to_str()
                    .is_ok_and(|origin| is_desk_origin(origin, state.addr.port()))
            });
        host_ok && origin_ok
    };
    if !allowed {
        drop(crate::ext_api::drain_small_body(request).await);
        return (StatusCode::FORBIDDEN, "KERF only accepts local requests").into_response();
    }
    next.run(request).await
}

/// What only the signed-in browser may use: every desk endpoint and the UI's WebSocket. Not
/// `/api/health` (a second launch asks it whether KERF runs), not the automation API, which has
/// its own bearer tokens, and not the webhook, whose requests are signed.
fn needs_session(path: &str) -> bool {
    !path.starts_with("/hl/")
        && (path == "/ws"
            || (path.starts_with("/api/")
                && path != "/api/health"
                && !path.starts_with("/api/ext/v1/")
                && !path.starts_with("/api/hook/v1/")))
}

async fn ui_session(State(state): State<Shared>, request: Request, next: Next) -> Response {
    if needs_session(request.uri().path()) && !state.session.accepts(request.headers()) {
        drop(crate::ext_api::drain_small_body(request).await);
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": NOT_SIGNED_IN })),
        )
            .into_response();
    }
    next.run(request).await
}

/// The controller check (inside the session check): a page that is view-only is refused what
/// starts trading, with HTTP 409 and words the page shows.
async fn ui_controller(State(state): State<Shared>, request: Request, next: Next) -> Response {
    let refused = request.method() != axum::http::Method::GET
        && CONTROLLER_ONLY.contains(&request.uri().path())
        && request
            .headers()
            .get(CONNECTION_HEADER)
            .and_then(|value| value.to_str().ok())
            .and_then(|text| text.trim().parse::<u64>().ok())
            .is_some_and(|connection| state.ui_sessions.is_view_only(connection));
    if refused {
        drop(crate::ext_api::drain_small_body(request).await);
        return (
            StatusCode::CONFLICT,
            Json(json!({ "ok": false, "error": format!("{VIEW_ONLY}: another KERF window controls this desk. Press Take Control Here first (cancels and closes always work)") })),
        )
            .into_response();
    }
    next.run(request).await
}

#[derive(Deserialize)]
struct TakeoverBody {
    connection: u64,
}

async fn ui_takeover(State(state): State<Shared>, Json(body): Json<TakeoverBody>) -> Response {
    let result = state.ui_sessions.take_over(body.connection);
    if let Ok(frame) = &result {
        let _ = state.ui.send(frame.to_string().into());
    }
    reply(result)
}

async fn ui_sessions_view(State(state): State<Shared>) -> Response {
    reply(Ok(state.ui_sessions.view()))
}

fn reply(result: Result<Value, String>) -> Response {
    match result {
        Ok(data) => Json(json!({ "ok": true, "data": data })).into_response(),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": error })),
        )
            .into_response(),
    }
}

// What the desk's own door takes on the routes that act on money (`crate::strict`): a name that is not known is refused, and so
// is a request that would take something off by what it leaves out. A cancel or a flatten whose every field is needed is not
// here: nothing it leaves out can widen it, and a refusal would only keep the order or the position.
asked! {
    CancelLastBody,
    RuleBody { "rule": hl_engines::rules::Rule },
    LeverageBody,
    EntryMoveBody,
    PairCloseBody,
    MoveBody,
    CloseBody,
    OneClickBody,
    ChaseParams ["size", "usd"] {
        "exchange_stop": BracketConfig,
        "toxicity": hl_engines::maker_chase::ToxicityConfig,
    },
    PairParams { "funding_guard": hl_engines::pairs_engine::FundingGuardConfig },
    LadderParams { "exchange_stop": BracketConfig },
    TwapParams ["size", "usd"] {
        "exchange_stop": BracketConfig,
        "adaptive": hl_engines::passive_twap::AdaptiveSlice,
    },
    core::EntryParams ["size", "usd", "risk_usd"] {
        "exchange_stop": BracketConfig,
        "protect": hl_engines::position_protector::ProtectConfig,
    },
    crate::core::IcebergParams,
    crate::core::LadderMoveParams,
    crate::core::MarketOrderParams ["size", "usd"],
    crate::core::LimitOrderParams ["size", "usd"],
    crate::core::ReverseParams,
    crate::core::ChaseCloseParams,
    crate::core::ChaseExitParams,
    crate::core::BulkParams,
    crate::core::BasketParams { "legs": crate::core::BasketLeg },
    crate::core::BasketLeg,
}

impl Asked for PositionStopBody {
    fn keys() -> Vec<&'static str> {
        let mut keys = vec!["coin", "cover"];
        keys.extend(strict::fields_of::<BracketConfig>());
        keys
    }
    fn parts() -> Vec<strict::Part> {
        vec![("tp_ladder", strict::check::<hl_engines::tp_ladder::TpRung>)]
    }
}

impl Asked for ProtectBody {
    fn parts() -> Vec<strict::Part> {
        vec![(
            "protect",
            strict::check::<hl_engines::position_protector::ProtectConfig>,
        )]
    }
    fn must(sent: &serde_json::Map<String, Value>) -> Result<(), String> {
        let how = "Send the protection, or \"protect\": null to take it off";
        strict::named(sent, "protect", how)
    }
}

impl Asked for crate::core::OrderPlanParams {
    fn keys() -> Vec<&'static str> {
        vec![
            "coin",
            "is_buy",
            "mode",
            "value",
            "entry_px",
            "stop_px",
            "tp_px",
            "maker",
            "slippage_bps",
            "leverage",
        ]
    }
}

impl Asked for OracleStopBody {
    fn must(sent: &serde_json::Map<String, Value>) -> Result<(), String> {
        let how = "Send its price, or \"stop_px\": null to take the oracle stop off";
        strict::named(sent, "stop_px", how)
    }
}

impl Asked for hl_engines::tilt::TiltConfig {
    fn must(sent: &serde_json::Map<String, Value>) -> Result<(), String> {
        strict::whole::<Self>(sent, &[])
    }
}

impl Asked for GuardConfig {
    /// the weekend mode and its window have a request of their own and are not taken from here
    fn must(sent: &serde_json::Map<String, Value>) -> Result<(), String> {
        strict::whole::<Self>(sent, &["weekend_mode", "weekend_start", "weekend_end"])
    }
}

async fn ask(state: &Shared, request: ApiRequest) -> Response {
    // After QUIT ENGINE or Ctrl+C nothing new reaches the engines (StopAll must be the last word),
    // except cancels and closes.
    if state.stopping.load(Ordering::SeqCst) && !reduces_risk(&request) {
        return reply(Err(STOPPING.into()));
    }
    reply(state.core.read().await.request(request).await)
}

/// What still runs on `core` and would end up on the wrong account / network if we switched now.
/// A script strategy counts: it would go on by itself in the other mode or on the other account.
async fn blockers_of(state: &Shared, core: &CoreHandle) -> Result<(), String> {
    let active = ask_held(core, ApiRequest::ActiveCount).await?;
    let mut blockers = blocker_list(&active);
    blockers.extend(crate::script_runner::running(&state.strategies).await);
    if blockers.is_empty() {
        Ok(())
    } else {
        Err(engines_first(&blockers))
    }
}

/// What an `ActiveCount` answer says the desk still has to do.
fn blocker_list(active: &Value) -> Vec<String> {
    let list = active["blockers"].as_array().into_iter().flatten();
    list.filter_map(|b| b.as_str().map(String::from)).collect()
}

fn engines_first(blockers: &[String]) -> String {
    format!(
        "{STOP_ENGINES_FIRST}, network or mode: {}.",
        blockers.join(", ")
    )
}

/// How long a switch waits for a word of the desk it holds, and for one that is asked of Hyperliquid.
const HELD_WAIT: std::time::Duration = std::time::Duration::from_secs(3);
const READINESS_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

/// A question to the desk on screen while a switch holds it: nobody else reaches that desk meanwhile, so the answer has
/// a deadline.
async fn ask_held(core: &CoreHandle, request: ApiRequest) -> Result<Value, String> {
    let answer = tokio::time::timeout(HELD_WAIT, core.request(request)).await;
    answer.unwrap_or_else(|_| {
        Err(format!(
            "the desk on screen did not answer within {} s: try again in a moment",
            HELD_WAIT.as_secs()
        ))
    })
}

/// The desk's word on LIVE, which it may have to ask Hyperliquid for (`None`: it did not come).
async fn readiness(core: &CoreHandle) -> Option<Value> {
    let asked = core.request(ApiRequest::LiveReadiness);
    tokio::time::timeout(READINESS_WAIT, asked).await.ok()?.ok()
}

/// How every refusal to switch under running engines begins: nothing may be left without its
/// engine on the account it was started for.
pub(crate) const STOP_ENGINES_FIRST: &str = "Stop active engines before switching account";

/// What a request says when the page and the engine disagree about the network.
const NETWORK_MISMATCH: &str = "network mismatch:";

/// The network the page shows against the engine's. A page left open across a restart (or a
/// second tab) can show one network while the engine runs the other; an approval or a switch to
/// LIVE confirmed on that page must not land on the network the user was not looking at.
fn same_network(shown: Option<Network>, engine: Network, what: &str) -> Result<(), String> {
    match shown {
        Some(shown) if shown == engine => Ok(()),
        Some(shown) => Err(format!(
            "{NETWORK_MISMATCH} this page shows {} but the engine runs on {} - reload the desk before {what}",
            shown.to_string().to_uppercase(),
            engine.to_string().to_uppercase()
        )),
        None => Err(format!("{NETWORK_MISMATCH} the page did not say which network it shows - reload the desk before {what}")),
    }
}

/// The account the desk trades on `network`, as the config names it.
fn active_account(state: &Shared, network: Network, what: &str) -> Result<String, String> {
    Ok(state
        .cfg
        .read()
        .map_err(|_| "config lock poisoned")?
        .account_address(network)
        .ok_or_else(|| format!("no account is set: bind an account before {what}"))?
        .to_hex())
}

/// The account the page shows is the one the desk trades.
fn same_account(shown: Option<&str>, active: &str, what: &str) -> Result<(), String> {
    match shown.map(|shown| Address::from_hex(shown.trim()).map(|address| address.to_hex())) {
        Some(Ok(shown)) if shown == active => Ok(()),
        Some(Ok(shown)) => Err(format!(
            "account mismatch: this page shows {shown} but the desk trades {active} - reload the desk before {what}"
        )),
        _ => Err(format!(
            "account mismatch: the page did not say which account it shows - reload the desk before {what}"
        )),
    }
}

/// The core, locked for a switch once nothing blocks it (`blockers_of`) and the shutdown has not
/// begun. A switch takes it before it writes anything and holds it until the new core runs: a task
/// started in between would be dropped with the old core, its orders left behind, and the files
/// would already name an account the desk never reached.
async fn lock_idle_core(state: &Shared) -> Result<desks_api::HeldCore<'_>, String> {
    let slot = desks_api::hold_core(state).await?;
    state.board.calm()?;
    desks_api::screen_out_of_copy(state).await?;
    blockers_of(state, &slot).await?;
    // QUIT ENGINE while the switch waited for the core
    if state.stopping.load(Ordering::SeqCst) {
        return Err(STOPPING.into());
    }
    Ok(slot)
}

/// Replaces the locked core with a new one started from the config as it is now. A new core that
/// cannot start leaves the old one the desk's, talking again, after `undo` put back what the
/// switch saved. `remember`: a switch made in the header - the network is saved for the next start
/// while the core is still locked, so two switches at once cannot leave the file on another
/// network than the desk.
async fn swap_core(
    state: &Shared,
    slot: &mut CoreHandle,
    network: Network,
    mode: ExecMode,
    remember: bool,
    undo: impl FnOnce(),
) -> Result<Value, String> {
    swap_core_as(state, slot, network, mode, remember, true, undo).await
}

/// `ask`: whether the answer waits for Hyperliquid's word on the agent ([`note_live_readiness`]). A key made a moment ago
/// is approved by nobody yet: nothing is asked for it, and the wallet's turn comes at once.
async fn swap_core_as(
    state: &Shared,
    slot: &mut CoreHandle,
    network: Network,
    mode: ExecMode,
    remember: bool,
    ask: bool,
    undo: impl FnOnce(),
) -> Result<Value, String> {
    let cfg = state
        .cfg
        .read()
        .map_err(|_| "config lock poisoned")?
        .clone();
    // The old core says nothing more to the browser: a state it pushed after the new core's first
    // one would show the account before the switch again, and replay its alerts with their sounds.
    let _ = ask_held(slot, ApiRequest::MuteUi(true)).await;
    let account = cfg.account_address(network).map(|a| a.to_hex());
    let fresh = match (state.spawn_core)(cfg, network, mode, state.ui.clone(), state.ext.link()) {
        Ok(fresh) => fresh,
        Err(error) => {
            undo();
            let _ = ask_held(slot, ApiRequest::MuteUi(false)).await;
            return Err(error);
        }
    };
    let mut summary = json!({ "network": fresh.network, "exec_mode": fresh.exec_mode, "live_blockers": fresh.live_blockers });
    crate::core::add_mode(&mut summary, fresh.mode_view());
    if ask {
        note_live_readiness(&fresh, &mut summary).await;
    }
    let account = account.unwrap_or_default();
    let mut old = match state.board.bring(slot, fresh, &account, true) {
        Ok(old) => old,
        // an emergency button was pressed meanwhile: it is at work on the desk that would end here
        Err(mut fresh) => {
            undo();
            let _ = ask_held(slot, ApiRequest::MuteUi(false)).await;
            fresh.shutdown().await;
            return Err(desks_api::PRESS_AT_WORK.into());
        }
    };
    if remember {
        let (remembered, saved) = remember_network(state, slot, network).await;
        summary["network_saved"] = json!(remembered);
        if let Err(error) = saved {
            tracing::warn!("the network choice could not be saved: {error}");
            summary["save_error"] = json!(format!("the desk is on {network} now, but the choice could not be saved for the next start: {error}"));
        }
    }
    old.shutdown().await;
    Ok(summary)
}

/// The mode fields of a switch's answer as the new core says them once Hyperliquid has been
/// asked about its agent (`ApiRequest::LiveReadiness`, `core_v122.rs`): what the start found from
/// this machine alone said `live_ready: true` for an account whose agent is not approved. A core
/// with no account, no agent key or no exchange answers at once; an answer that did not come
/// leaves the start's words. Only the agent's line is taken from the core: the mode itself and
/// every other blocker are the start's, which the answer already holds.
pub(crate) async fn note_live_readiness(core: &CoreHandle, summary: &mut Value) {
    let Some(known) = readiness(core).await else {
        return;
    };
    let not_approved = known["live_blockers"].as_array().is_some_and(|list| {
        list.iter()
            .any(|blocker| blocker == crate::core::AGENT_NOT_APPROVED)
    });
    if !not_approved {
        return;
    }
    for key in ["mode_reason", "live_ready", "live_blockers"] {
        summary[key] = known[key].clone();
    }
}

/// Before a switch to LIVE: `Err` with the reason when Hyperliquid says the agent wallet is not
/// approved for the account (asked now unless the desk already knows the agent is approved). The
/// words are those of `live_blockers`, which the page files under Setup's step 2. A read that
/// did not answer refuses nothing: the exchange judges the first order, as before 1.2.2.
pub(crate) async fn agent_allows_live(core: &CoreHandle) -> Result<(), String> {
    let Some(known) = readiness(core).await else {
        return Ok(());
    };
    let refused = known["live_blockers"].as_array().is_some_and(|list| {
        list.iter()
            .any(|blocker| blocker == crate::core::AGENT_NOT_APPROVED)
    });
    if refused {
        Err(format!(
            "LIVE is not possible yet: {}",
            crate::core::AGENT_NOT_APPROVED
        ))
    } else {
        Ok(())
    }
}

/// A switch of network or mode (see `swap_core`).
async fn restart_remembering(
    state: &Shared,
    network: Network,
    mode: ExecMode,
    remember: bool,
) -> Result<Value, String> {
    let mut slot = lock_idle_core(state).await?;
    swap_core(state, &mut slot, network, mode, remember, || {}).await
}

/// Applies `edit` to the desk's config and saves it (kerf.toml is replaced atomically): both
/// change, or neither does. Answers the config as it was.
fn edit_config(
    state: &Shared,
    edit: impl FnOnce(&mut Config) -> anyhow::Result<()>,
) -> Result<Config, String> {
    let mut cfg = state.cfg.write().map_err(|_| "config lock poisoned")?;
    let mut next = cfg.clone();
    edit(&mut next).map_err(|e| format!("{e:#}"))?;
    next.save().map_err(|e| format!("{e:#}"))?;
    Ok(std::mem::replace(&mut *cfg, next))
}

/// After a switch whose new core could not start: the part of the config it changed goes back,
/// in kerf.toml too, so the file names what the desk still trades.
fn put_back(state: &Shared, restore: impl FnOnce(&mut Config)) {
    let Ok(mut cfg) = state.cfg.write() else {
        return;
    };
    restore(&mut cfg);
    if let Err(error) = cfg.save() {
        tracing::warn!("kerf.toml could not be put back after a switch that failed: {error:#}");
    }
}

/// The new core for the account just saved (`before`: the config before that), on the locked
/// core's network and in PAPER: LIVE was confirmed for the account before.
async fn swap_account(
    state: &Shared,
    slot: &mut CoreHandle,
    before: Config,
) -> Result<Value, String> {
    swap_account_as(state, slot, before, ExecMode::Paper).await
}

/// The same, in the mode asked for: LIVE only when the caller named the network it means
/// (`onboarding_account` with `go_live`). A core that cannot trade live comes up in PAPER and
/// the answer says why.
async fn swap_account_as(
    state: &Shared,
    slot: &mut CoreHandle,
    before: Config,
    mode: ExecMode,
) -> Result<Value, String> {
    let network = slot.network;
    let section = before.account(network).clone();
    let undo = || put_back(state, |cfg| *cfg.account_mut(network) = section);
    // the account may have a desk at work in the background: one desk an account
    let account = active_account(state, network, "a switch").unwrap_or_default();
    match desks_api::bring_back(state, slot, &account).await {
        None => {}
        Some(Err(error)) => {
            undo();
            return Err(error);
        }
        Some(Ok(mut summary)) => {
            note_live_readiness(slot, &mut summary).await;
            if mode == ExecMode::Live && slot.exec_mode != ExecMode::Live {
                summary["mode_reason"] = json!("the desk of this account was at work in the background and came back as it was, in PAPER: switch it to LIVE here");
            }
            return Ok(summary);
        }
    }
    let mut summary = swap_core(state, slot, network, mode, false, undo).await?;
    // PAPER with nothing in the way: say that it is the account switch, not a fault
    if summary["mode"] == "paper" && summary["live_ready"] == true {
        summary["mode_reason"] = json!(format!(
            "an account that was just bound or switched always comes up in PAPER: LIVE is confirmed for one account at a time. \
             The LIVE switch (POST /api/session with exec_mode \"live\", expect_network \"{network}\" and expect_account, the account's \
             address) goes LIVE without a restart"
        ));
    }
    Ok(summary)
}

/// `/ws?page=1`: the socket of a desk page itself. A page's further sockets (one per extra chart)
/// and the pop-out windows connect without it and are not pages of their own.
#[derive(Deserialize, Default)]
struct WsQuery {
    #[serde(default)]
    page: Option<String>,
}

async fn ws_upgrade(
    State(state): State<Shared>,
    axum::extract::Query(query): axum::extract::Query<WsQuery>,
    upgrade: WebSocketUpgrade,
) -> Response {
    let is_page = query.page.is_some();
    // The page never sends anything on this socket: a large message is refused, not buffered.
    let limit = crate::ext_api::MAX_CLIENT_MESSAGE;
    upgrade
        .max_message_size(limit)
        .max_frame_size(limit)
        .on_upgrade(move |socket| ws_session(state, socket, is_page))
}

/// Numbers the desk connections: a tab's candle chart is its own, and goes when the tab closes.
static NEXT_CONNECTION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

async fn ws_session(state: Shared, mut socket: WebSocket, is_page: bool) {
    let mut feed = state.ui.subscribe();
    // this tab's number first: its chart requests carry it
    let connection = NEXT_CONNECTION.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    if !crate::ext_api::send(
        &mut socket,
        Message::Text(json!({ "t": "connection", "id": connection }).to_string()),
    )
    .await
    {
        return;
    }
    // every page learns how many there are now, and which one controls the desk
    if is_page {
        let sessions = state.ui_sessions.opened(connection);
        let _ = state.ui.send(sessions.to_string().into());
    }
    // Ask the core to resend the static payloads (hello, markets) for this new client.
    let _ = state.core.read().await.request(ApiRequest::Resync).await;
    loop {
        tokio::select! {
            message = feed.recv() => match message {
                Ok(text) => {
                    // A tab that takes nothing for 10 s is dropped (it reconnects when it can).
                    if !crate::ext_api::send(&mut socket, Message::Text(text.to_string())).await {
                        break;
                    }
                }
                // A slow tab must not keep a stale view: what it missed may include one-off
                // payloads (hello, markets, a chart's history) that no later frame repeats.
                // Disconnect it; the page reconnects a second later and gets a fresh snapshot.
                Err(RecvError::Lagged(skipped)) => {
                    tracing::debug!("a browser fell {skipped} messages behind: disconnected to resync");
                    let reason = "fell behind the desk's feed: reconnect for a fresh snapshot";
                    let frame = axum::extract::ws::CloseFrame { code: CLOSE_LAGGED, reason: reason.into() };
                    let _ = crate::ext_api::send(&mut socket, Message::Close(Some(frame))).await;
                    break;
                }
                Err(RecvError::Closed) => break,
            },
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
        }
    }
    if is_page {
        let sessions = state.ui_sessions.closed(connection);
        let _ = state.ui.send(sessions.to_string().into());
    }
    // the tab closed or was dropped: its chart is let go (a core started since never knew it)
    let _ = state
        .core
        .read()
        .await
        .request(ApiRequest::CandleSessionEnd(connection))
        .await;
}

#[derive(Deserialize)]
struct CoinBody {
    coin: String,
}

#[derive(Deserialize)]
struct IdBody {
    id: u32,
}

#[derive(Deserialize)]
struct WatchBody {
    coin: String,
    on: bool,
}

#[derive(Deserialize)]
struct OrderBody {
    coin: String,
    oid: u64,
}

async fn select(State(state): State<Shared>, Json(body): Json<CoinBody>) -> Response {
    ask(&state, ApiRequest::Select { coin: body.coin }).await
}

/// X-Ray of the selected market (what `{"t": "xray"}` pushes).
async fn xray_view(State(state): State<Shared>) -> Response {
    ask(&state, ApiRequest::XrayView).await
}

async fn xray_config(
    State(state): State<Shared>,
    Json(body): Json<hl_engines::xray::XrayConfig>,
) -> Response {
    ask(&state, ApiRequest::XrayConfig(body)).await
}

/// The dossier of an account clicked in X-Ray (answered at once from memory when fresh; else the
/// reads start and the result follows as a `dossier` push).
async fn xray_dossier(
    State(state): State<Shared>,
    Json(body): Json<crate::core::DossierParams>,
) -> Response {
    ask(&state, ApiRequest::XrayDossier(body)).await
}

async fn xray_alert_next(
    State(state): State<Shared>,
    Json(body): Json<crate::core::AlertNextParams>,
) -> Response {
    ask(&state, ApiRequest::XrayAlertNext(body)).await
}

/// CHASE EXIT: a reduce-only Smart Maker that follows the touch until the close is filled.
async fn position_chase_exit(
    State(state): State<Shared>,
    Strict(body): Strict<crate::core::ChaseExitParams>,
) -> Response {
    ask(&state, ApiRequest::ChaseExit(body)).await
}

/// An IOC through the touch within a slippage cap: the Buy Market and Sell Market hotkeys.
async fn order_market(
    State(state): State<Shared>,
    Strict(body): Strict<crate::core::MarketOrderParams>,
) -> Response {
    ask(&state, ApiRequest::MarketOrder(body)).await
}

/// A limit order at the person's own price, `Gtc` or post-only: the ticket's Limit.
async fn order_limit(
    State(state): State<Shared>,
    Strict(body): Strict<crate::core::LimitOrderParams>,
) -> Response {
    ask(&state, ApiRequest::LimitOrder(body)).await
}

#[derive(Deserialize)]
struct CancelLastBody {
    /// the market, or any when absent
    #[serde(default)]
    coin: Option<String>,
}

async fn order_cancel_last(
    State(state): State<Shared>,
    Strict(body): Strict<CancelLastBody>,
) -> Response {
    ask(&state, ApiRequest::CancelLast { coin: body.coin }).await
}

/// Tilt Guard: the settings, the day's figures, the streak and a running lock.
async fn tilt_view(State(state): State<Shared>) -> Response {
    ask(&state, ApiRequest::TiltView).await
}

async fn tilt_config(
    State(state): State<Shared>,
    Strict(body): Strict<hl_engines::tilt::TiltConfig>,
) -> Response {
    ask(&state, ApiRequest::TiltConfig(body)).await
}

async fn xray_watch(
    State(state): State<Shared>,
    Json(body): Json<crate::core::XrayWatchParams>,
) -> Response {
    ask(&state, ApiRequest::XrayWatch(body)).await
}

async fn rules_view(State(state): State<Shared>) -> Response {
    ask(&state, ApiRequest::RulesView).await
}

#[derive(Deserialize)]
struct RuleBody {
    rule: hl_engines::rules::Rule,
}

async fn rules_save(State(state): State<Shared>, Strict(body): Strict<RuleBody>) -> Response {
    ask(&state, ApiRequest::RulesSave(Box::new(body.rule))).await
}

#[derive(Deserialize)]
struct RuleIdBody {
    id: String,
}

async fn rules_remove(State(state): State<Shared>, Json(body): Json<RuleIdBody>) -> Response {
    ask(&state, ApiRequest::RulesRemove { id: body.id }).await
}

#[derive(Deserialize)]
struct RulesPauseBody {
    paused: bool,
}

/// Resuming is a change like any other; pausing only takes risk off, so it runs while KERF
/// shuts down too.
async fn rules_pause(State(state): State<Shared>, Json(body): Json<RulesPauseBody>) -> Response {
    if body.paused {
        return reply(
            state
                .core
                .read()
                .await
                .request(ApiRequest::RulesPause { paused: true })
                .await,
        );
    }
    ask(&state, ApiRequest::RulesPause { paused: false }).await
}

#[derive(Deserialize)]
struct RuleEnableBody {
    id: String,
    enabled: bool,
}

async fn rules_enable(State(state): State<Shared>, Json(body): Json<RuleEnableBody>) -> Response {
    ask(
        &state,
        ApiRequest::RulesEnable {
            id: body.id,
            enabled: body.enabled,
        },
    )
    .await
}

/// A test headline from the desk's own page (the News tab).
async fn news_test(
    State(state): State<Shared>,
    Json(body): Json<crate::core::NewsParams>,
) -> Response {
    ask(
        &state,
        ApiRequest::NewsAdd {
            params: body,
            test: true,
        },
    )
    .await
}

#[derive(Deserialize)]
struct KeepAwakeBody {
    on: bool,
    #[serde(default)]
    display: Option<bool>,
}

/// Keep Awake on or off; kept in kerf.toml so the next start does the same.
async fn keep_awake(State(state): State<Shared>, Json(body): Json<KeepAwakeBody>) -> Response {
    let display = body.display.unwrap_or_else(|| {
        state
            .cfg
            .read()
            .map(|c| c.keep_awake.display)
            .unwrap_or(false)
    });
    let saved = edit_config(&state, |cfg| {
        cfg.keep_awake = crate::config::KeepAwakeSection {
            on: body.on,
            display,
        };
        Ok(())
    });
    if let Err(error) = saved {
        return reply(Err(error));
    }
    reply(
        state
            .core
            .read()
            .await
            .request(ApiRequest::KeepAwake {
                on: body.on,
                display,
            })
            .await,
    )
}

#[derive(Deserialize)]
struct ImportQuery {
    name: Option<String>,
    format: Option<String>,
}

/// `POST /api/import?name=&format=csv|parquet`, the raw file as the body.
async fn import_file(
    State(state): State<Shared>,
    Query(query): Query<ImportQuery>,
    body: axum::body::Bytes,
) -> Response {
    let result = async {
        let dir = config_dir(&state)?;
        let name = query.name.unwrap_or_else(|| "imported".into());
        let format = match query.format.as_deref() {
            Some(f) => crate::import::Format::parse(f)?,
            None => crate::import::Format::of_name(&name)
                .ok_or("say format=csv or format=parquet (the file name has neither ending)")?,
        };
        let dataset = tokio::task::spawn_blocking(move || {
            crate::import::import(&dir, &name, format, &body, now_ms())
        })
        .await
        .map_err(|_| "the import stopped unexpectedly".to_string())??;
        Ok(json!({ "dataset": dataset }))
    };
    reply(result.await)
}

async fn imports_list(State(state): State<Shared>) -> Response {
    reply(config_dir(&state).map(|dir| {
        json!({
            "datasets": crate::import::list(&dir),
            "limits": {
                "max_bytes": crate::import::MAX_IMPORT_BYTES,
                "max_bars": crate::import::MAX_BARS,
                "max_datasets": crate::import::MAX_DATASETS,
            },
        })
    }))
}

async fn import_remove(State(state): State<Shared>, Json(body): Json<RuleIdBody>) -> Response {
    reply(config_dir(&state).and_then(|dir| {
        crate::import::remove(&dir, &body.id)?;
        Ok(json!({ "datasets": crate::import::list(&dir) }))
    }))
}

#[derive(Deserialize)]
struct LeverageBody {
    coin: String,
    leverage: u32,
    cross: bool,
}

/// `GET /api/priority`: how the desk keeps its place in the exchange's queue of actions - whether
/// cancels carry the fast flag, how orders are moved, and what holds a non-trading action now.
async fn priority(State(state): State<Shared>) -> Response {
    ask(&state, ApiRequest::Priority).await
}

/// `GET /api/queue/fit`: the queue model this desk works with - the tapes' one corrected by the
/// desk's own Smart Maker orders - and its forecasts against what happened.
async fn queue_fit(State(state): State<Shared>) -> Response {
    ask(&state, ApiRequest::QueueFit).await
}

/// `POST /api/priority/allow`: a non-trading action (leverage, the referral code, an approval) may
/// be sent for the next 30 s although algorithms have working orders.
async fn priority_allow(State(state): State<Shared>) -> Response {
    ask(&state, ApiRequest::PriorityAllow).await
}

/// The asset header's leverage popover: `updateLeverage` (simulated in paper mode).
async fn leverage(State(state): State<Shared>, Strict(body): Strict<LeverageBody>) -> Response {
    ask(
        &state,
        ApiRequest::SetLeverage {
            coin: body.coin,
            leverage: body.leverage,
            cross: body.cross,
        },
    )
    .await
}

/// Positions table -> BE: the exchange stop to breakeven after the round-trip fees.
async fn breakeven(State(state): State<Shared>, Json(body): Json<CoinBody>) -> Response {
    ask(&state, ApiRequest::BreakevenStop { coin: body.coin }).await
}

#[derive(Deserialize)]
struct CoinQuery {
    coin: String,
}

/// Positions table -> BE, before it is pressed: where the stop would go, what the round trip costs
/// at the account's own rates and tier. Sends nothing.
async fn breakeven_preview(
    State(state): State<Shared>,
    Query(query): Query<CoinQuery>,
) -> Response {
    ask(&state, ApiRequest::BreakevenPreview { coin: query.coin }).await
}

#[derive(Deserialize)]
struct ExecLogQuery {
    #[serde(default)]
    limit: Option<usize>,
}

/// EXECUTION LOG: the rows the desk keeps (up to 1000), newest first. The state pushed four times
/// a second carries only the newest 120; the tab reads the rest here when it opens.
async fn exec_log(State(state): State<Shared>, Query(query): Query<ExecLogQuery>) -> Response {
    ask(
        &state,
        ApiRequest::ExecLog {
            limit: query.limit.unwrap_or(1_000),
        },
    )
    .await
}

/// How long the route waits for the exchange's list of fills before it answers with this session's.
const FILLS_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

/// Chart -> MY FILLS: the market's fills over the last days. The core never waits for the network:
/// it answers at once with what it knows and says when the exchange's list is still being read; this
/// route asks again for a few seconds, so the first answer is usually the whole one, and a slower read
/// is answered with the session's fills and the word that it is loading (the next ask has it).
async fn fills_history(State(state): State<Shared>, Query(query): Query<CoinQuery>) -> Response {
    let until = std::time::Instant::now() + FILLS_WAIT;
    let answer = loop {
        let asked = state
            .core
            .read()
            .await
            .request(ApiRequest::FillsHistory {
                coin: query.coin.clone(),
            })
            .await;
        match asked {
            Ok(view) if view["pending"] == true && std::time::Instant::now() < until => {
                tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            }
            Ok(mut view) => {
                if let Some(fields) = view.as_object_mut() {
                    fields.remove("pending");
                }
                break Ok(view);
            }
            Err(error) => break Err(error),
        }
    };
    reply(answer)
}

#[derive(Deserialize)]
struct DemoBody {
    #[serde(default)]
    coin: Option<String>,
}

/// READY TO EXECUTE -> Run $1,000 Paper Demo (refused outside paper mode).
async fn paper_demo(State(state): State<Shared>, Json(body): Json<DemoBody>) -> Response {
    ask(&state, ApiRequest::PaperDemo { coin: body.coin }).await
}

#[derive(Deserialize)]
struct CandleWatchBody {
    /// `null` stops the chart's feed
    coin: Option<String>,
    #[serde(default = "default_interval")]
    interval: hl_core::candles::Interval,
    /// the desk connection (`{"t": "connection"}` on `/ws`) whose chart this is; absent: one
    /// shared chart, as before
    #[serde(default)]
    connection: Option<u64>,
}

fn default_interval() -> hl_core::candles::Interval {
    hl_core::candles::Interval::M1
}

/// Market Pulse -> CANDLES: history and the live candle of one market and interval.
async fn candles_watch(State(state): State<Shared>, Json(body): Json<CandleWatchBody>) -> Response {
    let watch = body
        .coin
        .filter(|c| !c.is_empty())
        .map(|coin| (coin, body.interval));
    ask(
        &state,
        ApiRequest::CandleWatch {
            session: body.connection.unwrap_or(0),
            watch,
        },
    )
    .await
}

async fn chase_start(State(state): State<Shared>, Strict(body): Strict<ChaseParams>) -> Response {
    ask(&state, ApiRequest::ChaseStart(body)).await
}

async fn chase_cancel(State(state): State<Shared>, Json(body): Json<IdBody>) -> Response {
    ask(&state, ApiRequest::ChaseCancel { id: body.id }).await
}

/// `POST /api/chase/take`: what is left of a working Smart Maker order is taken now.
async fn chase_take(State(state): State<Shared>, Json(body): Json<IdBody>) -> Response {
    ask(&state, ApiRequest::ChaseTake { id: body.id }).await
}

async fn entry_start(
    State(state): State<Shared>,
    Strict(body): Strict<core::EntryParams>,
) -> Response {
    ask(&state, ApiRequest::EntryStart(body)).await
}

async fn entry_preview(
    State(state): State<Shared>,
    Strict(body): Strict<core::EntryParams>,
) -> Response {
    ask(&state, ApiRequest::EntryPreview(body)).await
}

async fn entry_cancel(State(state): State<Shared>, Json(body): Json<IdBody>) -> Response {
    ask(&state, ApiRequest::EntryCancel { id: body.id }).await
}

#[derive(Deserialize)]
struct EntryMoveBody {
    id: u32,
    level: f64,
}

async fn entry_move(State(state): State<Shared>, Strict(body): Strict<EntryMoveBody>) -> Response {
    ask(
        &state,
        ApiRequest::EntryMove {
            id: body.id,
            level: body.level,
        },
    )
    .await
}

async fn twap_start(State(state): State<Shared>, Strict(body): Strict<TwapParams>) -> Response {
    ask(&state, ApiRequest::TwapStart(body)).await
}

async fn twap_preview(State(state): State<Shared>, Strict(body): Strict<TwapParams>) -> Response {
    ask(&state, ApiRequest::TwapPreview(body)).await
}

async fn twap_cancel(State(state): State<Shared>, Json(body): Json<IdBody>) -> Response {
    ask(&state, ApiRequest::TwapCancel { id: body.id }).await
}

#[derive(Deserialize)]
struct VenuesBody {
    coin: String,
    is_buy: bool,
    usd: f64,
    /// compare for a market order
    #[serde(default)]
    taker: bool,
}

/// The venue advisor for the order being set up in a form.
async fn venues(State(state): State<Shared>, Json(body): Json<VenuesBody>) -> Response {
    ask(
        &state,
        ApiRequest::Venues {
            coin: body.coin,
            is_buy: body.is_buy,
            usd: body.usd,
            taker: body.taker,
        },
    )
    .await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProtectBody {
    coin: String,
    /// `null` removes the protection (the exchange stop stays)
    #[serde(default)]
    protect: Option<hl_engines::position_protector::ProtectConfig>,
}

async fn position_protect(
    State(state): State<Shared>,
    Strict(body): Strict<ProtectBody>,
) -> Response {
    ask(
        &state,
        ApiRequest::Protect {
            coin: body.coin,
            cfg: body.protect,
        },
    )
    .await
}

#[derive(Deserialize)]
struct SizePctBody {
    coin: String,
    pct: f64,
    #[serde(default)]
    leg_b: Option<String>,
    #[serde(default)]
    beta: Option<f64>,
}

async fn size_pct(State(state): State<Shared>, Json(body): Json<SizePctBody>) -> Response {
    ask(
        &state,
        ApiRequest::SizePct {
            coin: body.coin,
            pct: body.pct,
            leg_b: body.leg_b,
            beta: body.beta,
        },
    )
    .await
}

/// Esc on the desk: pull KERF's working orders on one market.
async fn cancel_market(State(state): State<Shared>, Json(body): Json<CoinBody>) -> Response {
    ask(&state, ApiRequest::CancelMarket { coin: body.coin }).await
}

async fn ladder_preview(
    State(state): State<Shared>,
    Strict(body): Strict<LadderParams>,
) -> Response {
    ask(&state, ApiRequest::LadderPreview(body)).await
}

async fn ladder_start(State(state): State<Shared>, Strict(body): Strict<LadderParams>) -> Response {
    ask(&state, ApiRequest::LadderStart(body)).await
}

async fn ladder_pull(State(state): State<Shared>, Json(body): Json<IdBody>) -> Response {
    ask(&state, ApiRequest::LadderPull { id: body.id }).await
}

async fn ladder_cancel(State(state): State<Shared>, Json(body): Json<IdBody>) -> Response {
    ask(&state, ApiRequest::LadderCancel { id: body.id }).await
}

async fn order_plan(
    State(state): State<Shared>,
    Strict(body): Strict<crate::core::OrderPlanParams>,
) -> Response {
    ask(&state, ApiRequest::OrderPlan(body)).await
}

async fn ladder_move(
    State(state): State<Shared>,
    Strict(body): Strict<crate::core::LadderMoveParams>,
) -> Response {
    ask(&state, ApiRequest::LadderMove(body)).await
}

async fn iceberg_start(
    State(state): State<Shared>,
    Strict(body): Strict<crate::core::IcebergParams>,
) -> Response {
    ask(&state, ApiRequest::IcebergStart(body)).await
}

async fn iceberg_cancel(State(state): State<Shared>, Json(body): Json<IdBody>) -> Response {
    ask(&state, ApiRequest::IcebergCancel { id: body.id }).await
}

async fn position_chase_close(
    State(state): State<Shared>,
    Strict(body): Strict<crate::core::ChaseCloseParams>,
) -> Response {
    ask(&state, ApiRequest::ChaseClose(body)).await
}

async fn position_reverse(
    State(state): State<Shared>,
    Strict(body): Strict<crate::core::ReverseParams>,
) -> Response {
    ask(&state, ApiRequest::Reverse(body)).await
}

async fn radar_view(
    State(state): State<Shared>,
    Json(body): Json<hl_engines::radar::RadarFilter>,
) -> Response {
    ask(&state, ApiRequest::RadarView(body)).await
}

/// `{ "leg_a", "leg_b", "long_spread", "beta" }` charts a pair; empty legs stop the chart.
#[derive(Deserialize)]
struct PairWatchBody {
    leg_a: Option<String>,
    leg_b: Option<String>,
    long_spread: Option<bool>,
    beta: Option<f64>,
}

async fn pair_watch(State(state): State<Shared>, Json(body): Json<PairWatchBody>) -> Response {
    let params = match (body.leg_a, body.leg_b) {
        (Some(leg_a), Some(leg_b)) if !leg_a.is_empty() && !leg_b.is_empty() => {
            Some(PairWatchParams {
                leg_a,
                leg_b,
                long_spread: body.long_spread.unwrap_or(true),
                beta: body.beta.filter(|b| *b > 0.0).unwrap_or(1.0),
            })
        }
        _ => None,
    };
    ask(&state, ApiRequest::PairWatch(params)).await
}

async fn risk(State(state): State<Shared>, Json(body): Json<RiskParams>) -> Response {
    ask(&state, ApiRequest::Risk(body)).await
}

async fn cancel_all(State(state): State<Shared>) -> Response {
    // a strategy would place new orders after it: CANCEL ALL stops the strategies too
    crate::script_runner::stop_all(&state.strategies).await;
    ask(&state, ApiRequest::CancelAll).await
}

/// `{ sell_spot?: bool }`; no body (or one that cannot be read) leaves the spot legs of a carry to
/// the person's saved choice (`Unwind spot carry legs`, on by default): FLATTEN ALL is never
/// refused over its options.
#[derive(Deserialize)]
struct FlattenAllBody {
    sell_spot: Option<bool>,
}

async fn flatten_all(State(state): State<Shared>, body: Option<Json<FlattenAllBody>>) -> Response {
    let sell_spot = body.and_then(|Json(body)| body.sell_spot);
    crate::script_runner::stop_all(&state.strategies).await;
    let pressed = state
        .core
        .read()
        .await
        .request(ApiRequest::FlattenAll { sell_spot })
        .await;
    match pressed {
        // the page is answered in any state: `state` and `message` say which
        Ok(summary) => reply(Ok(flatten_answer(&state, summary).await)),
        Err(error) => reply(Err(error)),
    }
}

/// (v1.2.2) What a press of FLATTEN ALL answers. The core's own answer comes at once and counts
/// what was cancelled (`engines`, `orders`): it cannot say what the account holds when that has
/// not been read - a press right after a switch to LIVE answered "0 engines, 0 orders" with a
/// position open. So the answer waits, at most [`crate::core::FLATTEN_REPLY_WAIT_MS`], for the
/// run to have read every dex since the press and sent its first round, and says what it found:
/// `state` (`closing`, `flat`, `positions_open`, `unverified`), the closes sent, the positions
/// still open, the dexes that did not answer, and `message` in words. The run does not wait for
/// this answer and is not ended by it.
pub(crate) async fn flatten_answer(state: &Shared, mut summary: Value) -> Value {
    let started = std::time::Instant::now();
    let limit = std::time::Duration::from_millis(crate::core::FLATTEN_REPLY_WAIT_MS);
    let mut progress = Value::Null;
    loop {
        let asked = state
            .core
            .read()
            .await
            .request(ApiRequest::FlattenProgress)
            .await;
        match asked {
            Ok(read) => progress = read,
            Err(_) => break,
        }
        if progress["settled"] == true || started.elapsed() >= limit {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    }
    flatten_words(
        &mut summary,
        &progress,
        started.elapsed().as_millis() as u64,
    );
    summary
}

/// The words of [`flatten_answer`]: the core's summary of the press with what the run has found
/// by now (`progress`, `ApiRequest::FlattenProgress`; null when the core did not answer).
pub(crate) fn flatten_words(summary: &mut Value, progress: &Value, waited_ms: u64) {
    let list = |value: &Value| -> Vec<String> {
        value
            .as_array()
            .map(|rows| {
                rows.iter()
                    .map(|row| {
                        format!(
                            "{} {}",
                            row["coin"].as_str().unwrap_or("?"),
                            row["szi"].as_str().unwrap_or("?")
                        )
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    let account_read = progress["account_read"] == true;
    let closes = list(&progress["closes"]);
    let open = list(&progress["positions"]);
    let unread: Vec<String> = progress["unread_dexs"]
        .as_array()
        .map(|dexs| {
            dexs.iter()
                .map(|dex| match dex.as_str() {
                    Some("") | None => "Hyperliquid's own perps".to_string(),
                    Some(name) => format!("the {name} dex"),
                })
                .collect()
        })
        .unwrap_or_default();
    let pairs_closing = summary["pairs_closing"].as_u64().unwrap_or(0);
    // (v1.2.2) closes the exchange answered with HTTP 429: they never reached the book
    let refused_429 = progress["refused_429"].as_u64().unwrap_or(0);
    let (state, message) = if !account_read {
        (
            "unverified",
            format!(
                "orders are cancelled, but Hyperliquid has not answered the account read in {waited_ms} ms ({}): the positions are UNKNOWN, not closed. The run stays open - it asks again every 2 s, closes what the answer shows, and ends as UNVERIFIED after 20 s without one. Watch the FLATTEN strip (`flatten` in the state) and check the account on Hyperliquid",
                if unread.is_empty() { "no answer from the desk".to_string() } else { unread.join(", ") }
            ),
        )
    } else if !closes.is_empty() || pairs_closing > 0 {
        (
            "closing",
            format!(
                "the account was read after the press: closing {} with reduce-only IOC orders{}{}",
                if closes.is_empty() {
                    "no position outside the pairs".to_string()
                } else {
                    closes.join(", ")
                },
                if pairs_closing > 0 {
                    format!("; {pairs_closing} pair(s) close their own legs")
                } else {
                    String::new()
                },
                if open.is_empty() {
                    String::new()
                } else {
                    format!(". Still open as last read: {}", open.join(", "))
                },
            ),
        )
    } else if open.is_empty() {
        (
            "flat",
            "the account was read after the press and holds no position: nothing to close"
                .to_string(),
        )
    } else {
        (
            "positions_open",
            format!(
                "the account was read after the press and shows {} - no close has been sent for it yet (it waits for a fresh read, for a pair that is closing, or it is under the $10 minimum order). The run is still open: watch the FLATTEN strip",
                open.join(", ")
            ),
        )
    };
    let message = if refused_429 > 0 && state != "flat" {
        format!(
            "{message}. Hyperliquid answered HTTP 429 to {refused_429} close(s) so far - the request limit of this IP address, shared by every program behind it: those orders never reached the book, and the close is sent again as the limit lets it through, for up to 60 s after the press"
        )
    } else {
        message
    };
    summary["state"] = json!(state);
    summary["refused_429"] = json!(refused_429);
    summary["account_read"] = json!(account_read);
    summary["unread_dexs"] = progress
        .get("unread_dexs")
        .cloned()
        .unwrap_or_else(|| summary["unread_dexs"].clone());
    summary["closes"] = progress.get("closes").cloned().unwrap_or_else(|| json!([]));
    summary["positions_open"] = progress.get("positions").cloned().unwrap_or(Value::Null);
    summary["rounds_sent"] = progress.get("rounds_sent").cloned().unwrap_or(Value::Null);
    summary["waited_ms"] = json!(waited_ms);
    summary["message"] = json!(message);
}

fn default_stats_interval() -> Interval {
    Interval::H1
}

fn default_stats_bars() -> usize {
    168
}

/// `{ "leg_a", "leg_b", "interval"?: "15m" | "1h" (default 1h), "bars"?: 30-360 (default 168),
/// "hedge"?: "beta" | "dollar_neutral", "beta"? }`: the statistics of the two legs' candle closes.
/// `hedge` builds the spread: `dollar_neutral` with 1, `beta` with the `beta` given or, without
/// one, the beta estimated from the same closes.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PairStatsBody {
    leg_a: String,
    leg_b: String,
    #[serde(default = "default_stats_interval")]
    interval: Interval,
    #[serde(default = "default_stats_bars")]
    bars: usize,
    #[serde(default)]
    hedge: hl_engines::pair_stats::PairHedge,
    #[serde(default)]
    beta: Option<f64>,
}

/// A script (or the statistics of a pair) waits this long for candles: a read of its own ends within eight seconds, that
/// of a chart it shares may wait for room in the minute for longer.
const CANDLES_WAIT: std::time::Duration = std::time::Duration::from_secs(9);

/// The candles of a market for a script or the statistics of a pair. The core's place is not held while they come
/// ([`CoreHandle::send`]).
pub(crate) async fn candles_of(
    state: &Shared,
    coin: String,
    interval: Interval,
    limit: usize,
) -> Result<Value, String> {
    let asked = ApiRequest::Candles {
        coin,
        interval,
        limit,
    };
    let answer = state.core.read().await.send(asked)?;
    match tokio::time::timeout(CANDLES_WAIT, answer).await {
        Ok(answer) => answer,
        Err(_) => Err("KERF rate guard: these candles wait for room in this minute's requests to Hyperliquid; retry in 10 s".into()),
    }
}

async fn pair_stats(State(state): State<Shared>, Json(body): Json<PairStatsBody>) -> Response {
    reply(pair_stats_of(&state, body).await)
}

/// Two candle requests (the chart's candles, a recent copy, or one download each), the legs'
/// prices and funding, and the statistics from them; kept by the core for the pair cards.
async fn pair_stats_of(state: &Shared, body: PairStatsBody) -> Result<Value, String> {
    use hl_engines::pair_stats::{PairHedge, MIN_POINTS};
    if body.leg_a == body.leg_b {
        return Err("the two legs must be different markets".into());
    }
    if !matches!(body.interval, Interval::M15 | Interval::H1) {
        return Err("pair statistics use 15m or 1h candles".into());
    }
    let bars = body
        .bars
        .clamp(MIN_POINTS, hl_core::candles::DEFAULT_CANDLE_CAP);
    let hedge = match (body.hedge, body.beta) {
        (PairHedge::DollarNeutral, _) => Some(1.0),
        (PairHedge::Beta, Some(beta)) if beta.is_finite() && beta > 0.0 => Some(beta),
        (PairHedge::Beta, Some(_)) => return Err("beta must be a positive number".into()),
        (PairHedge::Beta, None) => None,
    };
    let legs = ApiRequest::PairQuote {
        leg_a: body.leg_a.clone(),
        leg_b: body.leg_b.clone(),
    };
    let (on, quote) = {
        let core = state.core.read().await;
        ((core.network, core.exec_mode), core.request(legs).await?)
    };
    for leg in ["leg_a", "leg_b"] {
        if quote[leg]["spot"] == true {
            return Err(format!(
                "{} is a spot pair: pair statistics are for two perps",
                quote[leg]["name"].as_str().unwrap_or_default()
            ));
        }
    }
    let mut candles = Vec::new();
    for coin in [&body.leg_a, &body.leg_b] {
        candles.push(candles_of(state, coin.clone(), body.interval, bars).await?);
    }
    let (answer, stats) = stats_answer(&body, bars, hedge, &quote, &candles[0], &candles[1])?;
    let keep = ApiRequest::PairStatsKeep {
        leg_a: body.leg_a,
        leg_b: body.leg_b,
        kept: Box::new(crate::core::KeptStats {
            stats,
            interval: body.interval,
            bars,
            at_ms: now_ms(),
        }),
    };
    keep_stats(state, on, keep).await?;
    Ok(answer)
}

/// Hands the statistics to the core they were asked of. While their candles came the desk may have been switched, and the
/// other network's core has markets of the same names.
async fn keep_stats(
    state: &Shared,
    on: (Network, ExecMode),
    keep: ApiRequest,
) -> Result<Value, String> {
    let core = state.core.read().await;
    if (core.network, core.exec_mode) != on {
        return Err("the desk was switched while the candles came: ask again".into());
    }
    core.request(keep).await
}

/// The answer of `/api/pairs/stats` from the legs' quote and their two candle answers (each
/// `{"candles": [{t, c, ...}]}`), with the statistics to keep.
fn stats_answer(
    body: &PairStatsBody,
    bars: usize,
    hedge: Option<f64>,
    quote: &Value,
    candles_a: &Value,
    candles_b: &Value,
) -> Result<(Value, hl_engines::pair_stats::PairStats), String> {
    let closes = |answer: &Value| -> Vec<(u64, f64)> {
        answer["candles"]
            .as_array()
            .map(|candles| {
                candles
                    .iter()
                    .filter_map(|c| Some((c["t"].as_u64()?, c["c"].as_f64()?)))
                    .collect()
            })
            .unwrap_or_default()
    };
    let stats = hl_engines::pair_stats::pair_stats(&closes(candles_a), &closes(candles_b), hedge)?;
    let funding = |leg: &str| quote[leg]["funding_hourly"].as_f64();
    let combined = |long_spread: bool| match (funding("leg_a"), funding("leg_b")) {
        (Some(fa), Some(fb)) => Some(hl_engines::pairs_engine::pair_net_funding_apr(
            long_spread,
            stats.hedge,
            fa,
            fb,
        )),
        _ => None,
    };
    let z_now = match (
        quote["leg_a"]["mid"].as_f64(),
        quote["leg_b"]["mid"].as_f64(),
    ) {
        (Some(a), Some(b)) => stats.z_at(a, b),
        _ => None,
    };
    let mut answer = serde_json::to_value(&stats).map_err(|e| e.to_string())?;
    answer["interval"] = json!(body.interval);
    answer["bars_asked"] = json!(bars);
    answer["z_now"] = json!(z_now);
    answer["hedge_mode"] = json!(body.hedge);
    answer["net_funding_apr_pct"] =
        json!({ "long_spread": combined(true), "short_spread": combined(false) });
    answer["legs"] = json!({ "leg_a": quote["leg_a"], "leg_b": quote["leg_b"] });
    Ok((answer, stats))
}

async fn positions_bulk(
    State(state): State<Shared>,
    Strict(body): Strict<crate::core::BulkParams>,
) -> Response {
    ask(&state, ApiRequest::PositionsBulk(body)).await
}

async fn alert_add(
    State(state): State<Shared>,
    Json(body): Json<crate::core::AlertParams>,
) -> Response {
    ask(&state, ApiRequest::AlertAdd(body)).await
}

async fn alert_remove(State(state): State<Shared>, Json(body): Json<IdBody>) -> Response {
    ask(&state, ApiRequest::AlertRemove { id: body.id }).await
}

/// `?coin=&from=&to=&limit=&step=`: times in ms (default the last 24 hours), `step` the books'
/// spacing in ms.
#[derive(Deserialize)]
struct RecordQuery {
    coin: String,
    from: Option<u64>,
    to: Option<u64>,
    limit: Option<usize>,
    step: Option<u64>,
}

/// The recording folder and, while the desk records, now (the end of what is covered).
pub(crate) async fn record_place(
    state: &Shared,
) -> Result<(std::path::PathBuf, Option<u64>), String> {
    let info = state
        .core
        .read()
        .await
        .request(ApiRequest::RecordInfo)
        .await?;
    let dir = info["dir"].as_str().unwrap_or_default();
    if dir.is_empty() {
        return Err("this desk does not record market data (offline)".into());
    }
    let live = info["on"].as_bool().unwrap_or(false).then(now_ms);
    Ok((std::path::PathBuf::from(dir), live))
}

fn record_window(query: &RecordQuery) -> Result<(u64, u64), String> {
    let to = query.to.unwrap_or_else(now_ms);
    let from = query.from.unwrap_or_else(|| to.saturating_sub(86_400_000));
    if from > to {
        return Err("from is after to".into());
    }
    Ok((from, to))
}

async fn record_trades(State(state): State<Shared>, Query(query): Query<RecordQuery>) -> Response {
    let read = async {
        let (dir, live) = record_place(&state).await?;
        let (from, to) = record_window(&query)?;
        let limit = query.limit.unwrap_or(50_000);
        let coin = query.coin.clone();
        tokio::task::spawn_blocking(move || {
            crate::recorder::read_trades(&dir, &coin, from, to, limit, live)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
        .and_then(|read| serde_json::to_value(read).map_err(|e| e.to_string()))
    };
    reply(read.await)
}

/// `?coin=&from=&to=&interval=&bucket=`: the trade flow in bars of `interval` ms (default one
/// minute), by `bucket` of price when given.
#[derive(Deserialize)]
struct FlowQuery {
    coin: String,
    from: Option<u64>,
    to: Option<u64>,
    interval: Option<u64>,
    bucket: Option<f64>,
}

async fn record_flow(State(state): State<Shared>, Query(query): Query<FlowQuery>) -> Response {
    let read = async {
        let (dir, live) = record_place(&state).await?;
        let window = RecordQuery {
            coin: query.coin.clone(),
            from: query.from,
            to: query.to,
            limit: None,
            step: None,
        };
        let (from, to) = record_window(&window)?;
        let (interval, bucket) = (
            query.interval.unwrap_or(60_000),
            query.bucket.unwrap_or(0.0),
        );
        let coin = query.coin.clone();
        tokio::task::spawn_blocking(move || {
            crate::recorder::read_flow(&dir, &coin, from, to, interval, bucket, live)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
        .and_then(|read| serde_json::to_value(read).map_err(|e| e.to_string()))
    };
    reply(read.await)
}
/// `?coin=&from=&to=&bucket=`: where open interest was added or taken out, by price level and
/// side (new longs, new shorts, longs closing, shorts closing), from the recording.
#[derive(Deserialize)]
struct OiProfileQuery {
    coin: String,
    from: Option<u64>,
    to: Option<u64>,
    bucket: Option<f64>,
}

async fn record_oi_profile(
    State(state): State<Shared>,
    Query(query): Query<OiProfileQuery>,
) -> Response {
    let read = async {
        let (dir, live) = record_place(&state).await?;
        let window = RecordQuery {
            coin: query.coin.clone(),
            from: query.from,
            to: query.to,
            limit: None,
            step: None,
        };
        let (from, to) = record_window(&window)?;
        let bucket = query.bucket.unwrap_or(0.0);
        let coin = query.coin.clone();
        tokio::task::spawn_blocking(move || {
            crate::recorder::read_oi_profile(&dir, &coin, from, to, bucket, live)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
        .and_then(|read| serde_json::to_value(read).map_err(|e| e.to_string()))
    };
    reply(read.await)
}

async fn record_books(State(state): State<Shared>, Query(query): Query<RecordQuery>) -> Response {
    let read = async {
        let (dir, live) = record_place(&state).await?;
        let (from, to) = record_window(&query)?;
        let (limit, step) = (query.limit.unwrap_or(5_000), query.step.unwrap_or(0));
        let coin = query.coin.clone();
        tokio::task::spawn_blocking(move || {
            crate::recorder::read_books(&dir, &coin, from, to, step, limit, live)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
        .and_then(|read| serde_json::to_value(read).map_err(|e| e.to_string()))
    };
    reply(read.await)
}

/// `{ "shocks_pct"?: [..] }`; no body: the five standard scenarios.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StressBody {
    #[serde(default)]
    shocks_pct: Option<Vec<f64>>,
}

async fn positions_stress(State(state): State<Shared>, body: Option<Json<StressBody>>) -> Response {
    let shocks_pct = body.and_then(|Json(body)| body.shocks_pct);
    ask(&state, ApiRequest::Stress { shocks_pct }).await
}

/// How long an order waits for the order book of a market the desk did not follow: steps of `LISTEN_STEP`.
const LISTEN_STEPS: u32 = if cfg!(test) { 4 } else { 20 };
const LISTEN_STEP: std::time::Duration = std::time::Duration::from_millis(250);

/// (L-12) The markets of an order the desk is about to send: it listens to them from now on, and the order waits
/// (5 s at most) for the order books of those it did not follow. The order is still refused, in words, when a book
/// does not come.
async fn listen_for_order(state: &Shared, coins: Vec<String>) {
    for step in 0..=LISTEN_STEPS {
        let request = ApiRequest::Listen {
            coins: coins.clone(),
        };
        let answer = state.core.read().await.request(request).await;
        let waits = answer.is_ok_and(|answer| {
            answer["waiting"]
                .as_array()
                .is_some_and(|list| !list.is_empty())
        });
        if !waits || step == LISTEN_STEPS {
            return;
        }
        tokio::time::sleep(LISTEN_STEP).await;
    }
}

async fn basket(
    State(state): State<Shared>,
    Strict(body): Strict<crate::core::BasketParams>,
) -> Response {
    if !state.stopping.load(Ordering::SeqCst) {
        let coins = body.legs.iter().map(|leg| leg.coin.clone()).collect();
        listen_for_order(&state, coins).await;
    }
    ask(&state, ApiRequest::Basket(body)).await
}

async fn pair_start(State(state): State<Shared>, Strict(body): Strict<PairParams>) -> Response {
    ask(&state, ApiRequest::PairStart(body)).await
}

/// `GET /api/flatten/config`: FLATTEN ALL's slippage cap and mode, and what its last run left.
async fn flatten_config_get(State(state): State<Shared>) -> Response {
    ask(&state, ApiRequest::FlattenConfig(None)).await
}

/// `POST /api/flatten/config { "mode"?: "capped" | "escalating", "slippage_cap_pct"?: 0.1-10 }`
async fn flatten_config_set(
    State(state): State<Shared>,
    Json(body): Json<crate::core::FlattenConfig>,
) -> Response {
    ask(&state, ApiRequest::FlattenConfig(Some(body))).await
}

/// `POST /api/flatten/force`: FORCE FLATTEN (10% CAP) - closes what FLATTEN ALL left.
async fn flatten_force(State(state): State<Shared>) -> Response {
    ask(&state, ApiRequest::FlattenForce).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DmsBody {
    on: bool,
}

async fn dms_enable(State(state): State<Shared>, Json(body): Json<DmsBody>) -> Response {
    ask(&state, ApiRequest::DmsEnable { on: body.on }).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CarryPreviewBody {
    spot: String,
    perp: String,
    usd: f64,
}

async fn carry_preview(
    State(state): State<Shared>,
    Json(body): Json<CarryPreviewBody>,
) -> Response {
    ask(
        &state,
        ApiRequest::CarryPreview {
            spot: body.spot,
            perp: body.perp,
            usd: body.usd,
        },
    )
    .await
}

#[derive(Deserialize)]
struct PairCloseBody {
    id: u32,
    mode: Option<hl_engines::pairs_engine::CloseMode>,
}

async fn pair_close(State(state): State<Shared>, Strict(body): Strict<PairCloseBody>) -> Response {
    ask(
        &state,
        ApiRequest::PairClose {
            id: body.id,
            mode: body.mode,
        },
    )
    .await
}

#[derive(Deserialize)]
struct ImpactBody {
    coin: String,
    is_buy: bool,
    usd: f64,
}

/// The ticket asks this once a second. A core that started a moment ago (the LIVE lock was opened
/// or closed) or was just shown another market has no book of it yet: that is "not yet" and is
/// answered `200 {"pending": "<why>"}` - the page shows no figure and asks again - where every
/// other refusal (an unknown market, a one-sided book, no size) is the usual HTTP 400.
async fn impact(State(state): State<Shared>, Json(body): Json<ImpactBody>) -> Response {
    if state.stopping.load(Ordering::SeqCst) {
        return reply(Err(STOPPING.into()));
    }
    let request = ApiRequest::Impact {
        coin: body.coin,
        is_buy: body.is_buy,
        usd: body.usd,
    };
    reply(impact_answer(
        state.core.read().await.request(request).await,
    ))
}

#[cfg(test)]
#[test]
fn an_impact_asked_a_moment_too_early_is_not_yet_and_not_a_refusal() {
    for why in [core::IMPACT_NO_BOOK_YET, core::IMPACT_NO_MARKETS_YET] {
        assert_eq!(
            impact_answer(Err(why.to_string())),
            Ok(json!({ "pending": why }))
        );
    }
    for refusal in [
        "unknown market NOPE",
        "one-sided book",
        "enter a size",
        "order is below one lot",
    ] {
        assert_eq!(
            impact_answer(Err(refusal.to_string())),
            Err(refusal.to_string())
        );
    }
    let figure = json!({ "coin": "HYPE", "impact_bps": 1.5 });
    assert_eq!(impact_answer(Ok(figure.clone())), Ok(figure));
}

fn impact_answer(answer: Result<Value, String>) -> Result<Value, String> {
    match answer {
        Err(why) if why == core::IMPACT_NO_BOOK_YET || why == core::IMPACT_NO_MARKETS_YET => {
            Ok(json!({ "pending": why }))
        }
        other => other,
    }
}

#[derive(Deserialize)]
struct OracleStopBody {
    coin: String,
    stop_px: Option<f64>,
}

async fn guard_oracle_stop(
    State(state): State<Shared>,
    Strict(body): Strict<OracleStopBody>,
) -> Response {
    ask(
        &state,
        ApiRequest::GuardOracleStop {
            coin: body.coin,
            stop_px: body.stop_px,
        },
    )
    .await
}

/// Applies a Guard change to the config and saves it (when kerf.toml exists). A save that fails
/// changes nothing and is reported, instead of a success that the next start would undo.
pub(crate) fn save_guard(
    state: &Shared,
    change: impl FnOnce(&GuardConfig) -> GuardConfig,
) -> Result<GuardConfig, String> {
    let mut cfg = state.cfg.write().map_err(|_| "config lock poisoned")?;
    let guard = change(&cfg.guard);
    if cfg.path.exists() {
        let mut next = cfg.clone();
        next.guard = guard.clone();
        next.save()
            .map_err(|e| format!("the Guard settings could not be saved: {e:#}"))?;
    }
    cfg.guard = guard.clone();
    Ok(guard)
}

pub(crate) enum GuardChange {
    /// the guard refused the settings (the reason is for the user)
    Refused(String),
    /// accepted, but kerf.toml could not be written; the message says which settings are in force
    /// (the previous ones, put back, or the new ones until a restart if the guard refused those)
    NotSaved(String),
}

fn guard_changes() -> &'static tokio::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// The core applies a Guard change first; only what it accepted is saved. A refusal or a failed
/// save leaves the guard and the file as they were. Changes run one at a time so the file and the
/// guard can't end up with two different winners.
///
/// `change` works on the user's own settings and what is saved is the user's own settings (the
/// answer's `settings`), never the ones in force (`config`): while the weekend mode holds WEEKEND
/// STRICT over them, kerf.toml keeps the thresholds that come back afterwards.
pub(crate) async fn apply_guard(
    state: &Shared,
    change: impl FnOnce(&GuardConfig) -> GuardConfig,
) -> Result<Value, GuardChange> {
    apply_guard_request(state, |own| ApiRequest::GuardConfig(change(own))).await
}

/// [`apply_guard`] with the request to the core built from the user's own settings.
async fn apply_guard_request(
    state: &Shared,
    request: impl FnOnce(&GuardConfig) -> ApiRequest,
) -> Result<Value, GuardChange> {
    if state.stopping.load(Ordering::SeqCst) {
        return Err(GuardChange::Refused(STOPPING.into()));
    }
    let _one_at_a_time = guard_changes().lock().await;
    let previous = state
        .cfg
        .read()
        .map_err(|_| GuardChange::NotSaved("config lock poisoned".into()))?
        .guard
        .clone();
    let core = state.core.read().await;
    let answer = core
        .request(request(&previous))
        .await
        .map_err(GuardChange::Refused)?;
    let applied: GuardConfig = serde_json::from_value(answer["settings"].clone())
        .map_err(|e| GuardChange::NotSaved(format!("unexpected answer from the core: {e}")))?;
    if let Err(error) = save_guard(state, |_| applied.clone()) {
        // Put the previous settings back on the guard. It may refuse them (kerf.toml can hold
        // values it corrected at start, from an older version or a hand edit); the answer then says
        // so instead of promising settings that are not in force.
        let message = match core.request(ApiRequest::GuardConfig(previous)).await {
            Ok(_) => format!("{error}; the previous Guard settings are back in force"),
            Err(refused) => {
                format!("{error}; the new Guard settings stay in force until KERF restarts (the guard refused the previous ones: {refused})")
            }
        };
        return Err(GuardChange::NotSaved(message));
    }
    Ok(answer)
}

fn guard_reply(result: Result<Value, GuardChange>) -> Response {
    reply(result.map_err(|e| match e {
        GuardChange::Refused(message) | GuardChange::NotSaved(message) => message,
    }))
}

/// Thresholds and switches. The weekend mode and window have their own request and are not
/// taken from here, so a client that knows nothing of them cannot switch them off. The core puts
/// them onto the user's own settings, by what the guard has in force (`weekend::edit_settings`).
async fn guard_config(State(state): State<Shared>, Strict(body): Strict<GuardConfig>) -> Response {
    guard_reply(apply_guard_request(&state, |_| ApiRequest::GuardEdit(body)).await)
}

#[derive(Deserialize)]
struct ProfileBody {
    profile: hl_engines::hip3_guard::GuardProfile,
}

/// One click on a Guard profile: its thresholds, the user's switches. WEEKEND STRICT is the
/// weekend mode `on`.
async fn guard_profile(State(state): State<Shared>, Json(body): Json<ProfileBody>) -> Response {
    let change = |own: &GuardConfig| weekend::choose_profile(own, body.profile);
    guard_reply(apply_guard(&state, change).await)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WeekendBody {
    mode: Option<weekend::WeekendMode>,
    start: Option<String>,
    end: Option<String>,
}

/// The weekend mode (`off`, `on`, `auto`) and the weekly UTC window of `auto` (`"Fri 20:45"`).
/// What is left out stays as it is.
async fn guard_weekend(State(state): State<Shared>, Json(body): Json<WeekendBody>) -> Response {
    let time = |text: &Option<String>, which: &str| {
        text.as_deref()
            .map(|text| {
                text.parse::<weekend::WeekTime>()
                    .map_err(|problem| format!("weekend window {which}: {problem}"))
            })
            .transpose()
    };
    let edit = match (time(&body.start, "start"), time(&body.end, "end")) {
        (Ok(start), Ok(end)) => weekend::WeekendEdit {
            mode: body.mode,
            start,
            end,
        },
        (Err(problem), _) | (_, Err(problem)) => return reply(Err(problem)),
    };
    if edit == weekend::WeekendEdit::default() {
        return reply(Err(
            "nothing to change: send mode (off, on, auto), start or end (\"Fri 20:45\")".into(),
        ));
    }
    // An empty window is refused by the guard, with the reason.
    guard_reply(apply_guard(&state, |own| edit.onto(own)).await)
}

#[cfg(test)]
#[path = "api_weekend_tests.rs"]
mod weekend_tests;

async fn guard_watch(State(state): State<Shared>, Json(body): Json<WatchBody>) -> Response {
    ask(
        &state,
        ApiRequest::GuardWatch {
            coin: body.coin,
            on: body.on,
        },
    )
    .await
}

async fn guard_drill(State(state): State<Shared>, Json(body): Json<CoinBody>) -> Response {
    ask(&state, ApiRequest::GuardDrill { coin: body.coin }).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MoveBody {
    coin: String,
    kind: core::MoveKind,
    px: f64,
    #[serde(default)]
    oid: Option<u64>,
}

/// A line dragged on the candle chart: the exchange SL / TP, or a 1-click limit order.
async fn order_move(State(state): State<Shared>, Strict(body): Strict<MoveBody>) -> Response {
    ask(
        &state,
        ApiRequest::MoveOrder {
            coin: body.coin,
            kind: body.kind,
            px: body.px,
            oid: body.oid,
        },
    )
    .await
}

async fn order_cancel(State(state): State<Shared>, Json(body): Json<OrderBody>) -> Response {
    ask(
        &state,
        ApiRequest::CancelOrder {
            coin: body.coin,
            oid: body.oid,
        },
    )
    .await
}

async fn flatten(State(state): State<Shared>, Json(body): Json<CoinBody>) -> Response {
    ask(&state, ApiRequest::Flatten { coin: body.coin }).await
}

#[derive(Deserialize)]
struct CloseBody {
    coin: String,
    fraction: f64,
    #[serde(default)]
    maker: bool,
}

async fn position_close(State(state): State<Shared>, Strict(body): Strict<CloseBody>) -> Response {
    ask(
        &state,
        ApiRequest::ClosePosition {
            coin: body.coin,
            fraction: body.fraction,
            maker: body.maker,
        },
    )
    .await
}

#[derive(Deserialize)]
struct PositionStopBody {
    coin: String,
    #[serde(flatten)]
    stop: hl_engines::bracket::BracketConfig,
    /// Cover all: the stop closes the whole position from now on. Alone it leaves the levels
    /// where they are; with levels the stop is moved as well.
    #[serde(default)]
    cover: bool,
}

async fn position_stop(
    State(state): State<Shared>,
    Strict(body): Strict<PositionStopBody>,
) -> Response {
    let request = if body.cover {
        let stop = body.stop;
        let levels = stop.stop_pct.is_some()
            || stop.stop_px.is_some()
            || stop.tp_pct.is_some()
            || stop.tp_px.is_some()
            || !stop.tp_ladder.is_empty();
        ApiRequest::PositionStopCover {
            coin: body.coin,
            cfg: levels.then_some(stop),
        }
    } else {
        ApiRequest::PositionStop {
            coin: body.coin,
            cfg: body.stop,
        }
    };
    ask(&state, request).await
}

/// A sanitized diagnostics block for a bug report (no keys, addresses or balances).
async fn diagnostics(State(state): State<Shared>) -> Response {
    ask(&state, ApiRequest::Diagnostics).await
}

/// Export Session CSV: the session's fills with their +5 s / +30 s markouts, as a download the
/// browser saves locally.
async fn session_csv(State(state): State<Shared>) -> Response {
    match state
        .core
        .read()
        .await
        .request(ApiRequest::SessionCsv)
        .await
    {
        Ok(value) => {
            let filename = value["filename"]
                .as_str()
                .unwrap_or("kerf-session.csv")
                .to_string();
            let csv = value["csv"].as_str().unwrap_or_default().to_string();
            Response::builder()
                .header(CONTENT_TYPE, "text/csv; charset=utf-8")
                .header(
                    axum::http::header::CONTENT_DISPOSITION,
                    format!("attachment; filename=\"{filename}\""),
                )
                .header(CACHE_CONTROL, "no-store")
                .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
                .body(Body::from(csv))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
        }
        Err(error) => reply(Err(error)),
    }
}

#[derive(Deserialize)]
struct JournalQuery {
    #[serde(default)]
    range: Option<String>,
    /// the hour of the UTC day at which the day of `today` begins (default 0)
    #[serde(default)]
    start_h: Option<u8>,
}

/// This desk's journal, read from its files on a blocking thread (the core keeps appending), and
/// the range asked for.
pub(crate) async fn read_journal(
    state: &Shared,
    range: Option<&str>,
) -> Result<
    (
        Value,
        crate::journal::JournalData,
        crate::journal::Range,
        u64,
    ),
    String,
> {
    read_journal_at(state, range, None).await
}

/// [`read_journal`] with the day of the range `today` beginning at `start_h` o'clock UTC.
pub(crate) async fn read_journal_at(
    state: &Shared,
    range: Option<&str>,
    start_h: Option<u8>,
) -> Result<
    (
        Value,
        crate::journal::JournalData,
        crate::journal::Range,
        u64,
    ),
    String,
> {
    let range = crate::journal::Range::parse(range.unwrap_or("session"))?;
    let start_h = start_h.unwrap_or(0);
    if start_h > 23 {
        return Err("start_h is an hour of the UTC day, 0 to 23".into());
    }
    let info = state
        .core
        .read()
        .await
        .request(ApiRequest::JournalInfo)
        .await?;
    let path = std::path::PathBuf::from(info["path"].as_str().unwrap_or_default());
    let limit = info["limit_bytes"]
        .as_u64()
        .unwrap_or(crate::journal::JOURNAL_LIMIT);
    let data = tokio::task::spawn_blocking(move || crate::journal::read(&path, limit))
        .await
        .map_err(|e| format!("reading the journal failed: {e}"))?;
    let from_ms = range.from_ms_at(
        now_ms(),
        info["session_start_ms"].as_u64().unwrap_or(0),
        start_h,
    );
    Ok((info, data, range, from_ms))
}

/// Execution Scorecard -> JOURNAL: the per-ticker table of a range.
async fn journal_summary(
    State(state): State<Shared>,
    axum::extract::Query(query): axum::extract::Query<JournalQuery>,
) -> Response {
    let (info, data, range, from_ms) =
        match read_journal_at(&state, query.range.as_deref(), query.start_h).await {
            Ok(read) => read,
            Err(error) => return reply(Err(error)),
        };
    let summary = data.summary(range, from_ms, info["dropped"].as_u64().unwrap_or(0));
    let mut answer = match serde_json::to_value(summary) {
        Ok(value) => value,
        Err(error) => return reply(Err(error.to_string())),
    };
    for key in ["network", "account", "mode"] {
        answer[key] = info[key].clone();
    }
    reply(Ok(answer))
}

/// ANALYTICS: the curve, the calendar and the metrics of a range of the journal.
async fn analytics(
    State(state): State<Shared>,
    axum::extract::Query(query): axum::extract::Query<JournalQuery>,
) -> Response {
    let (info, data, range, from_ms) =
        match read_journal_at(&state, query.range.as_deref(), query.start_h).await {
            Ok(read) => read,
            Err(error) => return reply(Err(error)),
        };
    let report = crate::analytics::analytics(&data, from_ms, now_ms());
    let mut answer = match serde_json::to_value(report) {
        Ok(value) => value,
        Err(error) => return reply(Err(error.to_string())),
    };
    answer["range"] = json!(range.as_str());
    answer["skipped_lines"] = json!(data.skipped_lines);
    answer["dropped_writes"] = info["dropped"].clone();
    for key in ["network", "account", "mode"] {
        answer[key] = info[key].clone();
    }
    reply(Ok(answer))
}

/// The ANALYTICS calendar of a range as CSV, one row per UTC day.
async fn analytics_csv(
    State(state): State<Shared>,
    axum::extract::Query(query): axum::extract::Query<JournalQuery>,
) -> Response {
    let (info, data, range, from_ms) =
        match read_journal_at(&state, query.range.as_deref(), query.start_h).await {
            Ok(read) => read,
            Err(error) => return reply(Err(error)),
        };
    let report = crate::analytics::analytics(&data, from_ms, now_ms());
    let stamp = core::utc_iso(now_ms()).replace([':', '-'], "");
    let filename = format!(
        "kerf-days-{}-{}-{}.csv",
        info["network"].as_str().unwrap_or("desk"),
        range.as_str(),
        &stamp[..15]
    );
    Response::builder()
        .header(CONTENT_TYPE, "text/csv; charset=utf-8")
        .header(
            axum::http::header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{filename}\""),
        )
        .header(CACHE_CONTROL, "no-store")
        .body(Body::from(crate::analytics::days_csv(&report)))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// Export CSV: the journal's fills of a range, as a download the browser saves locally.
async fn journal_csv(
    State(state): State<Shared>,
    axum::extract::Query(query): axum::extract::Query<JournalQuery>,
) -> Response {
    let (info, data, range, from_ms) =
        match read_journal_at(&state, query.range.as_deref(), query.start_h).await {
            Ok(read) => read,
            Err(error) => return reply(Err(error)),
        };
    let stamp = core::utc_iso(now_ms()).replace([':', '-'], "");
    let filename = format!(
        "kerf-journal-{}-{}-{}.csv",
        info["network"].as_str().unwrap_or("desk"),
        range.as_str(),
        &stamp[..15]
    );
    Response::builder()
        .header(CONTENT_TYPE, "text/csv; charset=utf-8")
        .header(
            axum::http::header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{filename}\""),
        )
        .header(CACHE_CONTROL, "no-store")
        .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Body::from(data.csv(from_ms)))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

#[derive(Deserialize)]
struct DrillBody {
    #[serde(default = "default_drill_ms")]
    hold_ms: u64,
}

fn default_drill_ms() -> u64 {
    6_000
}

/// Reconnect drill: market data off for a few seconds, then back (stale guard + re-sync).
async fn drill_reconnect(State(state): State<Shared>, Json(body): Json<DrillBody>) -> Response {
    ask(
        &state,
        ApiRequest::DrillReconnect {
            hold_ms: body.hold_ms,
        },
    )
    .await
}

async fn dismiss(State(state): State<Shared>, Json(body): Json<IdBody>) -> Response {
    ask(&state, ApiRequest::Dismiss { id: body.id }).await
}

/// Lets a second launch recognize a running KERF (and open it instead of failing on the port).
async fn health(State(state): State<Shared>) -> Response {
    // `stopping`: a second start that finds the port taken waits for a desk that is quitting
    Json(json!({
        "app": "kerf",
        "version": env!("CARGO_PKG_VERSION"),
        "stopping": state.stopping.load(Ordering::SeqCst),
    }))
    .into_response()
}

/// Tells every window of the desk that the engine stops on purpose (QUIT ENGINE in any of them,
/// Ctrl+C in the console, the window's own close). A window that hears it shows its stopped
/// screen and asks for nothing more; one that only saw its connection end would take it for a
/// crash, knock on the closed port once a second and fill the browser's log with refusals.
pub(crate) fn say_engine_quit(state: &AppState) {
    let _ = state
        .ui
        .send(Arc::from(json!({ "t": "engine_quit" }).to_string()));
}

/// QUIT ENGINE: pulls the resting orders, disarms the dead man's switch and ends the process.
/// Exchange stops stay on Hyperliquid: they protect positions while KERF is closed.
async fn quit(State(state): State<Shared>) -> Response {
    // From here on nothing new starts; the engines are stopped once the server has stopped.
    state.stopping.store(true, Ordering::SeqCst);
    say_engine_quit(&state);
    let shared = state.clone();
    tokio::spawn(async move {
        // Let this response reach the browser first.
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        shared.quit.notify_one();
    });
    reply(Ok(json!({ "stopping": true })))
}

#[derive(Deserialize)]
struct ArmBody {
    on: bool,
}

async fn oneclick_arm(State(state): State<Shared>, Json(body): Json<ArmBody>) -> Response {
    ask(&state, ApiRequest::OneClickArm { on: body.on }).await
}

#[derive(Deserialize)]
struct OneClickBody {
    coin: String,
    is_buy: bool,
    px: f64,
    usd: f64,
    #[serde(default)]
    reduce_only: bool,
}

async fn oneclick_order(
    State(state): State<Shared>,
    Strict(body): Strict<OneClickBody>,
) -> Response {
    ask(
        &state,
        ApiRequest::OneClickOrder {
            coin: body.coin,
            is_buy: body.is_buy,
            px: body.px,
            usd: body.usd,
            reduce_only: body.reduce_only,
        },
    )
    .await
}

#[derive(Deserialize)]
struct LevelBody {
    coin: String,
    px: f64,
}

async fn oneclick_cancel_level(
    State(state): State<Shared>,
    Json(body): Json<LevelBody>,
) -> Response {
    ask(
        &state,
        ApiRequest::OneClickCancelLevel {
            coin: body.coin,
            px: body.px,
        },
    )
    .await
}

#[derive(Deserialize)]
struct AccountSaveBody {
    name: String,
    address: String,
}

/// Saves a named account (or renames a saved one). It becomes the active one only if none was
/// and nothing is running; otherwise it is just added to the list (switch to it later).
async fn accounts_save(State(state): State<Shared>, Json(body): Json<AccountSaveBody>) -> Response {
    // On the locked core: whether anything runs decides whether the account becomes the active
    // one, and nothing can start before that switch is done.
    let mut slot = match desks_api::hold_core(&state).await {
        Ok(slot) => slot,
        Err(error) => return reply(Err(error)),
    };
    let network = slot.network;
    let idle = blockers_of(&state, &slot).await.is_ok() && !state.stopping.load(Ordering::SeqCst);
    let mut activated = false;
    let saved = edit_config(&state, |cfg| {
        let before = cfg.account(network).account_address.clone();
        cfg.save_account(network, &body.name, &body.address)?;
        activated = cfg.account(network).account_address != before;
        if activated && !idle {
            // Never switch accounts under running tasks: keep the new one in the list only.
            cfg.account_mut(network).account_address = before;
            activated = false;
        }
        Ok(())
    });
    match saved {
        Ok(before) if activated => reply(swap_account(&state, &mut slot, before).await),
        Ok(_) => {
            let accounts = state
                .cfg
                .read()
                .map(|cfg| cfg.accounts(network))
                .unwrap_or_default();
            reply(ask_held(&slot, ApiRequest::SetAccounts(accounts)).await)
        }
        Err(error) => reply(Err(error)),
    }
}

#[derive(Deserialize)]
struct AddressBody {
    address: String,
}

/// The folder of the config, where the layouts are kept.
fn config_dir(state: &Shared) -> Result<std::path::PathBuf, String> {
    state
        .cfg
        .read()
        .map(|c| c.dir())
        .map_err(|_| "config lock poisoned".to_string())
}

async fn layouts_answer(
    work: impl FnOnce() -> Result<Vec<crate::layouts::SavedLayout>, String> + Send + 'static,
) -> Response {
    let done = tokio::task::spawn_blocking(work)
        .await
        .unwrap_or_else(|_| Err("the layouts could not be read".into()));
    reply(done.map(|layouts| json!({ "layouts": layouts })))
}

/// The named layouts saved next to the config.
async fn layouts_list(State(state): State<Shared>) -> Response {
    let dir = match config_dir(&state) {
        Ok(dir) => dir,
        Err(error) => return reply(Err(error)),
    };
    let done = tokio::task::spawn_blocking(move || crate::layouts::load(&dir)).await;
    match done {
        Ok((layouts, note)) => reply(Ok(json!({ "layouts": layouts, "note": note }))),
        Err(_) => reply(Err("the layouts could not be read".into())),
    }
}

#[derive(Deserialize)]
struct LayoutBody {
    name: String,
    #[serde(default)]
    layout: Value,
    /// the new name, for a rename
    #[serde(default)]
    to: String,
}

async fn layouts_rename(State(state): State<Shared>, Json(body): Json<LayoutBody>) -> Response {
    match config_dir(&state) {
        Ok(dir) => layouts_answer(move || crate::layouts::rename(&dir, &body.name, &body.to)).await,
        Err(error) => reply(Err(error)),
    }
}

/// What the page keeps across restarts (hotkeys, the chart's switches, how Setup is shown), by
/// section, from `kerf-prefs.json` next to the config.
async fn prefs_get(State(state): State<Shared>) -> Response {
    let dir = match config_dir(&state) {
        Ok(dir) => dir,
        Err(error) => return reply(Err(error)),
    };
    let done = tokio::task::spawn_blocking(move || crate::prefs::load(&dir)).await;
    match done {
        Ok((sections, note)) => {
            let mut view = crate::prefs::view(&sections);
            view["note"] = json!(note);
            reply(Ok(view))
        }
        Err(_) => reply(Err("the settings could not be read".into())),
    }
}

#[derive(Deserialize)]
struct PrefsBody {
    section: String,
    #[serde(default)]
    value: Value,
}

/// Stores one section and tells every window of the desk (`{"t":"prefs", ...}`).
async fn prefs_save(State(state): State<Shared>, Json(body): Json<PrefsBody>) -> Response {
    let dir = match config_dir(&state) {
        Ok(dir) => dir,
        Err(error) => return reply(Err(error)),
    };
    let done =
        tokio::task::spawn_blocking(move || crate::prefs::save(&dir, &body.section, body.value))
            .await
            .unwrap_or_else(|_| Err("the settings could not be saved".into()));
    reply(done.map(|sections| {
        let view = crate::prefs::view(&sections);
        let mut push = view.clone();
        push["t"] = json!("prefs");
        let _ = state.ui.send(Arc::from(push.to_string()));
        view
    }))
}

async fn layouts_save(State(state): State<Shared>, Json(body): Json<LayoutBody>) -> Response {
    match config_dir(&state) {
        Ok(dir) => {
            layouts_answer(move || crate::layouts::save(&dir, &body.name, body.layout, now_ms()))
                .await
        }
        Err(error) => reply(Err(error)),
    }
}

async fn layouts_remove(State(state): State<Shared>, Json(body): Json<LayoutBody>) -> Response {
    match config_dir(&state) {
        Ok(dir) => layouts_answer(move || crate::layouts::remove(&dir, &body.name)).await,
        Err(error) => reply(Err(error)),
    }
}

/// A second launch asks the running desk to bring its window to the front.
async fn window_show(State(state): State<Shared>) -> Response {
    match state.shell.get() {
        Some(link) => {
            link(crate::window::ShellCommand::Show);
            reply(Ok(json!({ "shown": true })))
        }
        None => (
            StatusCode::CONFLICT,
            Json(json!({ "ok": false, "error": "this desk has no window of its own" })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct NotificationsBody {
    mode: crate::window::NotifyMode,
}

/// Desktop notifications: `off` (none at all), `critical` (the default: critical alerts only)
/// or `all` (every alert and every fill). Kept in `[window]` of kerf.toml and in force at once,
/// for the desk's window and for every page that shows the choice.
async fn window_notifications(
    State(state): State<Shared>,
    Json(body): Json<NotificationsBody>,
) -> Response {
    if let Err(error) = edit_config(&state, |cfg| {
        cfg.window.set_notify_mode(body.mode);
        Ok(())
    }) {
        return reply(Err(error));
    }
    crate::window::set_notify_mode(body.mode);
    // every page hears the choice with the hello that follows
    let _ = state.core.read().await.request(ApiRequest::Resync).await;
    reply(Ok(
        json!({ "mode": body.mode, "window": crate::window::hello_view() }),
    ))
}

/// One notification on request, to see what the desk's look like (its name, its logo) and that
/// the system shows them. Only the desk's own window can send one.
async fn window_notifications_test(State(state): State<Shared>) -> Response {
    match state.shell.get() {
        Some(link) => {
            link(crate::window::ShellCommand::NotifyProbe);
            reply(Ok(json!({ "sent": true })))
        }
        None => reply(Err(
            "System notifications come from the KERF window. This desk runs without one (a browser tab or headless).".into(),
        )),
    }
}

#[derive(Deserialize, Default)]
struct BrowserBody {
    /// a part of the desk to open there: "setup" (the browser wallet signs in Setup)
    #[serde(default)]
    page: Option<String>,
}

/// Opens the desk, signed in, in the system browser: a browser wallet extension (Setup's
/// approvals) lives there, never in the desk's own window.
async fn window_browser(State(state): State<Shared>, body: Option<Json<BrowserBody>>) -> Response {
    let page = body.map(|Json(b)| b).unwrap_or_default().page;
    let anchor = match page.as_deref() {
        None => "",
        Some("setup") => "#setup",
        Some(other) => {
            return reply(Err(format!(
                "unknown page {:?}: the browser opens the desk or its Setup",
                other.chars().take(32).collect::<String>()
            )))
        }
    };
    let url = format!("{}{anchor}", state.session.sign_in_url(state.addr));
    crate::app::open_in_browser(&url);
    reply(Ok(json!({ "opened": true })))
}

#[derive(Deserialize, Default)]
struct ConnectLinkBody {
    /// `false`: nothing is opened, the link itself is answered (Copy Link)
    #[serde(default)]
    open: Option<bool>,
}

/// The desk's own window -> Connect wallet: a one-time link for the system browser, opened there
/// (see [`ConnectLinks`]). The page that asked never sees the link - unless it asked for exactly
/// that (`{"open": false}`, the wizard's Copy Link, for when no browser opened): then nothing is
/// opened and the person carries the link to the browser by hand. It is the same one-time,
/// ten-minute link either way, and only the signed-in desk can ask for it.
async fn onboarding_connect_link(
    State(state): State<Shared>,
    body: Option<Json<ConnectLinkBody>>,
) -> Response {
    if state.stopping.load(Ordering::SeqCst) {
        return reply(Err(STOPPING.into()));
    }
    let open = body.and_then(|Json(body)| body.open).unwrap_or(true);
    let token = state.connect_links.issue(now_ms());
    let url = format!("http://{}/connect-wallet?token={token}", state.addr);
    let mut answer = json!({
        "opened": open,
        "expires_s": CONNECT_LINK_TTL_MS / 1_000,
        "page": "/connect-wallet",
    });
    if open {
        (state.opener)(&url);
    } else {
        answer["url"] = json!(url);
    }
    reply(Ok(answer))
}

/// `POST /api/onboarding/check`: the agent's approval and the builder fee, read from Hyperliquid
/// now (the wizard's "Already approved? Check status"): `{"account", "agent", "agent_approved",
/// "fee_approved"}`, each `null` while it could not be read. A fresh `hello` follows.
async fn onboarding_check(State(state): State<Shared>) -> Response {
    ask(&state, ApiRequest::OnboardingCheck).await
}

/// `POST /api/markets/refresh` (the MARKETS panel's Refresh Markets): every dex discovered again
/// now, whatever the ten-minute clocks say: `{"markets", "added", "added_coins", "removed",
/// "read_ms"}`; `read_ms` is how long the read took, in milliseconds (until 1.2.2 it was the
/// time of day the read ended at). New listings can be traded at once; the `markets` push follows.
async fn markets_refresh(State(state): State<Shared>) -> Response {
    ask(&state, ApiRequest::RefreshMarkets).await
}

/// What a used, expired or unknown connection link shows.
const CONNECT_LINK_GONE: &str = "<!doctype html><meta charset=utf-8><title>KERF</title>\
<body style=\"background:#090a0c;color:#d4d8dc;font:14px ui-monospace,monospace;padding:40px\">\
<h2>This link is used up</h2><p>A wallet connection link works once, for ten minutes. In KERF, \
press Connect wallet again: it opens a new one here.</p></body>";

/// `/connect-wallet?token=<token>` in the system browser: a live token signs the browser in and
/// opens the wallet page (`/#connect-wallet`); anything else gets a page that says why.
async fn connect_wallet(State(state): State<Shared>, request: Request) -> Response {
    let token = request
        .uri()
        .query()
        .and_then(|query| {
            query
                .split('&')
                .find_map(|pair| pair.strip_prefix("token="))
        })
        .unwrap_or_default();
    if !token.is_empty() && token.len() <= 128 && state.connect_links.redeem(token, now_ms()) {
        return state.session.sign_in_to("/#connect-wallet");
    }
    Response::builder()
        .status(StatusCode::FORBIDDEN)
        .header(CONTENT_TYPE, "text/html; charset=utf-8")
        .header(CACHE_CONTROL, "no-store")
        .header(CONTENT_SECURITY_POLICY, CONTENT_SECURITY_POLICY_VALUE)
        .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(REFERRER_POLICY, "no-referrer")
        .body(Body::from(CONNECT_LINK_GONE))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// Switches the account on screen. The desk that leaves the screen keeps running in the
/// background when it has work to finish or takes part in the copy (`desks_api::switch_account`),
/// so orders never get mixed up between accounts and nothing is left without its engine.
async fn accounts_select(State(state): State<Shared>, Json(body): Json<AddressBody>) -> Response {
    reply(desks_api::switch_account(&state, &body.address).await)
}

/// Equity, margin and open positions of every saved account of this network.
async fn accounts_overview(State(state): State<Shared>) -> Response {
    ask(&state, ApiRequest::AccountsOverview).await
}

#[derive(Deserialize)]
struct DiscoverBody {
    master: String,
}

/// The sub-accounts of `master`, to save them.
async fn accounts_discover(
    State(state): State<Shared>,
    Json(body): Json<DiscoverBody>,
) -> Response {
    match Address::from_hex(&body.master) {
        Ok(master) => {
            let mut answer = state
                .core
                .read()
                .await
                .request(ApiRequest::SubAccounts { master })
                .await;
            // which of them the Multi-Account Desk holds already is the API layer's to say
            if let Ok(view) = answer.as_mut() {
                desks_api::mark_in_group(&state, view).await;
            }
            reply(answer)
        }
        Err(_) => reply(Err(format!(
            "{:?} is not an account address (0x followed by 40 hex digits)",
            body.master.chars().take(64).collect::<String>()
        ))),
    }
}

async fn accounts_remove(State(state): State<Shared>, Json(body): Json<AddressBody>) -> Response {
    let network = state.core.read().await.network;
    let saved = (|| -> Result<Vec<crate::config::SavedAccount>, String> {
        let mut cfg = state.cfg.write().map_err(|_| "config lock poisoned")?;
        cfg.remove_account(network, &body.address)
            .map_err(|e| format!("{e:#}"))?;
        cfg.save().map_err(|e| format!("{e:#}"))?;
        Ok(cfg.accounts(network))
    })();
    match saved {
        Ok(accounts) => ask(&state, ApiRequest::SetAccounts(accounts)).await,
        Err(error) => reply(Err(error)),
    }
}

#[derive(Deserialize)]
struct SessionBody {
    network: Option<Network>,
    exec_mode: Option<ExecMode>,
    /// the network the page shows: required to go LIVE
    expect_network: Option<Network>,
    /// the account the page named when it asked to go LIVE: required to go LIVE, and it must be
    /// the one the desk trades (empty: the desk has no account bound)
    #[serde(default)]
    expect_account: Option<String>,
}

/// The header's network and mode switches. A network chosen here holds for this session; it is
/// also kept on file, and a LIVE start without `--network` is refused when it disagrees with
/// kerf.toml (see `Config::live_start_network`). A PAPER start does not follow it.
async fn session(State(state): State<Shared>, Json(body): Json<SessionBody>) -> Response {
    if body.exec_mode == Some(ExecMode::Live) {
        return reply(go_live(&state, body).await);
    }
    let (current, current_mode) = {
        let core = state.core.read().await;
        (core.network, core.exec_mode)
    };
    let network = body.network.unwrap_or(current);
    // A network switch never carries LIVE along: the other network comes up in PAPER and goes
    // LIVE only through its own confirmation, which names that network.
    let mode = match body.exec_mode {
        Some(mode) => mode,
        None if network != current => ExecMode::Paper,
        None => current_mode,
    };
    reply(restart_remembering(&state, network, mode, network != current).await)
}

/// The header's switch to LIVE. The question the person answered named a network and an account,
/// and the page sends both: the desk goes LIVE on those or not at all. They are held to the desk
/// under the lock every switch takes, the account's own switch too, and that lock is kept until
/// the LIVE core runs: nothing moves the desk to another account between the look and the switch.
/// A desk with no account bound is named by an empty `expect_account`; the switch then answers
/// what is missing, as it always did.
async fn go_live(state: &Shared, body: SessionBody) -> Result<Value, String> {
    let mut slot = lock_idle_core(state).await?;
    let network = slot.network;
    if body.network.is_some_and(|asked| asked != network) {
        return Err("switch the network first, then go LIVE: one confirmation, one change".into());
    }
    same_network(body.expect_network, network, "going LIVE")?;
    let active = state
        .cfg
        .read()
        .map_err(|_| "config lock poisoned")?
        .account_address(network)
        .map(|address| address.to_hex());
    match (body.expect_account.as_deref().map(str::trim), active.as_deref()) {
        (Some(""), None) => {}
        (Some(shown), None) => {
            return Err(format!(
                "account mismatch: this page shows {shown} but the desk has no account bound - reload the desk before going LIVE"
            ))
        }
        (shown, active) => same_account(shown, active.unwrap_or_default(), "going LIVE")?,
    }
    // an agent Hyperliquid does not list for the account: the switch says so instead of
    // coming up LIVE with every order refused
    if slot.exec_mode != ExecMode::Live {
        agent_allows_live(&slot).await?;
    }
    swap_core(state, &mut slot, network, ExecMode::Live, false, || {}).await
}

/// The word the page has the user type before the mainnet lock opens.
const UNLOCK_WORD: &str = "LIVE";

#[derive(Deserialize)]
struct UnlockBody {
    /// the word the user typed: it must be `LIVE`
    #[serde(default)]
    confirm: String,
    /// the network the page shows
    expect_network: Option<Network>,
    /// the account the page shows: the one the lock is opened for
    expect_account: Option<String>,
    /// switch to LIVE in the same call (a new core, no restart of the application)
    #[serde(default)]
    go_live: bool,
}

/// What an answer about the mainnet lock carries on top of the mode fields.
fn latch_answer(mut summary: Value, open: bool) -> Value {
    summary["allow_mainnet_live"] = json!(open);
    summary
}

/// Tells the running core that the lock on file changed (it started from the config as it was)
/// and keeps the handle's own list of blockers in step with it.
async fn tell_latch(slot: &mut CoreHandle, open: bool, changed: bool) -> Result<Value, String> {
    let answer = ask_held(slot, ApiRequest::MainnetLatch { open, changed }).await?;
    if let Some(list) = answer["live_blockers"].as_array() {
        // the handle keeps what a start decides on; the agent's approval is the core's to say
        slot.live_blockers = list
            .iter()
            .filter_map(|blocker| blocker.as_str().map(String::from))
            .filter(|blocker| blocker != crate::core::AGENT_NOT_APPROVED)
            .collect();
    }
    Ok(answer)
}

/// Opens the mainnet lock from the desk: `allow_mainnet_live = true` is written into the active
/// kerf.toml (atomically) and, with `go_live`, the desk switches to LIVE in the same call,
/// without a restart. The page must name what it showed when the user confirmed: the word LIVE,
/// the network and the account. Only the desk's own page reaches this route (the UI session);
/// the automation API and MCP have no such call. A new core that cannot start puts the lock back.
async fn live_unlock(State(state): State<Shared>, Json(body): Json<UnlockBody>) -> Response {
    reply(unlock_mainnet(&state, body).await)
}

async fn unlock_mainnet(state: &Shared, body: UnlockBody) -> Result<Value, String> {
    if body.confirm != UNLOCK_WORD {
        return Err(format!(
            "type {UNLOCK_WORD} to confirm: the word was {:?}",
            body.confirm.chars().take(16).collect::<String>()
        ));
    }
    // Going LIVE replaces the core: nothing may be running on the old one. Opening the lock alone
    // changes nothing an engine could notice.
    let mut slot = if body.go_live {
        lock_idle_core(state).await?
    } else {
        desks_api::hold_core(state).await?
    };
    let network = slot.network;
    same_network(body.expect_network, network, "unlocking LIVE")?;
    if !network.is_mainnet() {
        return Err(
            "the mainnet lock is only unlocked on mainnet: switch the network to MAINNET first"
                .into(),
        );
    }
    let active = active_account(state, network, "unlocking LIVE")?;
    same_account(body.expect_account.as_deref(), &active, "unlocking LIVE")?;
    if body.go_live && slot.exec_mode != ExecMode::Live {
        agent_allows_live(&slot).await?;
    }
    let before = edit_config(state, |cfg| {
        cfg.allow_mainnet_live = true;
        Ok(())
    })?;
    let was_open = before.allow_mainnet_live;
    if body.go_live {
        let summary = swap_core(state, &mut slot, network, ExecMode::Live, false, || {
            put_back(state, |cfg| cfg.allow_mainnet_live = was_open)
        })
        .await?;
        // the new core started with the lock open: the line of who opened it goes in its log
        let _ = tell_latch(&mut slot, true, !was_open).await;
        Ok(latch_answer(summary, true))
    } else {
        tell_latch(&mut slot, true, !was_open).await
    }
}

/// Closes the mainnet lock again in one call: `allow_mainnet_live = false` on file, and a desk
/// that is LIVE on mainnet comes back in PAPER (a new core; nothing may be running on the old
/// one, as for the PAPER switch). A desk on testnet or in PAPER keeps its core.
async fn live_lock(State(state): State<Shared>) -> Response {
    reply(lock_mainnet(&state).await)
}

async fn lock_mainnet(state: &Shared) -> Result<Value, String> {
    let mut slot = desks_api::hold_core(state).await?;
    let network = slot.network;
    let leaves_live = network.is_mainnet() && slot.exec_mode == ExecMode::Live;
    if leaves_live {
        desks_api::screen_out_of_copy(state).await?;
        blockers_of(state, &slot).await?;
        if state.stopping.load(Ordering::SeqCst) {
            return Err(STOPPING.into());
        }
    }
    let before = edit_config(state, |cfg| {
        cfg.allow_mainnet_live = false;
        Ok(())
    })?;
    let was_open = before.allow_mainnet_live;
    if leaves_live {
        let summary = swap_core(state, &mut slot, network, ExecMode::Paper, false, || {
            put_back(state, |cfg| cfg.allow_mainnet_live = was_open)
        })
        .await?;
        let _ = tell_latch(&mut slot, false, was_open).await;
        Ok(latch_answer(summary, false))
    } else {
        tell_latch(&mut slot, false, was_open).await
    }
}

/// The account's Volume-Tiered VIP tier, and the builder fee KERF puts on its next order.
async fn fee_tier(State(state): State<Shared>) -> Response {
    ask(&state, ApiRequest::FeeTier).await
}

#[derive(Deserialize)]
struct ReferralBody {
    code: String,
}

/// Binds the referral code KERF to the account through the approved agent (live only), and
/// answers the tier read again. The desk's own page only: it is not on the automation API.
async fn referral_apply(State(state): State<Shared>, Json(body): Json<ReferralBody>) -> Response {
    ask(&state, ApiRequest::ReferralApply { code: body.code }).await
}

#[derive(Deserialize)]
struct PreviewBody {
    address: String,
}

/// What Hyperliquid says of an address before it is saved: its role and its balance (Setup's
/// wallet step shows them as the address is typed).
async fn accounts_preview(State(state): State<Shared>, Json(body): Json<PreviewBody>) -> Response {
    match Address::from_hex(body.address.trim()) {
        Ok(address) => ask(&state, ApiRequest::AccountPreview { address }).await,
        Err(_) => reply(Err(format!(
            "{:?} is not an account address (0x followed by 40 hex digits)",
            body.address.chars().take(64).collect::<String>()
        ))),
    }
}

/// Shows the folder of the active kerf.toml in the system's file manager.
async fn config_open_folder(State(state): State<Shared>) -> Response {
    let dir = match state.cfg.read() {
        Ok(cfg) => cfg.dir(),
        Err(_) => return reply(Err("config lock poisoned".into())),
    };
    let shown = std::fs::canonicalize(&dir).unwrap_or(dir);
    reply((state.folder_opener)(&shown).map(|()| json!({ "path": shown.display().to_string() })))
}

/// Saves the network just chosen in the header (the LIVE start checks it; a PAPER start does not
/// follow it) and tells the running core what is on file now (it started from the config as it
/// was). Answers what is on file, and why the save failed if it did.
async fn remember_network(
    state: &Shared,
    core: &CoreHandle,
    network: Network,
) -> (Option<Network>, Result<(), String>) {
    let saved = match state.cfg.write() {
        Ok(mut cfg) => cfg.remember_network(network).map_err(|e| format!("{e:#}")),
        Err(_) => Err("config lock poisoned".to_string()),
    };
    let remembered = state.cfg.read().ok().and_then(|cfg| cfg.last_network);
    let _ = ask_held(core, ApiRequest::NetworkSaved(remembered)).await;
    (remembered, saved)
}

#[derive(Deserialize)]
struct AccountBody {
    address: String,
    /// come up LIVE in the same call when nothing blocks it (needs `expect_network`)
    #[serde(default)]
    go_live: bool,
    /// the network the caller means: required with `go_live`
    expect_network: Option<Network>,
}

/// Stores a (public) account address for the current network and makes it the active one. The
/// answer says which mode the desk is in afterwards and why (`mode`, `mode_reason`,
/// `live_ready`): PAPER, unless `go_live` asked for LIVE and nothing stood in its way.
async fn onboarding_account(
    State(state): State<Shared>,
    Json(body): Json<AccountBody>,
) -> Response {
    let address = match Address::from_hex(&body.address) {
        Ok(address) => address.to_hex(),
        Err(error) => return reply(Err(error.to_string())),
    };
    let mut slot = match lock_idle_core(&state).await {
        Ok(slot) => slot,
        Err(error) => return reply(Err(error)),
    };
    let network = slot.network;
    let mode = if body.go_live {
        if let Err(error) = same_network(body.expect_network, network, "going LIVE") {
            return reply(Err(error));
        }
        ExecMode::Live
    } else {
        ExecMode::Paper
    };
    let saved = edit_config(&state, |cfg| {
        let name = cfg
            .accounts(network)
            .into_iter()
            .find(|a| a.address.eq_ignore_ascii_case(&address))
            .map(|a| a.name)
            .unwrap_or_else(|| "Main".into());
        cfg.save_account(network, &name, &address)?;
        cfg.select_account(network, &address)
    });
    match saved {
        Ok(before) => reply(swap_account_as(&state, &mut slot, before, mode).await),
        Err(error) => reply(Err(error)),
    }
}

#[derive(Deserialize)]
struct AgentBody {
    #[serde(default)]
    force: bool,
}

/// Generates the agent wallet locally. The private key is written to the key file and is never
/// returned by the API; only the address is.
async fn onboarding_agent(State(state): State<Shared>, Json(body): Json<AgentBody>) -> Response {
    // The new key only takes effect with a fresh core: nothing is written before the core is
    // locked with nothing running on it.
    let mut slot = match lock_idle_core(&state).await {
        Ok(slot) => slot,
        Err(error) => return reply(Err(error)),
    };
    let network = slot.network;
    let created = (|| -> Result<(String, ReplacedAgent), String> {
        let mut cfg = state.cfg.write().map_err(|_| "config lock poisoned")?;
        if !cfg.path.exists() {
            cfg.save().map_err(|e| format!("{e:#}"))?;
        }
        let path = cfg.agent_key_path(network);
        // What a forced replacement replaces, kept until a new core has taken the new key: the
        // reference in kerf.toml, and a key file byte for byte.
        let file = match std::fs::read(&path) {
            Ok(bytes) => Some(bytes),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => {
                return Err(format!(
                    "{}: {error} (it could not be put back if the switch failed)",
                    path.display()
                ))
            }
        };
        let reference = cfg.account(network).agent_key.clone();
        let wallet = cfg
            .create_agent(network, body.force)
            .map_err(|e| format!("{e:#}"))?;
        let stored = cfg.account(network).agent_key.clone();
        Ok((
            wallet.address().to_hex(),
            ReplacedAgent {
                path,
                file,
                reference,
                stored,
            },
        ))
    })();
    let (address, before) = match created {
        Ok(created) => created,
        Err(error) => return reply(Err(error)),
    };
    // A key that no new core took up does not stay: the one before comes back as it was.
    let undo = || {
        if let Err(error) = before.put_back(&state, network) {
            tracing::warn!(
                "the agent key could not be put back after a switch that failed: {error:#}"
            );
        }
    };
    match swap_core_as(
        &state,
        &mut slot,
        network,
        ExecMode::Paper,
        false,
        false,
        undo,
    )
    .await
    {
        Ok(_) => {
            // the new key works: the one it replaced goes from its store (or its file)
            let forgotten = state
                .cfg
                .read()
                .map_err(|_| anyhow::anyhow!("config lock poisoned"))
                .and_then(|cfg| cfg.forget_agent_key(network, &before.reference));
            if let Err(error) = forgotten {
                tracing::warn!("the replaced agent key could not be removed: {error:#}");
            }
            reply(Ok(json!({ "agent": address })))
        }
        Err(error) => reply(Err(error)),
    }
}

/// The agent key a new one replaced, until a new core has taken the new one.
struct ReplacedAgent {
    path: std::path::PathBuf,
    /// the key file's bytes (`None`: there was none)
    file: Option<Vec<u8>>,
    /// `agent_key` of kerf.toml before
    reference: String,
    /// `agent_key` now (empty: the new key is in the key file)
    stored: String,
}

impl ReplacedAgent {
    fn put_back(&self, state: &Shared, network: Network) -> anyhow::Result<()> {
        if self.stored.is_empty() {
            return crate::config::put_secret_back(&self.path, self.file.as_deref());
        }
        let mut cfg = state
            .cfg
            .write()
            .map_err(|_| anyhow::anyhow!("config lock poisoned"))?;
        cfg.account_mut(network).agent_key = self.reference.clone();
        cfg.save()?;
        if self.stored != self.reference {
            let key = crate::keystore::KeyRef::parse(&self.stored)?;
            cfg.keystore().delete(&key)?;
        }
        Ok(())
    }
}

#[cfg(any(debug_assertions, feature = "dev-custom-builder"))]
#[derive(Deserialize)]
struct BuilderBody {
    address: String,
}

#[cfg(any(debug_assertions, feature = "dev-custom-builder"))]
async fn onboarding_builder(
    State(state): State<Shared>,
    Json(body): Json<BuilderBody>,
) -> Response {
    let address = if body.address.trim().is_empty() {
        String::new()
    } else {
        match Address::from_hex(&body.address) {
            Ok(address) => address.to_hex(),
            Err(error) => return reply(Err(error.to_string())),
        }
    };
    let mut slot = match lock_idle_core(&state).await {
        Ok(slot) => slot,
        Err(error) => return reply(Err(error)),
    };
    // The builder does not change who trades: LIVE stays asked for.
    let (network, mode) = (slot.network, slot.requested_mode);
    match edit_config(&state, |cfg| {
        cfg.builder.address = address;
        Ok(())
    }) {
        Ok(before) => {
            let previous = before.builder.address;
            reply(
                swap_core(&state, &mut slot, network, mode, false, || {
                    put_back(&state, |cfg| cfg.builder.address = previous)
                })
                .await,
            )
        }
        Err(error) => reply(Err(error)),
    }
}

#[derive(Deserialize)]
struct TypedDataBody {
    /// "approveAgent" or "approveBuilderFee"
    kind: String,
    /// Chain id the browser wallet is currently on (EIP-712 domain `chainId`).
    chain_id: u64,
    /// the network the page shows on the button that was clicked
    network: Option<Network>,
    /// the account the wallet signs with: its nonces come from the source every signature of
    /// that key in this process draws from
    #[serde(default)]
    signer: Option<String>,
}

/// Returns the EIP-712 payload for the browser wallet to sign. The master key stays in the
/// wallet; this process only ever sees the resulting signature.
async fn onboarding_typed_data(
    State(state): State<Shared>,
    Json(body): Json<TypedDataBody>,
) -> Response {
    let network = state.core.read().await.network;
    let built = (|| -> Result<Value, String> {
        same_network(body.network, network, "approving")?;
        let cfg = state.cfg.read().map_err(|_| "config lock poisoned")?;
        let nonce = match body.signer.as_deref() {
            Some(signer) => hl_core::client::nonces_for(
                &Address::from_hex(signer)
                    .map_err(|_| format!("signer {signer:?} is not an address"))?,
            )
            .next(),
            None => now_ms(),
        };
        let payload = match body.kind.as_str() {
            "approveAgent" => {
                let agent = cfg
                    .load_agent(network)
                    .map_err(|e| format!("{e:#}"))?
                    .ok_or("generate the agent wallet first")?;
                ApproveAgent {
                    agent_address: agent.address(),
                    agent_name: Some(cfg.agent_name(now_ms())),
                    nonce,
                }
                .payload(network, body.chain_id)
            }
            "approveBuilderFee" => {
                let builder = cfg.builder_config();
                let address = builder
                    .address
                    .filter(|_| builder.is_active())
                    .ok_or("no builder address configured")?;
                ApproveBuilderFee {
                    max_fee_rate: builder.max_fee_rate_string(),
                    builder: address,
                    nonce,
                }
                .payload(network, body.chain_id)
            }
            other => return Err(format!("unknown kind '{other}'")),
        };
        Ok(
            json!({ "typed_data": payload.typed_data_json(), "action": payload.action, "nonce": payload.nonce, "network": network }),
        )
    })();
    reply(built)
}

#[derive(Deserialize)]
struct SubmitBody {
    action: Value,
    nonce: u64,
    /// 65-byte `r || s || v` hex string from `eth_signTypedData_v4`
    signature: String,
    /// the network the page showed when the approval was confirmed
    network: Option<Network>,
}

/// What an approval may be: for the engine's network (the action names its own chain, and the
/// wallet signed exactly that), and for nothing but this desk's agent wallet or this build's
/// builder at the published maximum fee. The page shows the same network (`shown`).
fn check_approval(
    action: &Value,
    shown: Option<Network>,
    engine: Network,
    agent: Option<Address>,
    builder: &hl_core::builder::BuilderConfig,
) -> Result<(), String> {
    same_network(shown, engine, "approving")?;
    let chain = action["hyperliquidChain"].as_str().unwrap_or_default();
    if chain != engine.hyperliquid_chain() {
        return Err(format!(
            "{NETWORK_MISMATCH} this approval was signed for {} but the engine runs on {} - nothing was sent",
            if chain.is_empty() { "no network" } else { chain },
            engine.hyperliquid_chain()
        ));
    }
    let address = |field: &str| {
        action[field]
            .as_str()
            .and_then(|text| Address::from_hex(text).ok())
    };
    match action["type"].as_str().unwrap_or_default() {
        "approveAgent" => match (address("agentAddress"), agent) {
            (Some(asked), Some(ours)) if asked == ours => Ok(()),
            (_, None) => Err("generate the agent wallet first".into()),
            _ => Err(
                "this approval is for another agent wallet than this desk's - nothing was sent"
                    .into(),
            ),
        },
        "approveBuilderFee" => {
            let ours = builder
                .address
                .filter(|_| builder.is_active())
                .ok_or("no builder address configured")?;
            if address("builder") != Some(ours) {
                return Err(
                    "this approval is for another builder than this build's - nothing was sent"
                        .into(),
                );
            }
            if action["maxFeeRate"].as_str() != Some(builder.max_fee_rate_string().as_str()) {
                return Err(format!(
                    "this approval asks for another maximum fee than {} - nothing was sent",
                    builder.max_fee_rate_string()
                ));
            }
            Ok(())
        }
        _ => Err("only approveAgent and approveBuilderFee can be submitted here".into()),
    }
}

/// Forwards a wallet-signed onboarding action to Hyperliquid. Only the two approval actions are
/// accepted, so this endpoint cannot be used to relay anything else (e.g. a withdrawal).
async fn onboarding_submit(State(state): State<Shared>, Json(body): Json<SubmitBody>) -> Response {
    let network = state.core.read().await.network;
    let kind = body.action["type"].as_str().unwrap_or_default().to_string();
    if kind != "approveAgent" && kind != "approveBuilderFee" {
        return reply(Err(
            "only approveAgent and approveBuilderFee can be submitted here".into(),
        ));
    }
    let checked = (|| -> Result<(), String> {
        let cfg = state.cfg.read().map_err(|_| "config lock poisoned")?;
        let agent = cfg
            .load_agent(network)
            .map_err(|e| format!("{e:#}"))?
            .map(|wallet| wallet.address());
        check_approval(
            &body.action,
            body.network,
            network,
            agent,
            &cfg.builder_config(),
        )
    })();
    if let Err(error) = checked {
        return reply(Err(error));
    }
    // an approval is not an order or a cancel: it waits while an algorithm works (`core_priority.rs`)
    let held = state
        .core
        .read()
        .await
        .request(ApiRequest::NonTradingCheck { kind: kind.clone() })
        .await;
    if let Err(hold) = held {
        return reply(Err(hold));
    }
    let result = async {
        let signature = Signature::from_rpc_hex(&body.signature).map_err(|e| e.to_string())?;
        let client = HlClient::new(network).map_err(|e| e.to_string())?;
        client
            .post_signed(body.action, body.nonce, &signature)
            .await
            .map_err(|e| e.to_string())
    }
    .await;
    if result.is_ok() {
        let _ = state
            .core
            .read()
            .await
            .request(ApiRequest::RefreshOnboarding)
            .await;
        // approved in the browser: the desk's own window comes to the front, showing the account
        if let Some(shell) = state.shell.get() {
            shell(crate::window::ShellCommand::Show);
        }
    }
    reply(result)
}

#[path = "api_desks.rs"]
pub(crate) mod desks_api;

#[path = "api_script.rs"]
pub(crate) mod script_api;

/// The UI may load code and data from this local server only (no CDN, fonts, analytics or other
/// connections), and the browser enforces it.
pub const CONTENT_SECURITY_POLICY_VALUE: &str =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
img-src 'self' data:; font-src 'self'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; \
frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'";

/// What a browser without the session gets instead of the desk.
const SIGN_IN_PAGE: &str = "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>KERF</title>\
<body style=\"background:#090a0c;color:#d4d8dc;font:15px system-ui,sans-serif;padding:48px;max-width:680px\">\
<h2>KERF</h2><p>Open KERF by starting it again (or run <code>kerf attach</code>): it opens this page signed in.</p>\
<p style=\"color:#9ca4ae\">Started with <code>--no-open</code>? The signed-in address is printed in its console. \
kerf.exe with <code>open_browser = false</code> writes it to kerf.log, next to kerf.toml.</p></body></html>";

/// A signed-in browser that opened an old sign-in address (history, a bookmark): straight to the
/// desk, its session unchanged.
fn to_desk() -> Response {
    Response::builder()
        .status(StatusCode::SEE_OTHER)
        .header(LOCATION, "/")
        .header(CACHE_CONTROL, "no-store")
        .header(REFERRER_POLICY, "no-referrer")
        .body(Body::empty())
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn sign_in_page() -> Response {
    Response::builder()
        .status(StatusCode::UNAUTHORIZED)
        .header(CONTENT_TYPE, "text/html; charset=utf-8")
        .header(CACHE_CONTROL, "no-store")
        .header(CONTENT_SECURITY_POLICY, CONTENT_SECURITY_POLICY_VALUE)
        .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(REFERRER_POLICY, "no-referrer")
        .body(Body::from(SIGN_IN_PAGE))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn static_asset(State(state): State<Shared>, request: Request) -> Response {
    let uri = request.uri();
    let path = uri.path().trim_start_matches('/');
    // Sign-in: the launcher opens `/?k=<secret>`.
    if path.is_empty() {
        if let Some(key) = uri
            .query()
            .and_then(|query| query.split('&').find_map(|pair| pair.strip_prefix("k=")))
        {
            return if state.session.matches(key) {
                state.session.sign_in()
            } else if state.session.accepts(request.headers()) {
                to_desk()
            } else {
                sign_in_page()
            };
        }
    }
    let path = if path.is_empty() { "index.html" } else { path };
    let (file, served_path) = match ui_asset(path) {
        Some(file) => (Some(file), path),
        // Unknown paths fall back to the single-page app shell.
        None => (ui_asset("index.html"), "index.html"),
    };
    // The app itself only for the signed-in browser; its scripts, styles and icons stay public.
    if served_path == "index.html" && !state.session.accepts(request.headers()) {
        return sign_in_page();
    }
    let Some(file) = file else {
        return (
            StatusCode::NOT_FOUND,
            "UI is not built. Run `npm run build` in ui/ and rebuild.",
        )
            .into_response();
    };
    let mime = content_type(served_path);
    let cache = if served_path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    let response = Response::builder()
        .header(CONTENT_TYPE, mime)
        .header(CACHE_CONTROL, cache)
        .header(CONTENT_SECURITY_POLICY, CONTENT_SECURITY_POLICY_VALUE)
        .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(REFERRER_POLICY, "no-referrer")
        .header(VARY, "accept-encoding");
    let response = if accepts_gzip(request.headers()) {
        response
            .header(CONTENT_ENCODING, "gzip")
            .body(Body::from(file))
    } else {
        match gunzip(file) {
            Ok(plain) => response.body(Body::from(plain)),
            Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        }
    };
    response.unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// A desk over an offline core, listening (as far as the checks know) on `addr` (tests).
#[cfg(test)]
pub(crate) fn offline_state(cfg: Config, addr: SocketAddr) -> Shared {
    let ext = crate::ext_api::ExtRuntime::new(&cfg);
    let core = crate::core::spawn_offline(ext.link());
    let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
    offline_desk(AppState::new(cfg, core, ui, ext, addr))
}

/// `offline_state` whose core knows the config folder (`cfg.path`): what a route that writes next to
/// the config (the theme, the layouts, the proposals' own files) is tested with, in a folder of the
/// test's own and not in the folder the tests run in.
#[cfg(test)]
pub(crate) fn offline_state_in(cfg: Config, addr: SocketAddr) -> Shared {
    let ext = crate::ext_api::ExtRuntime::new(&cfg);
    let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
    let core = crate::core::spawn_offline_as(
        cfg.clone(),
        Network::Testnet,
        ExecMode::Paper,
        ui.clone(),
        ext.link(),
    )
    .expect("an offline core");
    offline_desk(AppState::new(cfg, core, ui, ext, addr))
}

#[cfg(test)]
fn offline_desk(mut state: AppState) -> Shared {
    // a switch of account, network or mode starts another offline core, never a real one
    state.spawn_core = crate::core::spawn_offline_as;
    // nothing opens a browser in a test
    state.opener = |url| {
        OPENED
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(url.to_string())
    };
    state.folder_opener = |dir| {
        OPENED
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(format!("folder:{}", dir.display()));
        Ok(())
    };
    Arc::new(state)
}

/// What test desks would have opened in the system browser (each test's desk has a port of its
/// own, which the URL names).
#[cfg(test)]
pub(crate) static OPENED: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

#[path = "api_cost.rs"]
pub(crate) mod cost_api;
#[path = "api_crash.rs"]
mod crash_api;
#[path = "api_l2.rs"]
mod l2_api;
#[path = "api_proposals.rs"]
mod proposals_api;
#[path = "api_read_endpoints.rs"]
mod read_endpoints_api;
#[path = "api_record.rs"]
mod record_api;
#[path = "api_reference.rs"]
mod reference_api;
#[path = "api_reload.rs"]
pub(crate) mod reload_api;
#[path = "api_tca.rs"]
mod tca_api;
#[path = "api_theme.rs"]
mod theme_api;
#[path = "api_top_traders.rs"]
mod top_traders_api;

#[cfg(test)]
#[path = "api_r3_tests.rs"]
mod r3_tests;

#[cfg(test)]
#[path = "api_strict_tests.rs"]
mod strict_tests;

#[cfg(test)]
#[path = "api_v121_tests.rs"]
mod v121_tests;

#[cfg(test)]
#[path = "api_live_lock_tests.rs"]
mod live_lock_tests;

#[cfg(test)]
#[path = "api_live_probe.rs"]
mod live_probe;

#[cfg(test)]
#[path = "api_candles_tests.rs"]
mod candles_tests;

#[cfg(test)]
#[path = "api_group_tests.rs"]
mod group_tests;

#[cfg(test)]
#[path = "api_exits_review_tests.rs"]
mod exits_review_tests;

#[cfg(test)]
#[path = "api_desks_tests.rs"]
mod desks_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use tower::ServiceExt;

    #[test]
    fn every_file_of_the_ui_has_its_media_type() {
        assert_eq!(content_type("index.html"), "text/html; charset=utf-8");
        assert_eq!(
            content_type("assets/index-5j3jQi-5.js"),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(content_type("assets/INDEX.CSS"), "text/css; charset=utf-8");
        assert_eq!(content_type("favicon.svg"), "image/svg+xml");
        assert_eq!(content_type("engine.wasm"), "application/wasm");
        assert_eq!(content_type("noext"), "application/octet-stream");
        assert_eq!(content_type("x.unknown"), "application/octet-stream");
        // every file the build put in the binary is known
        for (name, _) in ui_assets::FILES {
            assert_ne!(content_type(name), "application/octet-stream", "{name}");
        }
    }

    #[test]
    fn local_hosts_and_own_origin_only() {
        for ok in [
            "127.0.0.1:8787",
            "localhost:8787",
            "localhost",
            "[::1]:8787",
            "LOCALHOST:8787",
        ] {
            assert!(is_local_host(ok), "{ok}");
        }
        // Lax parsing would let these through: a port that is not a number, text after the IPv6
        // literal, a trailing dot, an empty port.
        for bad in [
            "evil.example:8787",
            "192.168.1.5:8787",
            "127.0.0.1.evil.example",
            "0.0.0.0:8787",
            "localhost:evil.example",
            "[::1]evil",
            "[::1",
            "localhost.:8787",
            "localhost:",
            "127.0.0.1:99999",
            "",
        ] {
            assert!(!is_local_host(bad), "{bad}");
        }
        for ok in [
            "http://127.0.0.1:8787",
            "http://localhost:8787",
            "http://[::1]:8787",
        ] {
            assert!(is_desk_origin(ok, 8787), "{ok}");
        }
        // Another local web server's page is another origin, whatever its host.
        for bad in [
            "http://localhost:3000",
            "http://127.0.0.1:8788",
            "https://127.0.0.1:8787",
            "http://evil.example:8787",
            "null",
            "http://127.0.0.1",
            "file://",
        ] {
            assert!(!is_desk_origin(bad, 8787), "{bad}");
        }
        assert_eq!(
            is_desk_origin("http://localhost:5173", 8787),
            cfg!(debug_assertions),
            "the Vite dev server: developer builds only"
        );
        assert!(
            needs_session("/api/flatten-all")
                && needs_session("/api/extensions/status")
                && needs_session("/ws")
        );
        assert!(
            !needs_session("/api/health")
                && !needs_session("/api/ext/v1/state")
                && !needs_session("/assets/index.js")
                && !needs_session("/")
        );
    }

    /// The statistics answer from a quote and two candle answers: beta, the funding the two
    /// directions collect at that beta, and the z-score at the quote's mids.
    #[test]
    fn pair_stats_answer_from_two_candle_series() {
        let hour = 3_600_000u64;
        let mut candles_a = Vec::new();
        let mut candles_b = Vec::new();
        let (mut lb, mut x, mut seed) = (100f64.ln(), 0.0f64, 9u64);
        let mut noise = || {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            ((seed >> 11) as f64 / (1u64 << 53) as f64) - 0.5
        };
        for i in 0..120u64 {
            lb += noise() * 0.02;
            x = 0.85 * x + noise() * 0.003;
            let la = 2.0 + 1.2 * lb + x;
            candles_a.push(json!({ "t": i * hour, "c": la.exp() }));
            candles_b.push(json!({ "t": i * hour, "c": lb.exp() }));
        }
        let (last_a, last_b) = (
            candles_a[119]["c"].as_f64().unwrap(),
            candles_b[119]["c"].as_f64().unwrap(),
        );
        let quote = json!({
            "leg_a": { "coin": "A", "name": "A", "mid": last_a, "funding_hourly": 0.00002, "spot": false },
            "leg_b": { "coin": "B", "name": "B", "mid": last_b, "funding_hourly": 0.00005, "spot": false },
        });
        let body: PairStatsBody =
            serde_json::from_value(json!({ "leg_a": "A", "leg_b": "B" })).unwrap();
        let (answer, stats) = stats_answer(
            &body,
            168,
            None,
            &quote,
            &json!({ "candles": candles_a }),
            &json!({ "candles": candles_b }),
        )
        .unwrap();
        assert_eq!(answer["points"], json!(120));
        assert!((stats.beta - 1.2).abs() < 0.1, "{stats:?}");
        assert_eq!(answer["hedge_mode"], json!("beta"));
        assert!((answer["z_now"].as_f64().unwrap() - stats.z).abs() < 1e-9);
        // long A / short B at beta collects beta x B's funding and pays A's
        let long = answer["net_funding_apr_pct"]["long_spread"]
            .as_f64()
            .unwrap();
        let want = hl_engines::radar::funding_apr_pct(stats.beta * 0.00005 - 0.00002);
        assert!((long - want).abs() < 1e-9, "{long} {want}");
        let short = answer["net_funding_apr_pct"]["short_spread"]
            .as_f64()
            .unwrap();
        assert!((short + long).abs() < 1e-9);
        // too few candles in common
        let error = stats_answer(
            &body,
            168,
            Some(1.0),
            &quote,
            &json!({ "candles": candles_a[..10] }),
            &json!({ "candles": candles_b[..10] }),
        )
        .unwrap_err();
        assert!(error.contains("at least 30"), "{error}");
    }

    async fn get(state: &Shared, uri: &str, cookie: Option<&str>) -> Response {
        let mut request = Request::builder().uri(uri).header(HOST, "127.0.0.1:8787");
        if let Some(cookie) = cookie {
            request = request.header(COOKIE, cookie);
        }
        router(state.clone())
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap()
    }

    /// Scripts never stand between the person and CANCEL ALL. Six of the dearest scripts the
    /// sandbox allows are evaluating at once (each runs on the blocking pool until its operation
    /// budget ends it, seconds in a debug build) while CANCEL ALL is pressed: the core answers at
    /// once, with every script still running.
    ///
    /// The 250 ms is held as it stands where timing can be trusted (`KERF_TIMED_TESTS=1`, the gate
    /// machine) and times the slowness of the machine anywhere else (`test_timing::Calibration`);
    /// what holds on every machine is that the answer comes while a script still runs, which a
    /// press that waited for the scripts could not manage.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cancel_all_does_not_wait_for_running_scripts() {
        let machine = crate::test_timing::Calibration::begin();
        let state = offline_state(Config::default(), "127.0.0.1:8787".parse().unwrap());
        let bars = kerf_script::Bars::from_closes(&vec![100.0; kerf_script::MAX_BARS]);
        let mut heavy = String::from("let a0 = close\n");
        for i in 1..(kerf_script::MAX_SERIES - 1) {
            heavy.push_str(&format!("let a{i} = rsi(a{}, 3)\n", i - 1));
        }
        // an optimized build ends one such script in milliseconds: there each task runs it over
        // and over, so the scripts are still at work when the key is pressed
        let rounds = if cfg!(debug_assertions) { 1 } else { 400 };
        let scripts: Vec<_> = (0..6)
            .map(|_| {
                let (source, bars) = (heavy.clone(), bars.clone());
                tokio::task::spawn_blocking(move || {
                    let mut out = kerf_script::run(&source, &bars, &Default::default());
                    for _ in 1..rounds {
                        out = kerf_script::run(&source, &bars, &Default::default());
                    }
                    out
                })
            })
            .collect();
        // let them get going
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let mut slowest = std::time::Duration::ZERO;
        for _ in 0..5 {
            let pressed = std::time::Instant::now();
            let answer = state.core.read().await.request(ApiRequest::CancelAll).await;
            let took = pressed.elapsed();
            slowest = slowest.max(took);
            assert!(answer.is_ok(), "{answer:?}");
            assert!(
                scripts.iter().any(|s| !s.is_finished()),
                "CANCEL ALL was answered after every script had ended: the test proved nothing"
            );
        }
        let still_running = scripts.iter().filter(|s| !s.is_finished()).count();
        println!("CANCEL ALL x5 beside {still_running} running script(s): slowest {slowest:?}");
        assert!(
            still_running > 0,
            "the scripts were over before the press: the test proved nothing"
        );
        // (judged once the presses are over: the probe of the machine's speed is work of its own, and
        // the scripts must still be running at every press)
        machine.within(
            "CANCEL ALL beside the scripts, the slowest of five",
            slowest,
            std::time::Duration::from_millis(250),
        );
        for script in scripts {
            let out = script.await.unwrap();
            assert!(out.error.is_some_and(|e| e.message.contains("operations")));
        }
    }

    /// Two pages on one desk: the first controls, the second is view-only until it takes over.
    /// A view-only page is refused what starts trading (409) and never a cancel; a request that
    /// names no page, or a lone page, is never refused.
    #[tokio::test]
    async fn a_second_page_is_view_only_until_it_takes_over() {
        let state = offline_state(Config::default(), "127.0.0.1:8787".parse().unwrap());
        let cookie = state.session.cookie_header();
        let post = |path: &'static str, connection: Option<u64>, body: Value| {
            let (state, cookie) = (state.clone(), cookie.clone());
            async move {
                let mut request = Request::builder()
                    .method("POST")
                    .uri(path)
                    .header(HOST, "127.0.0.1:8787")
                    .header(COOKIE, cookie)
                    .header(CONTENT_TYPE, "application/json");
                if let Some(connection) = connection {
                    request = request.header(CONNECTION_HEADER, connection.to_string());
                }
                let response = router(state)
                    .oneshot(request.body(Body::from(body.to_string())).unwrap())
                    .await
                    .unwrap();
                let status = response.status();
                let bytes = axum::body::to_bytes(response.into_body(), 1 << 16)
                    .await
                    .unwrap();
                (status, String::from_utf8_lossy(&bytes).to_string())
            }
        };
        // one page: it controls
        assert_eq!(state.ui_sessions.opened(7)["controller"], 7);
        assert!(!state.ui_sessions.is_view_only(7));
        let (alone, _) = post("/api/dms", Some(7), json!({})).await;
        assert_ne!(alone, StatusCode::CONFLICT);
        // a second page: view-only
        let frame = state.ui_sessions.opened(9);
        assert_eq!(
            (frame["count"].as_u64(), frame["controller"].as_u64()),
            (Some(2), Some(7))
        );
        assert!(state.ui_sessions.is_view_only(9) && !state.ui_sessions.is_view_only(7));
        for path in CONTROLLER_ONLY {
            let (status, text) = post(path, Some(9), json!({})).await;
            assert_eq!(status, StatusCode::CONFLICT, "{path}: {text}");
            assert!(
                text.contains(VIEW_ONLY) && text.contains("Take Control Here"),
                "{text}"
            );
            let (status, _) = post(path, Some(7), json!({})).await;
            assert_ne!(
                status,
                StatusCode::CONFLICT,
                "{path}: the controller passes"
            );
            let (status, _) = post(path, None, json!({})).await;
            assert_ne!(
                status,
                StatusCode::CONFLICT,
                "{path}: a script names no page"
            );
        }
        // what takes risk off is never refused, whoever asks
        for path in [
            "/api/cancel-all",
            "/api/flatten-all",
            "/api/cancel-market",
            "/api/orders/cancel",
            "/api/positions/close",
            "/api/flatten/force",
        ] {
            let (status, text) = post(path, Some(9), json!({})).await;
            assert_ne!(status, StatusCode::CONFLICT, "{path}: {text}");
        }
        // without the session cookie the header opens nothing
        let unsigned = router(state.clone())
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/ui/takeover")
                    .header(HOST, "127.0.0.1:8787")
                    .header(CONTENT_TYPE, "application/json")
                    .body(Body::from(json!({ "connection": 9 }).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unsigned.status(), StatusCode::UNAUTHORIZED);
        // a page that is not connected cannot take the desk
        let (status, text) = post("/api/ui/takeover", None, json!({ "connection": 55 })).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{text}");
        // the take-over
        let mut feed = state.ui.subscribe();
        let (status, text) = post("/api/ui/takeover", Some(9), json!({ "connection": 9 })).await;
        assert_eq!(status, StatusCode::OK, "{text}");
        let pushed = feed.try_recv().expect("every page is told");
        assert!(
            pushed.contains("\"t\":\"ui_sessions\"") && pushed.contains("\"controller\":9"),
            "{pushed}"
        );
        assert!(state.ui_sessions.is_view_only(7) && !state.ui_sessions.is_view_only(9));
        let (status, _) = post("/api/chase/start", Some(7), json!({})).await;
        assert_eq!(status, StatusCode::CONFLICT);
        // the controller closes: the page left controls again
        let frame = state.ui_sessions.closed(9);
        assert_eq!(
            (frame["count"].as_u64(), frame["controller"].as_u64()),
            (Some(1), Some(7))
        );
        assert!(!state.ui_sessions.is_view_only(7));
        assert_eq!(state.ui_sessions.closed(7)["controller"], 0);
    }

    #[tokio::test]
    async fn ui_is_served_with_strict_csp() {
        let state = offline_state(Config::default(), "127.0.0.1:8787".parse().unwrap());
        let cookie = state.session.cookie_header();
        for cookie in [Some(cookie.as_str()), None] {
            let response = get(&state, "/", cookie).await;
            let csp = response
                .headers()
                .get(CONTENT_SECURITY_POLICY)
                .unwrap()
                .to_str()
                .unwrap();
            assert!(csp.contains("default-src 'self'"));
            assert!(csp.contains("script-src 'self'"));
            assert!(csp.contains("connect-src 'self' ws://127.0.0.1:*"));
            assert!(csp.contains("frame-ancestors 'none'"));
            assert!(!csp.contains("https:"), "no remote origin may be allowed");
            assert_eq!(
                response.headers().get(X_CONTENT_TYPE_OPTIONS).unwrap(),
                "nosniff"
            );
        }
    }

    async fn post_as(state: &Shared, uri: &str, cookie: Option<&str>, body: Value) -> Response {
        let mut request = Request::builder()
            .method("POST")
            .uri(uri)
            .header(HOST, format!("127.0.0.1:{}", state.addr.port()))
            .header(CONTENT_TYPE, "application/json");
        if let Some(cookie) = cookie {
            request = request.header(COOKIE, cookie);
        }
        router(state.clone())
            .oneshot(request.body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap()
    }

    /// The window's Connect wallet: the desk opens a one-time link in the system browser; it signs
    /// that browser in and lands on the wallet page once, and never again; an unknown, used or
    /// expired token gets the page that says so, without a cookie. Only the signed-in desk can ask
    /// for a link.
    #[tokio::test]
    async fn a_wallet_link_signs_the_browser_in_once() {
        let state = offline_state(Config::default(), "127.0.0.1:8791".parse().unwrap());
        let cookie = state.session.cookie_header();
        let refused = post_as(&state, "/api/onboarding/connect-link", None, json!({})).await;
        assert_eq!(refused.status(), StatusCode::UNAUTHORIZED);
        let asked = post_as(
            &state,
            "/api/onboarding/connect-link",
            Some(&cookie),
            json!({}),
        )
        .await;
        assert_eq!(asked.status(), StatusCode::OK);
        let answer: Value = serde_json::from_slice(
            &axum::body::to_bytes(asked.into_body(), 1 << 16)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(answer["data"]["expires_s"], 600);
        assert!(
            answer.to_string().find("token").is_none(),
            "the page never sees the token: {answer}"
        );
        let opened = OPENED
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|url| url.starts_with("http://127.0.0.1:8791/connect-wallet?token="))
            .cloned()
            .expect("the link was opened in the system browser");
        let path = opened.trim_start_matches("http://127.0.0.1:8791");
        let token = path.trim_start_matches("/connect-wallet?token=");
        assert_eq!(token.len(), 64);
        let host = |uri: &str| {
            Request::builder()
                .uri(uri)
                .header(HOST, "127.0.0.1:8791")
                .body(Body::empty())
                .unwrap()
        };
        // a wrong token of the same length is refused and uses nothing up
        let wrong = router(state.clone())
            .oneshot(host(&format!("/connect-wallet?token={}", "0".repeat(64))))
            .await
            .unwrap();
        assert_eq!(wrong.status(), StatusCode::FORBIDDEN);
        assert!(wrong.headers().get(SET_COOKIE).is_none());
        let first = router(state.clone()).oneshot(host(path)).await.unwrap();
        assert_eq!(first.status(), StatusCode::SEE_OTHER);
        assert_eq!(first.headers().get(LOCATION).unwrap(), "/#connect-wallet");
        let set = first.headers().get(SET_COOKIE).unwrap().to_str().unwrap();
        assert!(
            set.starts_with(&cookie) && set.contains("HttpOnly"),
            "{set}"
        );
        let again = router(state.clone()).oneshot(host(path)).await.unwrap();
        assert_eq!(again.status(), StatusCode::FORBIDDEN, "a link works once");
        let text = axum::body::to_bytes(again.into_body(), 1 << 16)
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&text).contains("works once"));
        // a request from another site's page is refused before any token is looked at
        let token = state.connect_links.issue(now_ms());
        let foreign = router(state.clone())
            .oneshot(
                Request::builder()
                    .uri(format!("/connect-wallet?token={token}"))
                    .header(HOST, "127.0.0.1:8791")
                    .header(ORIGIN, "https://evil.example")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(foreign.status(), StatusCode::FORBIDDEN);
        // ... and the token is still good for the browser it was opened in
        let ok = router(state.clone())
            .oneshot(host(&format!("/connect-wallet?token={token}")))
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::SEE_OTHER);
    }

    #[test]
    fn wallet_links_expire_and_only_a_few_wait() {
        let links = ConnectLinks::default();
        let old = links.issue(1_000);
        assert!(!links.redeem(&old, 1_000 + CONNECT_LINK_TTL_MS), "expired");
        assert!(!links.redeem(&old, 1_000), "and gone after the try");
        let tokens: Vec<String> = (0..CONNECT_LINKS_MAX + 2)
            .map(|i| links.issue(2_000 + i as u64))
            .collect();
        // the oldest two made room for the newest
        assert!(!links.redeem(&tokens[0], 3_000) && !links.redeem(&tokens[1], 3_000));
        assert!(links.redeem(&tokens[CONNECT_LINKS_MAX + 1], 3_000));
        assert!(!links.redeem("", 3_000));
    }

    /// The launcher's URL signs the browser in once. Without the cookie the desk shows the sign-in
    /// page and refuses its endpoints; static files and /api/health stay public.
    #[tokio::test]
    async fn sign_in_url_and_cookie_flow() {
        let state = offline_state(Config::default(), "127.0.0.1:8787".parse().unwrap());
        let signed_in = get(&state, &format!("/?k={}", state.session.secret()), None).await;
        assert_eq!(signed_in.status(), StatusCode::SEE_OTHER);
        assert_eq!(
            signed_in.headers().get(LOCATION).unwrap(),
            "/",
            "the secret leaves the address bar"
        );
        let cookie = signed_in
            .headers()
            .get(SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(
            cookie.starts_with(&state.session.cookie_header()),
            "{cookie}"
        );
        for attribute in ["HttpOnly", "SameSite=Strict", "Path=/"] {
            assert!(cookie.contains(attribute), "{cookie}");
        }
        let wrong = get(&state, &format!("/?k={}", "0".repeat(64)), None).await;
        assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);
        assert!(wrong.headers().get(SET_COOKIE).is_none());
        // No cookie: the sign-in page instead of the app, 401 for the desk's endpoints
        let page = get(&state, "/", None).await;
        assert_eq!(page.status(), StatusCode::UNAUTHORIZED);
        let text = axum::body::to_bytes(page.into_body(), 1 << 16)
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&text)
            .contains("starting it again (or run <code>kerf attach</code>)"));
        assert_eq!(
            get(&state, "/some/app/route", None).await.status(),
            StatusCode::UNAUTHORIZED,
            "the app shell too"
        );
        assert_eq!(
            get(&state, "/api/session.csv", None).await.status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            get(&state, "/ws", None).await.status(),
            StatusCode::UNAUTHORIZED
        );
        let stale = format!("{}={}", state.session.cookie, "f".repeat(64));
        assert_eq!(
            get(&state, "/api/session.csv", Some(&stale)).await.status(),
            StatusCode::UNAUTHORIZED,
            "a stale secret"
        );
        assert_eq!(
            get(&state, "/api/health", None).await.status(),
            StatusCode::OK
        );
        assert_eq!(
            get(&state, "/favicon.svg", None).await.status(),
            StatusCode::OK
        );
        let cookie = state.session.cookie_header();
        assert_eq!(
            get(&state, "/", Some(&cookie)).await.status(),
            StatusCode::OK
        );
        assert_eq!(
            get(
                &state,
                "/api/session.csv",
                Some(&format!("other=1; {cookie}"))
            )
            .await
            .status(),
            StatusCode::OK
        );
    }

    /// A server's desk behind an SSH forward is opened by name (`http://localhost:<port>/?k=...`, what
    /// `kerf server as attach --print` prints): a browser sends the cookies of 127.0.0.1 to every port of it, and so
    /// the sign-in of a desk of the person's own machine would go to the server. By name the desk signs the page in,
    /// serves it, and takes its requests; the cookie of another desk signs nobody in, and a page of another desk is
    /// refused.
    #[tokio::test]
    async fn a_desk_opened_by_name_signs_in_and_takes_no_other_desks_cookie() {
        let state = offline_state(Config::default(), "127.0.0.1:8790".parse().unwrap());
        let by_name = |uri: String, cookie: Option<String>, origin: Option<&'static str>| {
            let mut request = Request::builder().uri(uri).header(HOST, "localhost:8790");
            if let Some(cookie) = cookie {
                request = request.header(COOKIE, cookie);
            }
            if let Some(origin) = origin {
                request = request.header(ORIGIN, origin);
            }
            router(state.clone()).oneshot(request.body(Body::empty()).unwrap())
        };
        let link = format!("/?k={}", state.session.secret());
        let signed_in = by_name(link, None, None).await.unwrap();
        assert_eq!(signed_in.status(), StatusCode::SEE_OTHER);
        assert_eq!(
            signed_in.headers().get(LOCATION).unwrap(),
            "/",
            "the page stays on the name it came by"
        );
        let set = signed_in.headers().get(SET_COOKIE).unwrap();
        let set = set.to_str().unwrap().to_string();
        assert!(
            !set.to_ascii_lowercase().contains("domain="),
            "the cookie is of the host it was set by alone: {set}"
        );
        let mine = state.session.cookie_header();
        let page = by_name("/".into(), Some(mine.clone()), None).await.unwrap();
        assert_eq!(page.status(), StatusCode::OK);
        let own = by_name(
            "/api/session.csv".into(),
            Some(mine.clone()),
            Some("http://localhost:8790"),
        );
        assert_eq!(own.await.unwrap().status(), StatusCode::OK);
        // what a browser holds for a desk on the person's own machine (127.0.0.1:8787) signs nobody in here
        let theirs = format!("kerf_ui_8787={}", "a".repeat(64));
        let other = by_name("/api/session.csv".into(), Some(theirs), None);
        assert_eq!(other.await.unwrap().status(), StatusCode::UNAUTHORIZED);
        // and a page of that desk cannot ask this one, even with this desk's cookie
        let foreign = by_name(
            "/api/session.csv".into(),
            Some(mine),
            Some("http://127.0.0.1:8787"),
        );
        assert_eq!(foreign.await.unwrap().status(), StatusCode::FORBIDDEN);
    }

    /// Every file of the web UI is served byte for byte as `ui/dist` holds it: compressed to a
    /// client that takes gzip, unpacked to one that does not.
    #[tokio::test]
    async fn ui_files_gzip_or_plain() {
        let state = offline_state(Config::default(), "127.0.0.1:8787".parse().unwrap());
        let cookie = state.session.cookie_header();
        let dist = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../ui/dist");
        assert!(
            ui_assets::FILES
                .iter()
                .any(|(path, _)| *path == "index.html"),
            "the shell is packed"
        );
        let fetch = |uri: String, encoding: Option<&'static str>| {
            let mut request = Request::builder()
                .uri(uri)
                .header(HOST, "127.0.0.1:8787")
                .header(COOKIE, cookie.clone());
            if let Some(encoding) = encoding {
                request = request.header(ACCEPT_ENCODING, encoding);
            }
            router(state.clone()).oneshot(request.body(Body::empty()).unwrap())
        };
        for (path, packed) in ui_assets::FILES {
            let on_disk = std::fs::read(dist.join(path)).unwrap();
            let plain = fetch(format!("/{path}"), None).await.unwrap();
            assert_eq!(plain.status(), StatusCode::OK, "{path}");
            assert!(plain.headers().get(CONTENT_ENCODING).is_none(), "{path}");
            assert_eq!(plain.headers().get(VARY).unwrap(), "accept-encoding");
            let body = axum::body::to_bytes(plain.into_body(), 1 << 24)
                .await
                .unwrap();
            assert_eq!(body.as_ref(), on_disk.as_slice(), "{path} unpacked");

            let zipped = fetch(format!("/{path}"), Some("br, gzip, deflate"))
                .await
                .unwrap();
            assert_eq!(zipped.headers().get(CONTENT_ENCODING).unwrap(), "gzip");
            let body = axum::body::to_bytes(zipped.into_body(), 1 << 24)
                .await
                .unwrap();
            assert_eq!(body.as_ref(), *packed, "{path} sent as packed");
            assert_eq!(gunzip(&body).unwrap(), on_disk, "{path} round trip");
        }
    }

    #[test]
    fn gzip_accepted_unless_refused() {
        let with = |value: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(ACCEPT_ENCODING, value.parse().unwrap());
            accepts_gzip(&headers)
        };
        assert!(with("gzip, deflate, br, zstd"));
        assert!(with("GZIP"));
        assert!(with("br;q=1.0, gzip;q=0.8"));
        assert!(with("*"));
        assert!(!with("gzip;q=0"));
        assert!(!with("gzip; q=0.000"));
        assert!(!with("br, deflate"));
        assert!(!with("identity"));
        assert!(!accepts_gzip(&HeaderMap::new()));
    }

    /// An old sign-in address (history, a bookmark) opened by a signed-in browser goes to the desk
    /// with its session unchanged; without the cookie it is still the sign-in page.
    #[tokio::test]
    async fn old_sign_in_url_redirects() {
        let state = offline_state(Config::default(), "127.0.0.1:8787".parse().unwrap());
        let stale = format!("/?k={}", "0".repeat(64));
        let signed_in = get(&state, &stale, Some(&state.session.cookie_header())).await;
        assert_eq!(signed_in.status(), StatusCode::SEE_OTHER);
        assert_eq!(signed_in.headers().get(LOCATION).unwrap(), "/");
        assert!(
            signed_in.headers().get(SET_COOKIE).is_none(),
            "the session stays as it is"
        );
        assert_eq!(
            get(&state, &stale, None).await.status(),
            StatusCode::UNAUTHORIZED
        );
    }

    async fn get_json(state: &Shared, uri: &str) -> (StatusCode, Value) {
        let response = get(state, uri, Some(&state.session.cookie_header())).await;
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn post_json(state: &Shared, uri: &str, body: Value) -> (StatusCode, Value) {
        let request = Request::builder()
            .method("POST")
            .uri(uri)
            .header(HOST, "127.0.0.1:8787")
            .header(COOKIE, state.session.cookie_header())
            .header(CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = router(state.clone()).oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    fn temp_config(tag: &str) -> Config {
        let dir = std::env::temp_dir().join(format!(
            "kerf-api-{tag}-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            ..Config::default()
        }
    }

    /// The key is made: nobody can have approved it, so the answer does not wait for Hyperliquid's word on it (ten seconds
    /// in the full minute of the owner's first connection).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_new_key_is_answered_without_asking_who_approved_it() {
        fn spawn_silent(
            cfg: Config,
            network: Network,
            mode: ExecMode,
            ui: UiTx,
            ext: core::ExtLink,
        ) -> Result<CoreHandle, String> {
            crate::core::spawn_offline_as(cfg, network, mode, ui, ext)
                .map(CoreHandle::silent_on_the_agent)
        }
        let cfg = temp_config("newkey");
        let ext = crate::ext_api::ExtRuntime::new(&cfg);
        let core = crate::core::spawn_offline(ext.link());
        let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
        let mut state = AppState::new(cfg, core, ui, ext, "127.0.0.1:8787".parse().unwrap());
        state.spawn_core = spawn_silent;
        let state = Arc::new(state);
        let made = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            post_json(&state, "/api/onboarding/agent", json!({})),
        )
        .await;
        let (status, answer) = made.expect("the answer comes at once");
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert!(answer["data"]["agent"].is_string(), "{answer}");
    }

    /// A page that shows one network while the engine runs the other cannot approve anything
    /// and cannot go LIVE: the request says which network the page shows, and it must be the
    /// engine's. (The offline engine runs on mainnet.)
    #[tokio::test]
    async fn page_and_engine_must_agree_on_the_network() {
        let state = offline_state(temp_config("mismatch"), "127.0.0.1:8787".parse().unwrap());
        for kind in ["approveAgent", "approveBuilderFee"] {
            let (status, answer) = post_json(
                &state,
                "/api/onboarding/typed-data",
                json!({ "kind": kind, "chain_id": 421614, "network": "testnet" }),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
            let error = answer["error"].as_str().unwrap_or_default();
            assert!(
                error.starts_with("network mismatch:")
                    && error.contains("TESTNET")
                    && error.contains("MAINNET"),
                "{error}"
            );
            let (_, silent) = post_json(
                &state,
                "/api/onboarding/typed-data",
                json!({ "kind": kind, "chain_id": 421614 }),
            )
            .await;
            assert!(
                silent["error"]
                    .as_str()
                    .unwrap_or_default()
                    .starts_with("network mismatch:"),
                "a page that does not say is refused too: {silent}"
            );
        }
        // The builder approval of the engine's own network is built, and says which network it is for.
        let (status, built) = post_json(
            &state,
            "/api/onboarding/typed-data",
            json!({ "kind": "approveBuilderFee", "chain_id": 42161, "network": "mainnet" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{built}");
        assert_eq!(built["data"]["network"], "mainnet");
        assert_eq!(built["data"]["action"]["hyperliquidChain"], "Mainnet");
        // A testnet approval cannot be submitted through a mainnet engine, whatever the page claims.
        let mut testnet_action = built["data"]["action"].clone();
        testnet_action["hyperliquidChain"] = json!("Testnet");
        let signature = format!("0x{}1b", "11".repeat(64));
        for shown in [json!("mainnet"), json!("testnet"), Value::Null] {
            let body = json!({ "action": testnet_action, "nonce": 1, "signature": signature, "network": shown });
            let (status, answer) = post_json(&state, "/api/onboarding/submit", body).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
            assert!(
                answer["error"]
                    .as_str()
                    .unwrap_or_default()
                    .starts_with("network mismatch:"),
                "shown {shown}: {answer}"
            );
        }
        // LIVE: the page must name the network it shows, and it must be the engine's.
        for body in [
            json!({ "exec_mode": "live" }),
            json!({ "exec_mode": "live", "expect_network": "testnet", "expect_account": "" }),
        ] {
            let (status, answer) = post_json(&state, "/api/session", body.clone()).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
            assert!(
                answer["error"]
                    .as_str()
                    .unwrap_or_default()
                    .starts_with("network mismatch:"),
                "{body}: {answer}"
            );
        }
        let (status, answer) = post_json(
            &state,
            "/api/session",
            json!({ "exec_mode": "live", "network": "testnet", "expect_network": "mainnet" }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(
            answer["error"]
                .as_str()
                .unwrap_or_default()
                .contains("switch the network first"),
            "{answer}"
        );
        let dir = state.cfg.read().unwrap().dir();
        let _ = std::fs::remove_dir_all(dir);
    }

    /// What an approval may be, checked on the action the wallet signed: the engine's network,
    /// this desk's agent, this build's builder at the published maximum - nothing else is relayed.
    #[test]
    fn approvals_only_for_this_desk_and_network() {
        use hl_core::builder::BuilderConfig;
        let agent = Address::from_hex("0x00000000000000000000000000000000000000a1").unwrap();
        let builder = BuilderConfig::new(
            Address::from_hex("0x00000000000000000000000000000000000000b1").unwrap(),
        );
        let ours = builder.address.unwrap().to_hex();
        let approve_agent = |chain: &str, address: &str| json!({ "type": "approveAgent", "hyperliquidChain": chain, "agentAddress": address, "agentName": "kerf", "nonce": 1 });
        let approve_fee = |chain: &str, address: &str, rate: &str| json!({ "type": "approveBuilderFee", "hyperliquidChain": chain, "builder": address, "maxFeeRate": rate, "nonce": 1 });
        let check = |action: &Value, shown: Option<Network>, engine: Network| {
            check_approval(action, shown, engine, Some(agent), &builder)
        };
        let (testnet, mainnet) = (Some(Network::Testnet), Some(Network::Mainnet));
        assert!(check(
            &approve_agent("Testnet", &agent.to_hex()),
            testnet,
            Network::Testnet
        )
        .is_ok());
        assert!(check(
            &approve_fee("Mainnet", &ours, "0.005%"),
            mainnet,
            Network::Mainnet
        )
        .is_ok());
        // signed for testnet, engine on mainnet: never sent, whichever network the page shows
        for shown in [testnet, mainnet, None] {
            let refused = check(
                &approve_agent("Testnet", &agent.to_hex()),
                shown,
                Network::Mainnet,
            )
            .unwrap_err();
            assert!(refused.starts_with("network mismatch:"), "{refused}");
        }
        // signed for the engine's network, but the page was showing the other one
        assert!(check(
            &approve_agent("Mainnet", &agent.to_hex()),
            testnet,
            Network::Mainnet
        )
        .unwrap_err()
        .starts_with("network mismatch:"));
        assert!(check(
            &approve_agent("", &agent.to_hex()),
            mainnet,
            Network::Mainnet
        )
        .unwrap_err()
        .starts_with("network mismatch:"));
        let stranger = "0x00000000000000000000000000000000000000ee";
        assert!(check(
            &approve_agent("Testnet", stranger),
            testnet,
            Network::Testnet
        )
        .unwrap_err()
        .contains("another agent wallet"));
        assert!(check(
            &approve_fee("Testnet", stranger, "0.005%"),
            testnet,
            Network::Testnet
        )
        .unwrap_err()
        .contains("another builder"));
        assert!(check(
            &approve_fee("Testnet", &ours, "1%"),
            testnet,
            Network::Testnet
        )
        .unwrap_err()
        .contains("another maximum fee"));
        let no_agent = check_approval(
            &approve_agent("Testnet", &agent.to_hex()),
            testnet,
            Network::Testnet,
            None,
            &builder,
        )
        .unwrap_err();
        assert!(no_agent.contains("generate the agent wallet"), "{no_agent}");
        let withdraw = json!({ "type": "withdraw3", "hyperliquidChain": "Testnet", "destination": stranger, "amount": "100" });
        assert!(check(&withdraw, testnet, Network::Testnet)
            .unwrap_err()
            .contains("only approveAgent"));
    }

    /// The network picked in the header is on file at once (kerf.toml is left alone), and the
    /// running core is told what is on file.
    #[tokio::test]
    async fn header_network_choice_is_saved() {
        let state = offline_state(temp_config("remember"), "127.0.0.1:8787".parse().unwrap());
        let path = state.cfg.read().unwrap().path.clone();
        let core = state.core.read().await;
        let (remembered, saved) = remember_network(&state, &core, Network::Testnet).await;
        assert_eq!((remembered, saved), (Some(Network::Testnet), Ok(())));
        assert!(!path.exists(), "kerf.toml is left alone");
        let on_file = Config::load(&path).unwrap();
        assert_eq!(on_file.last_network, Some(Network::Testnet));
        assert_eq!(
            on_file.start_network(None, false),
            Network::Mainnet,
            "a paper start does not follow the header's choice: mainnet data"
        );
        let told = core
            .request(ApiRequest::NetworkSaved(remembered))
            .await
            .unwrap();
        assert_eq!(told["network_saved"], "testnet");
        // A choice that cannot be written: the switch still happened, the answer says it is not on file.
        let file = path.with_file_name(crate::config::NETWORK_FILE);
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir_all(&file).unwrap();
        let (remembered, saved) = remember_network(&state, &core, Network::Mainnet).await;
        assert_eq!(
            remembered,
            Some(Network::Testnet),
            "what is on file stays what the next start uses"
        );
        assert!(saved.is_err());
        let dir = state.cfg.read().unwrap().dir();
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The next `hello` on the browser channel that `accept` likes (a new core says hello at once).
    async fn next_hello(
        feed: &mut tokio::sync::broadcast::Receiver<Arc<str>>,
        accept: impl Fn(&Value) -> bool,
    ) -> Value {
        let wait = async {
            loop {
                match feed.recv().await {
                    Ok(text) => {
                        let message: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                        if message["t"] == "hello" && accept(&message) {
                            return message;
                        }
                    }
                    Err(RecvError::Lagged(_)) => {}
                    Err(RecvError::Closed) => panic!("the browser channel closed"),
                }
            }
        };
        tokio::time::timeout(crate::test_timing::fuse_secs(10), wait)
            .await
            .expect("no such hello within 10 s")
    }

    async fn desk_state(state: &Shared) -> Value {
        state
            .core
            .read()
            .await
            .request(ApiRequest::ExtState)
            .await
            .unwrap()
    }

    /// Switching account from the header while an engine runs: the desk that leaves the screen
    /// keeps running in the background (its task untouched), the account switched to starts from
    /// nothing - no position, order, balance or log line of the account before it - and switching
    /// back brings the same desk to the front, its task and position where they were.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn account_switch_leaves_a_working_desk_running() {
        let (main, sub) = (
            "0x00000000000000000000000000000000000000a1",
            "0x00000000000000000000000000000000000000a2",
        );
        let mut cfg = temp_config("switch");
        cfg.network = Network::Mainnet;
        cfg.save_account(Network::Mainnet, "Main Desk", main)
            .unwrap();
        cfg.save_account(Network::Mainnet, "Sub 1", sub).unwrap();
        cfg.save().unwrap();
        let path = cfg.path.clone();
        let state = offline_state(cfg, "127.0.0.1:8787".parse().unwrap());
        let mut feed = state.ui.subscribe();
        let active = |path: &std::path::Path| Config::load(path).unwrap().mainnet.account_address;

        // The desk on the main account.
        let (status, answer) =
            post_json(&state, "/api/accounts/select", json!({ "address": main })).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        let hello = next_hello(&mut feed, |h| h["account"] == main).await;
        assert_eq!(hello["accounts"].as_array().map(Vec::len), Some(2));

        // A Smart Maker is working: the switch goes through, the main account's desk goes on in
        // the background with its task, and the sub-account's desk starts clean.
        let coin = "xyz:SOAK1";
        let (status, started) = post_json(
            &state,
            "/api/chase/start",
            json!({ "coin": coin, "is_buy": true, "usd": 200 }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{started}");
        let (status, switched) =
            post_json(&state, "/api/accounts/select", json!({ "address": sub })).await;
        assert_eq!(status, StatusCode::OK, "{switched}");
        assert_eq!(switched["data"]["left_running"], main, "{switched}");
        assert_eq!(active(&path), sub);
        next_hello(&mut feed, |h| h["account"] == sub).await;
        assert_eq!(
            desk_state(&state).await["tasks"]["smart_maker"]
                .as_array()
                .map(Vec::len),
            Some(0),
            "the sub-account's desk has no task"
        );
        let (status, listed) = get_json(&state, "/api/desks").await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        let desks = listed["data"]["desks"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        assert_eq!(desks.len(), 2, "{listed}");
        assert_eq!(
            (desks[0]["address"].as_str(), desks[0]["shown"].as_bool()),
            (Some(sub), Some(true))
        );
        assert_eq!(
            (desks[1]["address"].as_str(), desks[1]["shown"].as_bool()),
            (Some(main), Some(false))
        );
        assert_eq!(
            desks[1]["active"], 1,
            "the main desk's Smart Maker works on: {listed}"
        );
        assert_eq!(desks[1]["name"], "Main Desk");
        // back to the main account: the same desk, its task still there
        let (status, back) =
            post_json(&state, "/api/accounts/select", json!({ "address": main })).await;
        assert_eq!(status, StatusCode::OK, "{back}");
        assert_eq!(back["data"]["resumed"], true, "{back}");
        assert_eq!(
            desk_state(&state).await["tasks"]["smart_maker"]
                .as_array()
                .map(Vec::len),
            Some(1),
            "the task was not touched"
        );
        // the idle sub-account desk was stopped on the way, not left behind
        assert!(state.desks.lock().await.is_empty());

        // A seller trades through its bid: the task is done and the main account holds a position.
        let print = hl_core::ws::Trade {
            coin: coin.into(),
            side: "A".into(),
            px: rust_decimal::Decimal::ONE,
            sz: rust_decimal::Decimal::from(1_000),
            time: now_ms(),
            tid: 7,
            users: None,
        };
        let message = hl_core::ws::WsMessage {
            event: hl_core::ws::WsEvent::Trades(vec![print]),
            recv_at: std::time::Instant::now(),
        };
        state
            .core
            .read()
            .await
            .tx
            .send(core::CoreMsg::Ws(message))
            .map_err(|_| "core gone")
            .unwrap();
        let mut held = Value::Null;
        for _ in 0..100 {
            held = desk_state(&state).await;
            if held["positions"].as_array().is_some_and(|p| !p.is_empty())
                && held["tasks"]["smart_maker"]
                    .as_array()
                    .is_some_and(Vec::is_empty)
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert_eq!(held["positions"][0]["coin"], coin, "{held}");

        // Idle now: the switch goes through, and the sub-account's desk knows nothing of it.
        let (status, answer) =
            post_json(&state, "/api/accounts/select", json!({ "address": sub })).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        let hello = next_hello(&mut feed, |h| h["account"] == sub).await;
        assert_ne!(hello["session"], Value::Null);
        assert_eq!(active(&path), sub);
        let fresh = desk_state(&state).await;
        assert_eq!(
            fresh["positions"].as_array().map(Vec::len),
            Some(0),
            "{fresh}"
        );
        assert_eq!(fresh["orders"].as_array().map(Vec::len), Some(0), "{fresh}");
        assert_eq!(fresh["scorecard"]["fills"], 0, "{fresh}");
        for kind in [
            "smart_maker",
            "pairs",
            "ladders",
            "split",
            "passive_twap",
            "guarded",
        ] {
            assert_eq!(
                fresh["tasks"][kind].as_array().map(Vec::len),
                Some(0),
                "{kind}: {fresh}"
            );
        }
        // And back: the main account's desk had nothing left to do, so it was stopped and this one
        // is new (paper positions lived in the old core).
        let (status, _) =
            post_json(&state, "/api/accounts/select", json!({ "address": main })).await;
        assert_eq!(status, StatusCode::OK);
        next_hello(&mut feed, |h| h["account"] == main).await;
        assert_eq!(
            desk_state(&state).await["positions"]
                .as_array()
                .map(Vec::len),
            Some(0)
        );
        // An address that was never saved is no account to switch to.
        let (status, unknown) = post_json(
            &state,
            "/api/accounts/select",
            json!({ "address": "0x00000000000000000000000000000000000000ff" }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(
            unknown["error"]
                .as_str()
                .unwrap_or_default()
                .contains("not a saved account"),
            "{unknown}"
        );
        assert_eq!(active(&path), main);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    /// Random sequences of what a desk does around a switch of account or network: tasks started
    /// and stopped, trades through their orders, CANCEL ALL / FLATTEN ALL, switches to saved,
    /// unknown and the same accounts. A switch to a saved account always goes through: a desk with
    /// work goes on in the background and comes back as it was when its account is switched to
    /// again; any other account starts from nothing - no position, order, task or fill of the
    /// account before it. A refused switch changes nothing on file. `KERF_FUZZ_STEPS` (default 200).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn fuzz_account_switches() {
        let steps: u64 = std::env::var("KERF_FUZZ_STEPS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(200);
        let accounts = [
            "0x00000000000000000000000000000000000000a1",
            "0x00000000000000000000000000000000000000a2",
            "0x00000000000000000000000000000000000000a3",
        ];
        let mut cfg = temp_config("switch-fuzz");
        for (i, address) in accounts.iter().enumerate() {
            cfg.save_account(Network::Mainnet, &format!("Account {i}"), address)
                .unwrap();
            cfg.save_account(Network::Testnet, &format!("Account {i}"), address)
                .unwrap();
        }
        cfg.save().unwrap();
        let path = cfg.path.clone();
        let state = offline_state(cfg, "127.0.0.1:8787".parse().unwrap());
        let mut seed: u64 = 0x5717_C4E5;
        let mut next = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let coins = ["SOAK0", "xyz:SOAK1", "SOAK2", "xyz:SOAK3"];
        let active_on_file = |network: Network| {
            Config::load(&path)
                .unwrap()
                .account(network)
                .account_address
                .clone()
        };
        let (mut switched, mut refused, mut traded, mut resumed) = (0u32, 0u32, 0u32, 0u32);
        let mut tid = 1_000u64;
        for step in 0..steps {
            let coin = coins[(next() % 4) as usize];
            match next() % 10 {
                0..=2 => {
                    let body = json!({ "coin": coin, "is_buy": next() % 2 == 0, "usd": 50 + next() % 400 });
                    let _ = post_json(&state, "/api/chase/start", body).await;
                }
                3 => {
                    // a seller or a buyer trades through every order of ours on this market
                    let buy = next() % 2 == 0;
                    let px = if buy {
                        rust_decimal::Decimal::from(1_000_000)
                    } else {
                        rust_decimal::Decimal::new(1, 2)
                    };
                    tid += 1;
                    let print = hl_core::ws::Trade {
                        coin: coin.into(),
                        side: if buy { "B".into() } else { "A".into() },
                        px,
                        sz: rust_decimal::Decimal::from(100_000),
                        time: now_ms(),
                        tid,
                        users: None,
                    };
                    let message = hl_core::ws::WsMessage {
                        event: hl_core::ws::WsEvent::Trades(vec![print]),
                        recv_at: std::time::Instant::now(),
                    };
                    let _ = state.core.read().await.tx.send(core::CoreMsg::Ws(message));
                    traded += 1;
                }
                4 => {
                    let _ = post_json(&state, "/api/cancel-all", json!({})).await;
                    // sometimes the user waits until the desk is idle (canceled orders settle for
                    // a moment, late fills included) and switches right then
                    if next() % 2 == 0 {
                        for _ in 0..60 {
                            let active = state
                                .core
                                .read()
                                .await
                                .request(ApiRequest::ActiveCount)
                                .await
                                .unwrap();
                            if active["blockers"].as_array().is_some_and(Vec::is_empty) {
                                break;
                            }
                            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                        }
                    }
                }
                5 => {
                    let _ = post_json(&state, "/api/flatten-all", json!({})).await;
                }
                6 if next() % 3 == 0 => {
                    let network = if next() % 2 == 0 {
                        "testnet"
                    } else {
                        "mainnet"
                    };
                    let _ = post_json(&state, "/api/session", json!({ "network": network })).await;
                }
                _ => {
                    let network = state.core.read().await.network;
                    let before = active_on_file(network);
                    let pick = next() % 5;
                    let address = accounts
                        .get(pick as usize)
                        .copied()
                        .unwrap_or("0x00000000000000000000000000000000000000ff");
                    let blockers = state
                        .core
                        .read()
                        .await
                        .request(ApiRequest::ActiveCount)
                        .await
                        .unwrap()["blockers"]
                        .as_array()
                        .map(Vec::len)
                        .unwrap_or(0);
                    let shown_before = active_on_file(network).to_lowercase();
                    let waiting = state
                        .desks
                        .lock()
                        .await
                        .iter()
                        .any(|d| d.address == address && d.network == network);
                    let (status, answer) = post_json(
                        &state,
                        "/api/accounts/select",
                        json!({ "address": address }),
                    )
                    .await;
                    let saved = accounts.contains(&address);
                    if status == StatusCode::OK {
                        switched += 1;
                        assert!(saved, "step {step}: switched to {address}: {answer}");
                        assert_eq!(
                            active_on_file(network).to_lowercase(),
                            address,
                            "step {step}"
                        );
                        let summary = state
                            .core
                            .read()
                            .await
                            .request(ApiRequest::DeskSummary)
                            .await
                            .unwrap();
                        assert_eq!(
                            summary["account"], address,
                            "step {step}: the desk on screen"
                        );
                        if answer["data"]["unchanged"] == true {
                            assert_eq!(shown_before, address, "step {step}");
                        } else if answer["data"]["resumed"] == true {
                            resumed += 1;
                            assert!(waiting, "step {step}: resumed a desk that was not waiting");
                        } else {
                            assert!(!waiting, "step {step}: a waiting desk was not resumed");
                            let fresh = state
                                .core
                                .read()
                                .await
                                .request(ApiRequest::ExtState)
                                .await
                                .unwrap();
                            assert_eq!(
                                fresh["positions"].as_array().map(Vec::len),
                                Some(0),
                                "step {step}: {fresh}"
                            );
                            assert_eq!(
                                fresh["orders"].as_array().map(Vec::len),
                                Some(0),
                                "step {step}: {fresh}"
                            );
                            assert_eq!(fresh["scorecard"]["fills"], 0, "step {step}: {fresh}");
                            assert_eq!(
                                fresh["tasks"]["smart_maker"].as_array().map(Vec::len),
                                Some(0),
                                "step {step}"
                            );
                        }
                        // a desk that had work when it left the screen runs on in the background
                        if blockers > 0 && shown_before != address {
                            assert!(
                                state
                                    .desks
                                    .lock()
                                    .await
                                    .iter()
                                    .any(|d| d.address == shown_before),
                                "step {step}: the working desk of {shown_before} was not kept"
                            );
                        }
                    } else {
                        refused += 1;
                        let error = answer["error"].as_str().unwrap_or_default();
                        assert!(
                            !saved || error.contains("desks run at once"),
                            "step {step}: a saved account was refused: {error}"
                        );
                        assert_eq!(
                            active_on_file(network),
                            before,
                            "step {step}: a refused switch changed the file"
                        );
                    }
                }
            }
        }
        println!("account switch fuzz: {steps} steps, {switched} switches ({resumed} back to a desk left running), {refused} refused, {traded} trades");
        assert!(
            steps < 200 || (switched > 0 && refused > 0 && resumed > 0),
            "switched {switched}, resumed {resumed}, refused {refused}"
        );
        desks_api::stop_background_desks(&state).await;
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    /// The header's network switch, end to end: the new core runs on the network asked for, the
    /// choice is on file for the next start, and the page is told so.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn network_switch_is_remembered_and_announced() {
        let cfg = temp_config("netswitch");
        let path = cfg.path.clone();
        let state = offline_state(cfg, "127.0.0.1:8787".parse().unwrap());
        let mut feed = state.ui.subscribe();
        let (status, answer) =
            post_json(&state, "/api/session", json!({ "network": "testnet" })).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["data"]["network"], "testnet");
        assert_eq!(answer["data"]["network_saved"], "testnet");
        assert_eq!(answer["data"]["save_error"], Value::Null);
        let hello = next_hello(&mut feed, |h| h["network_saved"] == "testnet").await;
        assert_eq!(hello["network"], "testnet");
        assert_eq!(
            Config::load(&path).unwrap().start_network(None, false),
            Network::Mainnet,
            "the choice is on file, but a paper start does not follow it"
        );
        // A mode change alone leaves the remembered network alone.
        let (status, _) = post_json(&state, "/api/session", json!({ "exec_mode": "paper" })).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            Config::load(&path).unwrap().last_network,
            Some(Network::Testnet)
        );
        // Now the page shows testnet and the engine runs testnet: LIVE passes the network check
        // (and falls back to paper here, where no agent key exists).
        let (status, live) = post_json(
            &state,
            "/api/session",
            json!({ "exec_mode": "live", "expect_network": "testnet", "expect_account": "" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{live}");
        let (status, stale_page) = post_json(
            &state,
            "/api/session",
            json!({ "exec_mode": "live", "expect_network": "mainnet", "expect_account": "" }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(
            stale_page["error"]
                .as_str()
                .unwrap_or_default()
                .starts_with("network mismatch:"),
            "{stale_page}"
        );
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    /// Going to the other network never takes LIVE along: that network comes up in PAPER and goes
    /// LIVE only through its own confirmation, which names it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn network_switch_comes_up_in_paper() {
        static ASKED: std::sync::Mutex<Vec<(Network, ExecMode)>> =
            std::sync::Mutex::new(Vec::new());
        // as if every LIVE request were granted, which an offline core never does by itself
        fn spawn_as_asked(
            cfg: Config,
            network: Network,
            mode: ExecMode,
            ui: UiTx,
            ext: core::ExtLink,
        ) -> Result<CoreHandle, String> {
            ASKED.lock().unwrap().push((network, mode));
            let mut handle = crate::core::spawn_offline_as(cfg, network, mode, ui, ext)?;
            handle.exec_mode = mode;
            Ok(handle)
        }
        let cfg = temp_config("netlive");
        let path = cfg.path.clone();
        let ext = crate::ext_api::ExtRuntime::new(&cfg);
        let core = crate::core::spawn_offline(ext.link());
        let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
        let mut state = AppState::new(cfg, core, ui, ext, "127.0.0.1:8787".parse().unwrap());
        state.spawn_core = spawn_as_asked;
        let state = Arc::new(state);
        let (status, answer) =
            post_json(&state, "/api/session", json!({ "network": "testnet" })).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        let (status, answer) = post_json(
            &state,
            "/api/session",
            json!({ "exec_mode": "live", "expect_network": "testnet", "expect_account": "" }),
        )
        .await;
        assert_eq!(
            (status, answer["data"]["exec_mode"].as_str()),
            (StatusCode::OK, Some("live")),
            "{answer}"
        );
        let (status, answer) =
            post_json(&state, "/api/session", json!({ "network": "mainnet" })).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["data"]["exec_mode"], "paper", "{answer}");
        assert_eq!(
            ASKED.lock().unwrap().last().copied(),
            Some((Network::Mainnet, ExecMode::Paper))
        );
        assert_eq!(answer["data"]["network_saved"], "mainnet");
        // a LIVE start without --network now refuses: the header says mainnet, kerf.toml testnet
        let on_file = Config::load(&path).unwrap();
        assert!(on_file
            .live_start_network(None)
            .unwrap_err()
            .starts_with("LIVE start refused"));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    /// A switch of account comes up in PAPER whatever the mode was: LIVE was confirmed for the
    /// account before it. (The builder approval does not change who trades: LIVE stays asked for.)
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn account_switch_comes_up_in_paper() {
        static ASKED: std::sync::Mutex<Vec<(Network, ExecMode)>> =
            std::sync::Mutex::new(Vec::new());
        fn spawn_as_asked(
            cfg: Config,
            network: Network,
            mode: ExecMode,
            ui: UiTx,
            ext: core::ExtLink,
        ) -> Result<CoreHandle, String> {
            ASKED.lock().unwrap().push((network, mode));
            let mut handle = crate::core::spawn_offline_as(cfg, network, mode, ui, ext)?;
            handle.exec_mode = mode;
            Ok(handle)
        }
        let mut cfg = temp_config("acctlive");
        let (a, b) = (
            "0x00000000000000000000000000000000000000a1",
            "0x00000000000000000000000000000000000000b2",
        );
        cfg.testnet.account_address = a.into();
        cfg.testnet.accounts = vec![
            crate::config::SavedAccount {
                name: "A".into(),
                address: a.into(),
            },
            crate::config::SavedAccount {
                name: "B".into(),
                address: b.into(),
            },
        ];
        let path = cfg.path.clone();
        let ext = crate::ext_api::ExtRuntime::new(&cfg);
        let core = crate::core::spawn_offline(ext.link());
        let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
        let mut state = AppState::new(cfg, core, ui, ext, "127.0.0.1:8787".parse().unwrap());
        state.spawn_core = spawn_as_asked;
        let state = Arc::new(state);
        post_json(&state, "/api/session", json!({ "network": "testnet" })).await;
        let (status, live) = post_json(
            &state,
            "/api/session",
            json!({ "exec_mode": "live", "expect_network": "testnet", "expect_account": a }),
        )
        .await;
        assert_eq!(
            (status, live["data"]["exec_mode"].as_str()),
            (StatusCode::OK, Some("live")),
            "{live}"
        );
        let (status, switched) =
            post_json(&state, "/api/accounts/select", json!({ "address": b })).await;
        assert_eq!(status, StatusCode::OK, "{switched}");
        assert_eq!(switched["data"]["exec_mode"], "paper");
        assert_eq!(
            ASKED.lock().unwrap().last().copied(),
            Some((Network::Testnet, ExecMode::Paper))
        );
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    /// The old core is muted for a switch (so it cannot show its account after the new core's
    /// first state); a switch whose new core cannot start leaves it the desk's, talking again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn failed_switch_keeps_the_old_core_talking() {
        fn spawn_fails(
            _: Config,
            _: Network,
            _: ExecMode,
            _: UiTx,
            _: core::ExtLink,
        ) -> Result<CoreHandle, String> {
            Err("the agent key could not be read".into())
        }
        let cfg = temp_config("failswitch");
        let path = cfg.path.clone();
        let ext = crate::ext_api::ExtRuntime::new(&cfg);
        let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
        let core = crate::core::spawn_offline_as(
            cfg.clone(),
            Network::Mainnet,
            ExecMode::Paper,
            ui.clone(),
            ext.link(),
        )
        .unwrap();
        let mut state = AppState::new(
            cfg,
            core,
            ui.clone(),
            ext,
            "127.0.0.1:8787".parse().unwrap(),
        );
        state.spawn_core = spawn_fails;
        let state = Arc::new(state);
        let (status, answer) =
            post_json(&state, "/api/session", json!({ "network": "testnet" })).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
        assert!(
            answer["error"]
                .as_str()
                .unwrap_or_default()
                .contains("agent key"),
            "{answer}"
        );
        let mut listener = ui.subscribe();
        let _ = state.core.read().await.request(ApiRequest::Resync).await;
        let pushed = tokio::time::timeout(crate::test_timing::fuse_secs(2), listener.recv()).await;
        assert!(
            matches!(pushed, Ok(Ok(_))),
            "the old core went silent after a failed switch"
        );
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    async fn wait_until_idle(state: &Shared) {
        for _ in 0..100 {
            let active = state
                .core
                .read()
                .await
                .request(ApiRequest::ActiveCount)
                .await
                .unwrap();
            if active["blockers"].as_array().is_some_and(Vec::is_empty) {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        panic!("the desk did not become idle");
    }

    /// A Smart Maker that starts while a switch of account or agent key waits for the core: the
    /// switch is refused, and kerf.toml, the agent key and kerf.network stay byte for byte as they
    /// were (they used to be written before the blockers were checked on the locked core). Once the
    /// desk is idle, the same switch goes through and is saved.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn switch_refused_meanwhile_leaves_every_file_untouched() {
        let (main, sub, third) = (
            "0x00000000000000000000000000000000000000a1",
            "0x00000000000000000000000000000000000000a2",
            "0x00000000000000000000000000000000000000a3",
        );
        let mut cfg = temp_config("switch-race");
        cfg.save_account(Network::Mainnet, "Main", main).unwrap();
        cfg.save_account(Network::Mainnet, "Sub", sub).unwrap();
        cfg.save().unwrap();
        cfg.remember_network(Network::Mainnet).unwrap();
        // a key that a forced new one would replace
        cfg.create_agent(Network::Mainnet, false).unwrap();
        let dir = cfg.dir();
        let files = [
            cfg.path.clone(),
            cfg.agent_key_path(Network::Mainnet),
            dir.join(crate::config::NETWORK_FILE),
        ];
        let snapshot = || {
            files
                .iter()
                .map(|file| std::fs::read(file).unwrap())
                .collect::<Vec<_>>()
        };
        let before = snapshot();
        let state = offline_state(cfg, "127.0.0.1:8787".parse().unwrap());
        let switches = [
            ("/api/accounts/select", json!({ "address": sub })),
            ("/api/onboarding/account", json!({ "address": third })),
            ("/api/onboarding/agent", json!({ "force": true })),
        ];
        for (uri, body) in switches {
            // The test holds the core, so the switch waits for it; a task starts meanwhile.
            let held = state.core.read().await;
            let switch = {
                let state = state.clone();
                tokio::spawn(async move { post_json(&state, uri, body).await })
            };
            // time enough for a switch that writes before it locks the core to have written
            for _ in 0..50 {
                if snapshot() != before {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            let chase: ChaseParams =
                serde_json::from_value(json!({ "coin": "xyz:SOAK1", "is_buy": true, "usd": 200 }))
                    .unwrap();
            held.request(ApiRequest::ChaseStart(chase)).await.unwrap();
            drop(held);
            let (status, answer) = switch.await.unwrap();
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {answer}");
            let error = answer["error"].as_str().unwrap_or_default();
            assert!(
                error.starts_with(STOP_ENGINES_FIRST) && error.contains("1 Smart Maker task"),
                "{uri}: {error}"
            );
            // (not assert_eq: a failure must not print the key)
            assert!(
                snapshot() == before,
                "{uri}: a refused switch changed kerf.toml, the agent key or kerf.network"
            );
            assert_eq!(
                state.cfg.read().unwrap().mainnet.account_address,
                main,
                "{uri}: the desk's config moved on"
            );
            let (status, _) = post_json(&state, "/api/cancel-all", json!({})).await;
            assert_eq!(status, StatusCode::OK);
            wait_until_idle(&state).await;
        }
        let (status, answer) =
            post_json(&state, "/api/accounts/select", json!({ "address": sub })).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(
            Config::load(&files[0]).unwrap().mainnet.account_address,
            sub
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A switch of account or agent key whose new core cannot start: the old core stays the desk's,
    /// and kerf.toml and the key file name what it trades - as they were before the switch.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn failed_account_switch_puts_the_files_back() {
        fn spawn_fails(
            _: Config,
            _: Network,
            _: ExecMode,
            _: UiTx,
            _: core::ExtLink,
        ) -> Result<CoreHandle, String> {
            Err("the agent key could not be read".into())
        }
        let (a, b) = (
            "0x00000000000000000000000000000000000000a1",
            "0x00000000000000000000000000000000000000b2",
        );
        let mut cfg = temp_config("failaccount");
        cfg.save_account(Network::Mainnet, "A", a).unwrap();
        cfg.save_account(Network::Mainnet, "B", b).unwrap();
        cfg.save().unwrap();
        let (path, key) = (cfg.path.clone(), cfg.agent_key_path(Network::Mainnet));
        let toml = std::fs::read(&path).unwrap();
        let ext = crate::ext_api::ExtRuntime::new(&cfg);
        let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
        let core = crate::core::spawn_offline_as(
            cfg.clone(),
            Network::Mainnet,
            ExecMode::Paper,
            ui.clone(),
            ext.link(),
        )
        .unwrap();
        let mut state = AppState::new(cfg, core, ui, ext, "127.0.0.1:8787".parse().unwrap());
        state.spawn_core = spawn_fails;
        let state = Arc::new(state);
        for (uri, body) in [
            ("/api/accounts/select", json!({ "address": b })),
            (
                "/api/onboarding/account",
                json!({ "address": "0x00000000000000000000000000000000000000c3" }),
            ),
        ] {
            let (status, answer) = post_json(&state, uri, body).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {answer}");
            assert!(
                std::fs::read(&path).unwrap() == toml,
                "{uri}: kerf.toml names another account than the desk trades"
            );
            assert_eq!(
                state.cfg.read().unwrap().mainnet.account_address,
                a,
                "{uri}"
            );
        }
        let (status, answer) = post_json(&state, "/api/onboarding/agent", json!({})).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
        assert!(
            !key.exists(),
            "a first agent key that no core took up stays on disk"
        );
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    /// The mainnet finding: a desk started without an account and bound through the API stayed
    /// in PAPER and the answer did not say so. Every switch now answers the mode in force, why
    /// it is PAPER and whether LIVE is one switch away; `go_live` asks for LIVE in the same call
    /// and must name the network it means.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn binding_an_account_answers_the_mode_and_its_reason() {
        let (a, b) = (
            "0x00000000000000000000000000000000000000d1",
            "0x00000000000000000000000000000000000000d2",
        );
        let cfg = temp_config("bind-mode");
        cfg.save().unwrap();
        let path = cfg.path.clone();
        let state = offline_state(cfg, "127.0.0.1:8787".parse().unwrap());
        let (status, bound) =
            post_json(&state, "/api/onboarding/account", json!({ "address": a })).await;
        assert_eq!(status, StatusCode::OK, "{bound}");
        let data = &bound["data"];
        assert_eq!(data["mode"], "paper", "{data}");
        assert_eq!(data["exec_mode"], "paper");
        assert_eq!(data["live_ready"], false);
        let reason = data["mode_reason"].as_str().unwrap_or_default();
        assert!(reason.starts_with("LIVE is not possible yet:"), "{reason}");
        assert!(
            data["live_blockers"]
                .as_array()
                .is_some_and(|b| !b.is_empty()),
            "{data}"
        );
        assert_eq!(state.core.read().await.requested_mode, ExecMode::Paper);

        // LIVE in the same call, but the caller does not say for which network: refused, and
        // nothing is saved
        let toml = std::fs::read(&path).unwrap();
        let (status, refused) = post_json(
            &state,
            "/api/onboarding/account",
            json!({ "address": b, "go_live": true }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
        assert!(
            refused["error"]
                .as_str()
                .unwrap_or_default()
                .starts_with("network mismatch:"),
            "{refused}"
        );
        assert!(std::fs::read(&path).unwrap() == toml);
        let (status, wrong) = post_json(
            &state,
            "/api/onboarding/account",
            json!({ "address": b, "go_live": true, "expect_network": "testnet" }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{wrong}");
        assert!(std::fs::read(&path).unwrap() == toml);

        // named: LIVE is asked of the new core; this test core cannot trade, so the answer says
        // PAPER and why instead of leaving the caller to find out
        let (status, asked) = post_json(
            &state,
            "/api/onboarding/account",
            json!({ "address": b, "go_live": true, "expect_network": "mainnet" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{asked}");
        assert_eq!(state.core.read().await.requested_mode, ExecMode::Live);
        assert_eq!(asked["data"]["mode"], "paper");
        assert!(
            asked["data"]["mode_reason"]
                .as_str()
                .unwrap_or_default()
                .contains("offline test core"),
            "{asked}"
        );
        assert_eq!(state.cfg.read().unwrap().mainnet.account_address, b);

        // the other switches carry the same fields
        for (uri, body) in [
            ("/api/accounts/select", json!({ "address": a })),
            ("/api/session", json!({ "exec_mode": "paper" })),
        ] {
            let (status, answer) = post_json(&state, uri, body).await;
            assert_eq!(status, StatusCode::OK, "{uri}: {answer}");
            for field in ["mode", "mode_reason", "live_ready", "live_blockers"] {
                assert!(
                    answer["data"].get(field).is_some(),
                    "{uri} has no {field}: {answer}"
                );
            }
        }
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    /// The settings the page keeps across restarts: stored by section, answered with the file's
    /// version, pushed to every window, refused in the words the page shows.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn page_settings_are_kept_by_section_and_pushed_to_every_window() {
        let cfg = temp_config("prefs");
        cfg.save().unwrap();
        let dir = cfg.dir();
        let state = offline_state(cfg, "127.0.0.1:8787".parse().unwrap());
        let mut window = state.ui.subscribe();
        let (status, saved) = post_json(
            &state,
            "/api/prefs",
            json!({ "section": "hotkeys", "value": { "v": 1, "buy_market": "Shift+B" } }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{saved}");
        assert_eq!(saved["data"]["schema_version"], crate::prefs::PREFS);
        assert_eq!(
            saved["data"]["sections"]["hotkeys"]["buy_market"],
            "Shift+B"
        );
        let pushed = loop {
            let text = tokio::time::timeout(crate::test_timing::fuse_secs(2), window.recv())
                .await
                .expect("the windows are told")
                .unwrap();
            let message: Value = serde_json::from_str(&text).unwrap();
            if message["t"] == "prefs" {
                break message;
            }
        };
        assert_eq!(pushed["sections"]["hotkeys"]["v"], 1);
        assert!(dir.join(crate::prefs::PREFS_FILE).exists());
        let (status, refused) = post_json(
            &state,
            "/api/prefs",
            json!({ "section": "Hot Keys", "value": {} }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
        assert!(refused["error"]
            .as_str()
            .unwrap_or_default()
            .contains("a section's name is 1-32 characters"));
        let (status, refused) = post_json(
            &state,
            "/api/prefs",
            json!({ "section": "chart", "value": [1] }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");

        // layouts: no count limit, and a rename
        for i in 0..30 {
            let (status, answer) = post_json(
                &state,
                "/api/layouts/save",
                json!({ "name": format!("w{i}"), "layout": { "v": 2 } }),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{answer}");
        }
        let (status, renamed) = post_json(
            &state,
            "/api/layouts/rename",
            json!({ "name": "w7", "to": "Scalp desk" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{renamed}");
        let layouts = renamed["data"]["layouts"].as_array().unwrap();
        assert_eq!(layouts.len(), 30);
        assert!(layouts.iter().any(|l| l["name"] == "Scalp desk"));
        let (status, clash) = post_json(
            &state,
            "/api/layouts/rename",
            json!({ "name": "w8", "to": "scalp desk" }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{clash}");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A forced new agent key that no new core takes up: the key it replaced comes back byte for
    /// byte, readable by this account only (also in a folder that grants Authenticated Users
    /// Modify, like a second drive). The old core still signs with that key, and the next start
    /// must find it. (The replaced key used to be lost.)
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn failed_agent_replacement_puts_the_old_key_back() {
        fn spawn_fails(
            _: Config,
            _: Network,
            _: ExecMode,
            _: UiTx,
            _: core::ExtLink,
        ) -> Result<CoreHandle, String> {
            Err("the agent key could not be read".into())
        }
        let mut cfg = temp_config("failkey");
        #[cfg(windows)]
        {
            let granted = std::process::Command::new("icacls")
                .arg(cfg.dir())
                .args(["/grant", "*S-1-5-11:(OI)(CI)(M)"])
                .output()
                .unwrap();
            assert!(granted.status.success());
        }
        cfg.save().unwrap();
        cfg.create_agent(Network::Mainnet, false).unwrap();
        let key = cfg.agent_key_path(Network::Mainnet);
        let old = std::fs::read(&key).unwrap();
        let ext = crate::ext_api::ExtRuntime::new(&cfg);
        let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
        let core = crate::core::spawn_offline_as(
            cfg.clone(),
            Network::Mainnet,
            ExecMode::Paper,
            ui.clone(),
            ext.link(),
        )
        .unwrap();
        let mut state = AppState::new(cfg, core, ui, ext, "127.0.0.1:8787".parse().unwrap());
        state.spawn_core = spawn_fails;
        let state = Arc::new(state);
        let (status, answer) =
            post_json(&state, "/api/onboarding/agent", json!({ "force": true })).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
        // (not assert_eq: a failure must not print the key)
        assert!(
            std::fs::read(&key).unwrap() == old,
            "the replaced agent key did not come back"
        );
        #[cfg(windows)]
        {
            let acl = String::from_utf8_lossy(
                &std::process::Command::new("icacls")
                    .arg(&key)
                    .output()
                    .unwrap()
                    .stdout,
            )
            .to_string();
            assert!(
                !acl.contains("Authenticated Users") && !acl.contains("(I)"),
                "{acl}"
            );
        }
        let _ = std::fs::remove_dir_all(key.parent().unwrap());
    }

    /// A change of account that kerf.toml cannot take (a folder stands where the file goes) is
    /// refused and changes nothing in the desk either: its config keeps the accounts and the active
    /// one it had, as the file and the core do. (The config used to be changed before the save.)
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn unsaved_account_change_changes_nothing() {
        let (a, b, c) = (
            "0x00000000000000000000000000000000000000a1",
            "0x00000000000000000000000000000000000000b2",
            "0x00000000000000000000000000000000000000c3",
        );
        let mut cfg = temp_config("unsaved");
        cfg.save_account(Network::Mainnet, "A", a).unwrap();
        cfg.save_account(Network::Mainnet, "B", b).unwrap();
        std::fs::create_dir_all(&cfg.path).unwrap();
        let dir = cfg.dir();
        let state = offline_state(cfg, "127.0.0.1:8787".parse().unwrap());
        let changes = [
            ("/api/accounts/select", json!({ "address": b })),
            ("/api/onboarding/account", json!({ "address": c })),
            ("/api/accounts/save", json!({ "name": "C", "address": c })),
        ];
        for (uri, body) in changes {
            let (status, answer) = post_json(&state, uri, body).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {answer}");
            let cfg = state.cfg.read().unwrap();
            assert_eq!(
                (
                    cfg.mainnet.account_address.as_str(),
                    cfg.mainnet.accounts.len()
                ),
                (a, 2),
                "{uri}: the desk's config changed, kerf.toml did not"
            );
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A switch that waits for the core while QUIT ENGINE comes in stops there: nothing is written
    /// and no new core starts while KERF shuts down. (The shutdown was checked only before the wait.)
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn switch_waiting_for_the_core_stops_at_quit() {
        let (a, b) = (
            "0x00000000000000000000000000000000000000a1",
            "0x00000000000000000000000000000000000000b2",
        );
        let mut cfg = temp_config("quit-switch");
        cfg.save_account(Network::Mainnet, "A", a).unwrap();
        cfg.save_account(Network::Mainnet, "B", b).unwrap();
        cfg.save().unwrap();
        let path = cfg.path.clone();
        let toml = std::fs::read(&path).unwrap();
        let state = offline_state(cfg, "127.0.0.1:8787".parse().unwrap());
        let held = state.core.read().await;
        let switch = {
            let state = state.clone();
            tokio::spawn(async move {
                post_json(&state, "/api/accounts/select", json!({ "address": b })).await
            })
        };
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        state.stopping.store(true, Ordering::SeqCst);
        drop(held);
        let (status, answer) = switch.await.unwrap();
        assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
        assert_eq!(answer["error"], STOPPING, "{answer}");
        assert!(
            std::fs::read(&path).unwrap() == toml,
            "kerf.toml was written after QUIT ENGINE"
        );
        assert_eq!(state.cfg.read().unwrap().mainnet.account_address, a);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    /// JOURNAL and Export CSV: the desk's own journal file (per network, mode and account), the
    /// range asked for, a download that is valid CSV - and only for the signed-in browser.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn journal_summary_and_csv_export() {
        let cfg = temp_config("journal");
        let dir = cfg.dir();
        let state = offline_state(cfg, "127.0.0.1:8787".parse().unwrap());
        // a desk on testnet paper keeps its journal next to its config
        let (status, _) = post_json(&state, "/api/session", json!({ "network": "testnet" })).await;
        assert_eq!(status, StatusCode::OK);
        let cookie = state.session.cookie_header();
        let read = |uri: &'static str| {
            let state = state.clone();
            let cookie = cookie.clone();
            async move {
                let response = get(&state, uri, Some(&cookie)).await;
                let (status, headers) = (response.status(), response.headers().clone());
                let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
                    .await
                    .unwrap();
                (status, headers, String::from_utf8_lossy(&bytes).to_string())
            }
        };
        let (status, _, body) = read("/api/journal?range=all").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let empty: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(empty["data"]["rows"], json!([]));
        assert_eq!(
            (
                empty["data"]["network"].as_str(),
                empty["data"]["mode"].as_str()
            ),
            (Some("testnet"), Some("paper"))
        );
        assert_eq!(
            empty["data"]["file"]["name"],
            "kerf-journal-testnet-paper-noaccount.jsonl"
        );

        // one Smart Maker filled by a seller trading through its bid
        let coin = "xyz:SOAK1";
        let (status, started) = post_json(
            &state,
            "/api/chase/start",
            json!({ "coin": coin, "is_buy": true, "usd": 200 }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{started}");
        let print = hl_core::ws::Trade {
            coin: coin.into(),
            side: "A".into(),
            px: rust_decimal::Decimal::ONE,
            sz: rust_decimal::Decimal::from(1_000),
            time: now_ms(),
            tid: 11,
            users: None,
        };
        let message = hl_core::ws::WsMessage {
            event: hl_core::ws::WsEvent::Trades(vec![print]),
            recv_at: std::time::Instant::now(),
        };
        state
            .core
            .read()
            .await
            .tx
            .send(core::CoreMsg::Ws(message))
            .map_err(|_| "core gone")
            .unwrap();
        let mut summary = Value::Null;
        for _ in 0..100 {
            let (_, _, body) = read("/api/journal?range=session").await;
            summary = serde_json::from_str(&body).unwrap();
            if summary["data"]["total"]["trades"] == 1 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert_eq!(summary["data"]["rows"][0]["coin"], coin, "{summary}");
        assert_eq!(summary["data"]["rows"][0]["maker_pct"], 100.0);
        assert_eq!(summary["data"]["range"], "session");

        let (status, headers, csv) = read("/api/journal.csv?range=all").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            headers.get(CONTENT_TYPE).unwrap(),
            "text/csv; charset=utf-8"
        );
        let disposition = headers
            .get(axum::http::header::CONTENT_DISPOSITION)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(
            disposition.starts_with("attachment; filename=\"kerf-journal-testnet-all-")
                && disposition.ends_with(".csv\""),
            "{disposition}"
        );
        let lines: Vec<&str> = csv.split("\r\n").filter(|l| !l.is_empty()).collect();
        assert_eq!(lines.len(), 2, "{csv:?}");
        assert!(lines[0].starts_with(
            "time_utc,trade_id,market,name,owner,side,price,size,notional_usd,liquidity"
        ));
        assert!(
            lines[1].contains(&format!(",{coin},{coin},engine#"))
                && lines[1].contains(",BUY,")
                && lines[1].contains(",maker,"),
            "{}",
            lines[1]
        );
        assert!(
            !csv.replace("\r\n", "").contains('\n'),
            "RFC 4180 line ends only"
        );

        // ANALYTICS reads the same journal: the fill is in its metrics, its day in the calendar
        let (status, _, body) = read("/api/analytics?range=all").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let report: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(report["data"]["metrics"]["fills"], json!(1), "{body}");
        assert_eq!(report["data"]["days"].as_array().map(Vec::len), Some(1));
        assert_eq!(report["data"]["range"], json!("all"));
        let (status, headers, days) = read("/api/analytics.csv?range=all").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            headers.get(CONTENT_TYPE).unwrap(),
            "text/csv; charset=utf-8"
        );
        assert!(
            days.starts_with("date_utc,net_usd") && days.lines().count() == 2,
            "{days}"
        );
        assert_eq!(
            get(&state, "/api/analytics?range=all", None).await.status(),
            StatusCode::UNAUTHORIZED
        );

        let (status, _, body) = read("/api/journal?range=year").await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body.contains("unknown range"), "{body}");
        assert_eq!(
            get(&state, "/api/journal?range=all", None).await.status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            get(&state, "/api/journal.csv?range=all", None)
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// While KERF shuts down, cancels and closes still reach the engines; whatever could open or
    /// add to a position is refused.
    #[test]
    fn shutdown_allows_only_risk_reducing() {
        for request in [
            ApiRequest::CancelAll,
            ApiRequest::FlattenAll {
                sell_spot: Some(true),
            },
            ApiRequest::FlattenAll {
                sell_spot: Some(false),
            },
            ApiRequest::Flatten { coin: "BTC".into() },
            ApiRequest::ClosePosition {
                coin: "BTC".into(),
                fraction: 1.0,
                maker: true,
            },
            ApiRequest::CancelOrder {
                coin: "BTC".into(),
                oid: 1,
            },
            ApiRequest::OneClickCancelLevel {
                coin: "BTC".into(),
                px: 1.0,
            },
            ApiRequest::ChaseCancel { id: 1 },
            ApiRequest::LadderPull { id: 1 },
            ApiRequest::LadderCancel { id: 1 },
            ApiRequest::PairClose { id: 1, mode: None },
        ] {
            assert!(reduces_risk(&request));
        }
        for request in [
            ApiRequest::OneClickOrder {
                coin: "BTC".into(),
                is_buy: true,
                px: 1.0,
                usd: 20.0,
                reduce_only: false,
            },
            ApiRequest::PaperDemo { coin: None },
            ApiRequest::OneClickArm { on: true },
        ] {
            assert!(!reduces_risk(&request));
        }
    }

    /// Random Host / Origin values of the shape a browser can send (a lowercase DNS name, an IPv4
    /// address or a bracketed IPv6 address, with an optional port). Host is accepted exactly when
    /// it is 127.0.0.1, localhost or [::1] with a valid port or none. Origin needs the same host,
    /// `http`, and exactly the desk's port.
    #[test]
    fn fuzz_host_and_origin_checks() {
        let steps: u64 = std::env::var("KERF_FUZZ_STEPS")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(100_000);
        let mut seed: u64 = 0xA076_1D64_78BD_642F;
        let mut next = move || {
            seed ^= seed >> 12;
            seed ^= seed << 25;
            seed ^= seed >> 27;
            seed.wrapping_mul(0x2545_F491_4F6C_DD1D)
        };
        let fragments = [
            "localhost",
            "127.0.0.1",
            "evil",
            "example",
            "com",
            "0",
            "1",
            "127",
            "local",
            "host",
            "-",
            ".",
            "xn--lcalhost-9za",
            "0.0.0.0",
            "10.0.0.1",
        ];
        let ipv6 = [
            "[::1]",
            "[::2]",
            "[::ffff:7f00:1]",
            "[fe80::1]",
            "[::]",
            "[2001:db8::1]",
        ];
        let desk_port: u16 = 8787;
        let mut local_hosts = 0u64;
        for step in 0..steps {
            let host = if next() % 5 == 0 {
                ipv6[(next() % ipv6.len() as u64) as usize].to_string()
            } else {
                let parts = 1 + next() % 4;
                let joiner = if next() % 2 == 0 { "." } else { "" };
                (0..parts)
                    .map(|_| fragments[(next() % fragments.len() as u64) as usize])
                    .collect::<Vec<_>>()
                    .join(joiner)
            };
            let port = match next() % 4 {
                0 => None,
                1 => Some(u64::from(desk_port)),
                2 => Some(u64::from(DEV_UI_PORT)),
                _ => Some(next() % 70_000),
            };
            let authority = match port {
                Some(port) => format!("{host}:{port}"),
                None => host.clone(),
            };
            let local = matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]");
            let valid_port = port.is_none_or(|p| p <= 65_535);
            assert_eq!(
                is_local_host(&authority),
                local && valid_port,
                "step {step}: Host {authority}"
            );
            let origin_port = port.unwrap_or(80);
            let desk = local
                && (origin_port == u64::from(desk_port)
                    || (cfg!(debug_assertions) && origin_port == u64::from(DEV_UI_PORT)));
            assert_eq!(
                is_desk_origin(&format!("http://{authority}"), desk_port),
                desk,
                "step {step}: Origin http://{authority}"
            );
            assert!(
                !is_desk_origin(&format!("https://{authority}"), desk_port),
                "step {step}: https"
            );
            local_hosts += u64::from(local);
        }
        println!("host / origin checks: {steps} browser-shaped authorities, {local_hosts} local names, no mismatch");
    }

    /// KERF Script over HTTP: the library and the language's names for the editor; scripts
    /// saved as `.kerf` files next to the config, listed, replaced and removed; a strategy that
    /// asks for no limits is refused; an offline desk has no history to run over and says so.
    #[tokio::test]
    async fn scripts_are_kept_and_the_library_is_served() {
        let cfg = temp_config("scripts");
        let dir = cfg.dir();
        let state = offline_state(cfg, "127.0.0.1:8787".parse().unwrap());
        let (status, library) = get_json(&state, "/api/script/library").await;
        assert_eq!(status, StatusCode::OK, "{library}");
        let builtins = library["data"]["library"].as_array().unwrap();
        assert!(builtins.len() >= 17);
        assert!(builtins.iter().any(|b| b["id"] == "supertrend"));
        assert!(library["data"]["functions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f == "rsi"));
        assert!(library["data"]["series"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f == "cvd"));

        let (status, saved) = post_json(
            &state,
            "/api/scripts/save",
            json!({ "name": "My EMA", "source": "plot_line(\"e\", ema(close, 9))" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{saved}");
        assert_eq!(saved["data"]["scripts"][0]["name"], "My EMA");
        let file = std::fs::read_to_string(dir.join("scripts").join("My EMA.kerf")).unwrap();
        assert!(file.starts_with("// schema_version: 1\n"));
        let (_, listed) = get_json(&state, "/api/scripts").await;
        assert_eq!(listed["data"]["scripts"].as_array().unwrap().len(), 1);
        let (status, bad) = post_json(
            &state,
            "/api/scripts/save",
            json!({ "name": "../escape", "source": "" }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
        let (status, removed) =
            post_json(&state, "/api/scripts/remove", json!({ "name": "My EMA" })).await;
        assert_eq!(status, StatusCode::OK, "{removed}");
        assert!(removed["data"]["scripts"].as_array().unwrap().is_empty());

        // a strategy without its three limits is refused before anything is read
        let (status, refused) = post_json(
            &state,
            "/api/script/strategy/start",
            json!({ "name": "x", "source": "enter_long(close > 0)", "coin": "BTC",
                    "interval": "1m", "entry": "ioc", "exit": "flatten" }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(refused["error"].as_str().unwrap().contains("three limits"));
        let (_, strategies) = get_json(&state, "/api/script/strategies").await;
        assert!(strategies["data"]["strategies"]
            .as_array()
            .unwrap()
            .is_empty());

        // the offline desk has no market data: the run says why instead of running on nothing
        let (status, run) = post_json(
            &state,
            "/api/script/run",
            json!({ "source": "plot_line(\"c\", close)", "coin": "BTC", "interval": "1h" }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{run}");
        assert!(!run["error"].as_str().unwrap_or_default().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A strategy started in Propose mode is checked before anything is read: what a proposal cannot
    /// be is refused with the reason, a mode that does not exist is refused, and a body with no mode
    /// is what it always was (it reaches the same check as before).
    #[tokio::test]
    async fn a_strategy_that_proposes_is_checked_before_anything_is_read() {
        let cfg = temp_config("strategy-mode");
        let dir = cfg.dir();
        let state = offline_state(cfg, "127.0.0.1:8787".parse().unwrap());
        let body = |mode: Option<&str>, entry: &str, exit: &str| {
            let mut body = json!({ "name": "x", "source": "enter_long(close > 0)", "coin": "BTC",
                "interval": "1m", "entry": entry, "exit": exit });
            if let Some(mode) = mode {
                body["mode"] = json!(mode);
            }
            body
        };
        let start = "/api/script/strategy/start";
        // an IOC entry and a FLATTEN exit cannot be proposals: the reason names what to pick
        let (status, refused) =
            post_json(&state, start, body(Some("propose"), "ioc", "chase_close")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
        let words = refused["error"].as_str().unwrap();
        assert!(
            words.contains("Smart Maker") && words.contains("Trade mode"),
            "{words}"
        );
        let (status, refused) = post_json(
            &state,
            start,
            body(Some("propose"), "smart_maker", "flatten"),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
        let words = refused["error"].as_str().unwrap();
        assert!(
            words.contains("FLATTEN") && words.contains("Chase Exit"),
            "{words}"
        );
        // a mode that does not exist is not guessed
        let (status, _) = post_json(
            &state,
            start,
            body(Some("autopilot"), "smart_maker", "chase_close"),
        )
        .await;
        assert!(status.is_client_error(), "{status}");
        // Propose with the modes a proposal can be, and Trade (named or not), reach the next check:
        // the three limits, which this body leaves out
        for mode in [Some("propose"), Some("trade"), None] {
            let (status, refused) =
                post_json(&state, start, body(mode, "smart_maker", "chase_close")).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{mode:?}: {refused}");
            assert!(
                refused["error"].as_str().unwrap().contains("three limits"),
                "{mode:?}: {refused}"
            );
        }
        // an IOC entry in Trade mode is what it always was: not refused for its mode
        let (_, trade) = post_json(&state, start, body(Some("trade"), "ioc", "flatten")).await;
        assert!(
            trade["error"].as_str().unwrap().contains("three limits"),
            "{trade}"
        );
        let (_, strategies) = get_json(&state, "/api/script/strategies").await;
        assert!(strategies["data"]["strategies"]
            .as_array()
            .unwrap()
            .is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A window that does not control the desk cannot start a strategy, in either mode (a strategy
    /// that trades places orders; one that proposes fills the page's queue with them), and gets the
    /// standard refusal before anything is read. Stopping one stays open to every window.
    #[tokio::test]
    async fn a_view_only_window_cannot_start_a_strategy_in_either_mode() {
        let state = offline_state(Config::default(), "127.0.0.1:8787".parse().unwrap());
        let cookie = state.session.cookie_header();
        let post = |path: &'static str, connection: u64, body: Value| {
            let (state, cookie) = (state.clone(), cookie.clone());
            async move {
                let response = router(state)
                    .oneshot(
                        Request::builder()
                            .method("POST")
                            .uri(path)
                            .header(HOST, "127.0.0.1:8787")
                            .header(COOKIE, cookie)
                            .header(CONTENT_TYPE, "application/json")
                            .header(CONNECTION_HEADER, connection.to_string())
                            .body(Body::from(body.to_string()))
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                let status = response.status();
                let bytes = axum::body::to_bytes(response.into_body(), 1 << 16)
                    .await
                    .unwrap();
                (status, String::from_utf8_lossy(&bytes).to_string())
            }
        };
        state.ui_sessions.opened(7);
        state.ui_sessions.opened(9);
        assert!(state.ui_sessions.is_view_only(9) && !state.ui_sessions.is_view_only(7));
        let start = "/api/script/strategy/start";
        assert!(CONTROLLER_ONLY.contains(&start));
        let body = |mode: Option<&str>| {
            let mut body = json!({ "name": "x", "source": "enter_long(close > 0)", "coin": "BTC",
                "interval": "1m", "entry": "smart_maker", "exit": "chase_close",
                "limits": { "max_notional_usd": 100, "max_trades_per_hour": 4, "kill_on_drawdown_usd": 5 } });
            if let Some(mode) = mode {
                body["mode"] = json!(mode);
            }
            body
        };
        for mode in [None, Some("trade"), Some("propose")] {
            let (status, text) = post(start, 9, body(mode)).await;
            assert_eq!(status, StatusCode::CONFLICT, "{mode:?}: {text}");
            assert!(
                text.contains(VIEW_ONLY) && text.contains("Take Control Here"),
                "{mode:?}: {text}"
            );
            // the controller is not refused for its window: the strategy's own checks answer
            let (status, text) = post(start, 7, body(mode)).await;
            assert_ne!(status, StatusCode::CONFLICT, "{mode:?}: {text}");
        }
        // nothing was started by the refused ones, and stopping stays open to the window
        let (status, text) = post("/api/script/strategy/stop", 9, json!({ "id": 1 })).await;
        assert_ne!(status, StatusCode::CONFLICT, "{text}");
        let (_, strategies) = get_json(&state, "/api/script/strategies").await;
        assert!(strategies["data"]["strategies"]
            .as_array()
            .unwrap()
            .is_empty());
    }
}
