// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Top traders: the switch (`GET` / `POST /api/top-traders/switch`), the view (`GET
//! /api/top-traders`) and the settings (`POST /api/top-traders/config`).
//!
//! The feature fetches one public file, Hyperliquid's leaderboard, from a host the desk talks to for
//! nothing else, and so it is off until the person agrees: the choice is kept in kerf.toml
//! (`top_traders = true | false`) and applied in the running desk at once, the same way as the
//! reference feeds (`api_reference.rs`): `hl_core::endpoints::check_leaderboard_url` - the one gate
//! of that host - asks the switch before every request, and the desk's reader asks it every tick.
//! The start option `--allow-top-traders` keeps working and wins: with it the page cannot turn the
//! feature off. The view and the settings are the desk's (`core_toptraders.rs`).

use super::*;
use std::sync::atomic::AtomicBool;

/// Where the switch lives: the process-wide gate of `hl_core::endpoints`, or (in tests, which
/// must not open the gate of the whole test process) one of its own.
enum Gate {
    Process,
    #[cfg(test)]
    Local(AtomicBool),
}

pub struct TopTradersSwitch {
    /// the desk was started with `--allow-top-traders`
    cli: AtomicBool,
    gate: Gate,
}

impl TopTradersSwitch {
    /// The desk's: the gate of this process.
    pub fn process() -> Self {
        TopTradersSwitch {
            cli: AtomicBool::new(false),
            gate: Gate::Process,
        }
    }

    /// A switch with a gate of its own.
    #[cfg(test)]
    pub fn local() -> Self {
        TopTradersSwitch {
            cli: AtomicBool::new(false),
            gate: Gate::Local(AtomicBool::new(false)),
        }
    }

    pub(super) fn is_on(&self) -> bool {
        match &self.gate {
            Gate::Process => hl_core::endpoints::leaderboard_allowed(),
            #[cfg(test)]
            Gate::Local(flag) => flag.load(Ordering::SeqCst),
        }
    }

    pub(super) fn set(&self, on: bool) {
        match &self.gate {
            Gate::Process => hl_core::endpoints::set_leaderboard(on),
            #[cfg(test)]
            Gate::Local(flag) => flag.store(on, Ordering::SeqCst),
        }
    }

    /// At start: the flag, or the choice kept in kerf.toml, opens the gate. The flag wins.
    pub fn at_start(&self, cli: bool, cfg: &Config) {
        self.cli.store(cli, Ordering::SeqCst);
        if cli || cfg.top_traders {
            self.set(true);
        }
    }

    pub(super) fn cli(&self) -> bool {
        self.cli.load(Ordering::SeqCst)
    }

    /// What `GET /api/top-traders/switch` answers.
    pub fn view(&self, cfg: &Config) -> Value {
        let source = if self.cli() {
            "cli"
        } else if cfg.top_traders {
            "config"
        } else {
            "off"
        };
        json!({
            "enabled": self.is_on(),
            "source": source,
            "host": hl_core::endpoints::LEADERBOARD_HOST,
            "hosts": [hl_core::endpoints::LEADERBOARD_HOST],
            "url": hl_core::endpoints::LEADERBOARD_URL,
            "restart_required": false,
        })
    }
}

/// `GET /api/top-traders/switch`
pub(super) async fn switch_get(State(state): State<Shared>) -> Response {
    match state.cfg.read() {
        Ok(cfg) => reply(Ok(state.top_traders.view(&cfg))),
        Err(_) => reply(Err("config lock poisoned".into())),
    }
}

#[derive(Deserialize)]
pub(super) struct SwitchBody {
    enabled: bool,
    /// the person was asked and agreed (needed to turn it on, never to turn it off)
    #[serde(default)]
    consent: bool,
}

/// `POST /api/top-traders/switch { enabled, consent }`: refused without consent when turning on;
/// refused when turning off what the start option holds on; otherwise saved to kerf.toml
/// (atomically: a refused save changes nothing) and applied to the running desk.
pub(super) async fn switch_set(
    State(state): State<Shared>,
    Json(body): Json<SwitchBody>,
) -> Response {
    if state.stopping.load(Ordering::SeqCst) {
        return reply(Err(STOPPING.into()));
    }
    if body.enabled && !body.consent {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "code": "consent_required",
                "error": "Turning Top traders on needs your consent: the desk will download Hyperliquid's public leaderboard file (about 39 MB, once an hour or so) from stats-data.hyperliquid.xyz, a host it contacts for nothing else, and read the positions of the best traders from Hyperliquid's API (read-only: no key, no order, nothing of your account). Hyperliquid does not document that file and can change or remove it.",
            })),
        )
            .into_response();
    }
    if !body.enabled && state.top_traders.cli() {
        return reply(Err("KERF was started with --allow-top-traders, which wins over this switch: start it without that option to turn Top traders off".into()));
    }
    let known = state
        .cfg
        .read()
        .map(|cfg| (cfg.top_traders, cfg.path.exists()))
        .unwrap_or_default();
    if known != (body.enabled, true) {
        if let Err(error) = edit_config(&state, |cfg| {
            cfg.top_traders = body.enabled;
            Ok(())
        }) {
            return reply(Err(error));
        }
    }
    state.top_traders.set(body.enabled);
    match state.cfg.read() {
        Ok(cfg) => reply(Ok(state.top_traders.view(&cfg))),
        Err(_) => reply(Err("config lock poisoned".into())),
    }
}

/// `GET /api/top-traders`: the view of the selected market, the same body the desk pushes as
/// `{"t": "top_traders"}`.
pub(super) async fn view_get(State(state): State<Shared>) -> Response {
    ask(&state, ApiRequest::TopTradersView).await
}

/// `POST /api/top-traders/config { count?, window?, alerts?, live_fills?, live_max?, refresh? }`
pub(super) async fn config_set(
    State(state): State<Shared>,
    Json(body): Json<crate::core::TopTradersParams>,
) -> Response {
    ask(&state, ApiRequest::TopTradersConfig(body)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tower::ServiceExt;

    fn desk(cfg: Config) -> Shared {
        let ext = crate::ext_api::ExtRuntime::new(&cfg);
        let core = crate::core::spawn_offline(ext.link());
        let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
        let mut state = AppState::new(cfg, core, ui, ext, "127.0.0.1:8794".parse().unwrap());
        state.top_traders = TopTradersSwitch::local();
        Arc::new(state)
    }

    fn temp_config(tag: &str) -> Config {
        let dir = std::env::temp_dir().join(format!(
            "kerf-top-traders-{tag}-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            ..Config::default()
        }
    }

    async fn call(
        state: &Shared,
        method: &str,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .header(HOST, "127.0.0.1:8794")
            .header(COOKIE, state.session.cookie_header())
            .header(CONTENT_TYPE, "application/json")
            .body(Body::from(body.map(|b| b.to_string()).unwrap_or_default()))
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

    const SWITCH: &str = "/api/top-traders/switch";

    fn on_file(state: &Shared) -> Option<bool> {
        let path = state.cfg.read().unwrap().path.clone();
        path.exists()
            .then(|| Config::load(&path).unwrap().top_traders)
    }

    fn folder_of(state: &Shared) -> std::path::PathBuf {
        state.cfg.read().unwrap().dir()
    }

    /// Off by default, and turned on only with the person's consent: nothing is written, nothing
    /// opens, until then.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn top_traders_is_off_until_the_person_agrees() {
        let state = desk(temp_config("consent"));
        assert!(!Config::default().top_traders, "off by default");
        let (status, answer) = call(&state, "GET", SWITCH, None).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        let view = &answer["data"];
        assert_eq!(
            (
                view["enabled"].clone(),
                view["source"].clone(),
                view["restart_required"].clone()
            ),
            (json!(false), json!("off"), json!(false))
        );
        assert_eq!(view["hosts"], json!(["stats-data.hyperliquid.xyz"]));
        for body in [
            json!({ "enabled": true }),
            json!({ "enabled": true, "consent": false }),
        ] {
            let (status, answer) = call(&state, "POST", SWITCH, Some(body)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
            assert_eq!(answer["code"], "consent_required");
            let text = answer["error"].as_str().unwrap();
            assert!(
                text.contains("needs your consent") && text.contains("stats-data.hyperliquid.xyz"),
                "{text}"
            );
            assert!(text.contains("does not document"), "{text}");
        }
        assert!(!state.top_traders.is_on());
        assert_eq!(on_file(&state), None, "nothing was written");
        // the main gate and the reference gate are not touched either way
        assert!(!hl_core::endpoints::reference_feeds_allowed());
        let (status, answer) =
            call(&state, "POST", SWITCH, Some(json!({ "enabled": false }))).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["data"]["enabled"], false);
        let _ = std::fs::remove_dir_all(folder_of(&state));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_choice_is_saved_applied_and_read_back_at_the_next_start() {
        let state = desk(temp_config("saved"));
        let path = state.cfg.read().unwrap().path.clone();
        let (status, answer) = call(
            &state,
            "POST",
            SWITCH,
            Some(json!({ "enabled": true, "consent": true })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["data"]["enabled"], true);
        assert_eq!(answer["data"]["source"], "config");
        assert!(state.top_traders.is_on(), "the running desk's gate follows");
        assert_eq!(on_file(&state), Some(true));
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("top_traders = true"));
        // the next start: the file is read, and it opens the gate without any flag
        let next = desk(Config::load(&path).unwrap());
        assert!(!next.top_traders.is_on());
        next.top_traders.at_start(false, &next.cfg.read().unwrap());
        assert!(next.top_traders.is_on());
        // off again from the page: the gate closes and the file says so
        let (status, answer) =
            call(&state, "POST", SWITCH, Some(json!({ "enabled": false }))).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(
            (
                answer["data"]["enabled"].clone(),
                answer["data"]["source"].clone()
            ),
            (json!(false), json!("off"))
        );
        assert!(!state.top_traders.is_on());
        assert_eq!(on_file(&state), Some(false));
        let _ = std::fs::remove_dir_all(folder_of(&state));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_start_option_wins() {
        let cfg = temp_config("flag");
        cfg.save().unwrap();
        let state = desk(cfg);
        state.top_traders.at_start(true, &state.cfg.read().unwrap());
        let (_, answer) = call(&state, "GET", SWITCH, None).await;
        assert_eq!(
            (
                answer["data"]["enabled"].clone(),
                answer["data"]["source"].clone()
            ),
            (json!(true), json!("cli"))
        );
        let (status, answer) =
            call(&state, "POST", SWITCH, Some(json!({ "enabled": false }))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
        assert!(
            answer["error"]
                .as_str()
                .unwrap()
                .contains("--allow-top-traders"),
            "{answer}"
        );
        assert!(state.top_traders.is_on());
        assert_eq!(on_file(&state), Some(false), "the file was not touched");
        let _ = std::fs::remove_dir_all(folder_of(&state));
    }

    /// A choice that cannot be saved is not applied: the file and the running desk agree.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_choice_that_cannot_be_saved_changes_nothing() {
        let mut cfg = temp_config("unsaved");
        cfg.path = cfg.dir().join("never-made").join("kerf.toml");
        let state = desk(cfg);
        let (status, answer) = call(
            &state,
            "POST",
            SWITCH,
            Some(json!({ "enabled": true, "consent": true })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
        assert!(!state.top_traders.is_on());
        assert!(!state.cfg.read().unwrap().top_traders);
        let _ = std::fs::remove_dir_all(state.cfg.read().unwrap().dir().parent().unwrap());
    }

    /// The view and the settings answer from the desk, with the same session checks as X-Ray's
    /// routes: no cookie, no answer.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_view_and_the_settings_answer_behind_the_session() {
        let state = desk(temp_config("view"));
        let (status, answer) = call(&state, "GET", "/api/top-traders", None).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        let view = &answer["data"];
        assert_eq!(view["t"], "top_traders");
        assert_eq!(
            view["state"], "off",
            "the desk's own gate is the process's, shut"
        );
        assert_eq!(view["enabled"], false);
        assert_eq!(
            view["settings"],
            json!({ "count": 20, "window": "week", "alerts": true, "live_fills": true, "live_max": 4 })
        );
        assert!(view["traders"].as_array().unwrap().is_empty());
        // settings are checked
        let (status, answer) = call(
            &state,
            "POST",
            "/api/top-traders/config",
            Some(json!({ "count": 51 })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
        assert!(
            answer["error"].as_str().unwrap().contains("1 to 50"),
            "{answer}"
        );
        // the number of streams is checked in words, whatever the number is
        for bad in [json!(9), json!(-1), json!(4.5), json!("many")] {
            let (status, answer) = call(
                &state,
                "POST",
                "/api/top-traders/config",
                Some(json!({ "live_max": bad })),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}: {answer}");
            assert!(
                answer["error"].as_str().unwrap().contains("0 to 8"),
                "{bad}: {answer}"
            );
        }
        let (_, answer) = call(&state, "GET", "/api/top-traders", None).await;
        assert_eq!(answer["data"]["settings"]["live_max"], 4, "nothing changed");
        let (status, answer) = call(
            &state,
            "POST",
            "/api/top-traders/config",
            Some(json!({ "count": 30, "window": "month", "alerts": false, "live_fills": false, "live_max": 6 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(
            answer["data"]["settings"],
            json!({ "count": 30, "window": "month", "alerts": false, "live_fills": false, "live_max": 6 })
        );
        let (_, answer) = call(&state, "GET", "/api/top-traders", None).await;
        assert_eq!(answer["data"]["settings"]["window"], "month");
        // a refresh asked while it is off says so
        let (status, answer) = call(
            &state,
            "POST",
            "/api/top-traders/config",
            Some(json!({ "refresh": true })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
        assert!(
            answer["error"].as_str().unwrap().contains("off"),
            "{answer}"
        );
        // no session cookie: refused, whatever the route
        for (method, uri) in [
            ("GET", "/api/top-traders"),
            ("POST", "/api/top-traders/config"),
            ("GET", SWITCH),
            ("POST", SWITCH),
        ] {
            let request = Request::builder()
                .method(method)
                .uri(uri)
                .header(HOST, "127.0.0.1:8794")
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from("{}"))
                .unwrap();
            let response = router(state.clone()).oneshot(request).await.unwrap();
            assert!(
                response.status() == StatusCode::UNAUTHORIZED
                    || response.status() == StatusCode::FORBIDDEN,
                "{method} {uri}: {}",
                response.status()
            );
        }
        let _ = std::fs::remove_dir_all(folder_of(&state));
    }
}
