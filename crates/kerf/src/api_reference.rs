// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The switch of the reference feeds (`GET` / `POST /api/reference-feeds`): the read-only market
//! data of other venues (Binance, Bybit, OKX, Coinbase) that gives reference prices, the Perp
//! Pulse and headlines. Off until the person agrees to it; the choice is kept in kerf.toml
//! (`reference_feeds = true | false`) and applied in the running desk at once: the feeds start or
//! stop in place (`Core::reference_sync`), and `hl_core::endpoints::check_reference_url` - the one
//! gate - asks the switch before every connection. The start option `--allow-reference-feeds`
//! keeps working and wins: with it the page cannot turn the feeds off.

use super::*;
use std::sync::atomic::AtomicBool;

/// Where the switch lives: the process-wide gate of `hl_core::endpoints`, or (in tests, which
/// must not open the gate of the whole test process) one of its own.
enum Gate {
    Process,
    #[cfg(test)]
    Local(AtomicBool),
}

pub struct ReferenceSwitch {
    /// the desk was started with `--allow-reference-feeds`
    cli: AtomicBool,
    gate: Gate,
}

impl ReferenceSwitch {
    /// The desk's: the gate of this process.
    pub fn process() -> Self {
        ReferenceSwitch {
            cli: AtomicBool::new(false),
            gate: Gate::Process,
        }
    }

    /// A switch with a gate of its own.
    #[cfg(test)]
    pub fn local() -> Self {
        ReferenceSwitch {
            cli: AtomicBool::new(false),
            gate: Gate::Local(AtomicBool::new(false)),
        }
    }

    fn is_on(&self) -> bool {
        match &self.gate {
            Gate::Process => hl_core::endpoints::reference_feeds_allowed(),
            #[cfg(test)]
            Gate::Local(flag) => flag.load(Ordering::SeqCst),
        }
    }

    pub(super) fn set(&self, on: bool) {
        match &self.gate {
            Gate::Process => hl_core::endpoints::set_reference_feeds(on),
            #[cfg(test)]
            Gate::Local(flag) => flag.store(on, Ordering::SeqCst),
        }
    }

    /// At start: the flag, or the choice kept in kerf.toml, opens the gate. The flag wins.
    pub fn at_start(&self, cli: bool, cfg: &Config) {
        self.cli.store(cli, Ordering::SeqCst);
        if cli || cfg.reference_feeds {
            self.set(true);
        }
    }

    pub(super) fn cli(&self) -> bool {
        self.cli.load(Ordering::SeqCst)
    }

    /// `ReferenceFeedsView` of the page's `referenceFeeds.ts`.
    pub fn view(&self, cfg: &Config) -> Value {
        let source = if self.cli() {
            "cli"
        } else if cfg.reference_feeds {
            "config"
        } else {
            "off"
        };
        json!({
            "enabled": self.is_on(),
            "source": source,
            "hosts": hl_core::endpoints::REFERENCE_HOSTS,
            "restart_required": false,
        })
    }
}

/// `GET /api/reference-feeds`
pub(super) async fn feeds_get(State(state): State<Shared>) -> Response {
    match state.cfg.read() {
        Ok(cfg) => reply(Ok(state.reference.view(&cfg))),
        Err(_) => reply(Err("config lock poisoned".into())),
    }
}

#[derive(Deserialize)]
pub(super) struct FeedsBody {
    enabled: bool,
    /// the person was asked and agreed (needed to turn the feeds on, never to turn them off)
    #[serde(default)]
    consent: bool,
}

/// `POST /api/reference-feeds { enabled, consent }`: refused without consent when turning on;
/// refused when turning off what the start option holds on; otherwise saved to kerf.toml
/// (atomically: a refused save changes nothing) and applied to the running desk.
pub(super) async fn feeds_set(
    State(state): State<Shared>,
    Json(body): Json<FeedsBody>,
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
                "error": "Turning the reference feeds on needs your consent: they read the public market data of Binance, Bybit, OKX and Coinbase (read-only: no key, no order, nothing of your account).",
            })),
        )
            .into_response();
    }
    if !body.enabled && state.reference.cli() {
        return reply(Err("KERF was started with --allow-reference-feeds, which wins over this switch: start it without that option to turn the reference feeds off".into()));
    }
    let known = state
        .cfg
        .read()
        .map(|cfg| (cfg.reference_feeds, cfg.path.exists()))
        .unwrap_or_default();
    if known != (body.enabled, true) {
        if let Err(error) = edit_config(&state, |cfg| {
            cfg.reference_feeds = body.enabled;
            Ok(())
        }) {
            return reply(Err(error));
        }
    }
    state.reference.set(body.enabled);
    match state.cfg.read() {
        Ok(cfg) => reply(Ok(state.reference.view(&cfg))),
        Err(_) => reply(Err("config lock poisoned".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tower::ServiceExt;

    fn desk(cfg: Config) -> Shared {
        let ext = crate::ext_api::ExtRuntime::new(&cfg);
        let core = crate::core::spawn_offline(ext.link());
        let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
        let mut state = AppState::new(cfg, core, ui, ext, "127.0.0.1:8793".parse().unwrap());
        state.reference = ReferenceSwitch::local();
        Arc::new(state)
    }

    fn temp_config(tag: &str) -> Config {
        let dir = std::env::temp_dir().join(format!(
            "kerf-reference-{tag}-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            ..Config::default()
        }
    }

    async fn call(state: &Shared, method: &str, body: Option<Value>) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri("/api/reference-feeds")
            .header(HOST, "127.0.0.1:8793")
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

    fn on_file(state: &Shared) -> Option<bool> {
        let path = state.cfg.read().unwrap().path.clone();
        path.exists()
            .then(|| Config::load(&path).unwrap().reference_feeds)
    }

    fn folder_of(state: &Shared) -> std::path::PathBuf {
        state.cfg.read().unwrap().dir()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_feeds_are_off_until_the_person_agrees() {
        let state = desk(temp_config("consent"));
        let (status, answer) = call(&state, "GET", None).await;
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
        let hosts: Vec<&str> = view["hosts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| h.as_str().unwrap())
            .collect();
        assert_eq!(hosts, hl_core::endpoints::REFERENCE_HOSTS);
        // on without consent: refused with its code, nothing changes anywhere
        for body in [
            json!({ "enabled": true }),
            json!({ "enabled": true, "consent": false }),
        ] {
            let (status, answer) = call(&state, "POST", Some(body)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
            assert_eq!(answer["ok"], false);
            assert_eq!(answer["code"], "consent_required");
            assert!(
                answer["error"]
                    .as_str()
                    .unwrap()
                    .contains("needs your consent"),
                "{answer}"
            );
        }
        assert!(!state.reference.is_on());
        assert_eq!(on_file(&state), None, "nothing was written");
        // off needs no consent, and changes nothing that was off
        let (status, answer) = call(&state, "POST", Some(json!({ "enabled": false }))).await;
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
            Some(json!({ "enabled": true, "consent": true })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["data"]["enabled"], true);
        assert_eq!(answer["data"]["source"], "config");
        assert_eq!(
            answer["data"]["restart_required"], false,
            "applied in place"
        );
        assert!(state.reference.is_on(), "the running desk's gate follows");
        assert_eq!(on_file(&state), Some(true));
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("reference_feeds = true"), "{text}");
        assert_eq!(
            std::fs::read_dir(path.parent().unwrap())
                .unwrap()
                .filter_map(|e| e.ok())
                .filter(|e| e.file_name().to_string_lossy().contains(".tmp"))
                .count(),
            0,
            "no temporary file is left"
        );

        // the next start: the file is read, and it opens the gate without any flag
        let next = desk(Config::load(&path).unwrap());
        assert!(!next.reference.is_on());
        next.reference.at_start(false, &next.cfg.read().unwrap());
        assert!(next.reference.is_on());
        let (_, answer) = call(&next, "GET", None).await;
        assert_eq!(
            (
                answer["data"]["enabled"].clone(),
                answer["data"]["source"].clone()
            ),
            (json!(true), json!("config"))
        );

        // and off again from the page: the gate closes and the file says so
        let (status, answer) = call(&state, "POST", Some(json!({ "enabled": false }))).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(
            (
                answer["data"]["enabled"].clone(),
                answer["data"]["source"].clone()
            ),
            (json!(false), json!("off"))
        );
        assert!(!state.reference.is_on());
        assert_eq!(on_file(&state), Some(false));
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("reference_feeds = false"));
        let _ = std::fs::remove_dir_all(folder_of(&state));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_start_option_wins() {
        let cfg = temp_config("flag");
        cfg.save().unwrap();
        let state = desk(cfg);
        state.reference.at_start(true, &state.cfg.read().unwrap());
        let (_, answer) = call(&state, "GET", None).await;
        assert_eq!(
            (
                answer["data"]["enabled"].clone(),
                answer["data"]["source"].clone()
            ),
            (json!(true), json!("cli"))
        );
        // off from the page is refused, in words, and nothing changes
        let (status, answer) = call(&state, "POST", Some(json!({ "enabled": false }))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
        assert!(
            answer["error"]
                .as_str()
                .unwrap()
                .contains("--allow-reference-feeds"),
            "{answer}"
        );
        assert!(state.reference.is_on());
        assert_eq!(on_file(&state), Some(false), "the file was not touched");
        // on is no news: the flag keeps its name as the source
        let (status, answer) = call(
            &state,
            "POST",
            Some(json!({ "enabled": true, "consent": true })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["data"]["source"], "cli");
        assert!(state.reference.is_on());
        let _ = std::fs::remove_dir_all(folder_of(&state));
    }

    /// A choice that cannot be saved is not applied: the file and the running desk agree.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_choice_that_cannot_be_saved_changes_nothing() {
        let mut cfg = temp_config("unsaved");
        // the config's folder does not exist: the save fails
        cfg.path = cfg.dir().join("never-made").join("kerf.toml");
        let state = desk(cfg);
        let (status, answer) = call(
            &state,
            "POST",
            Some(json!({ "enabled": true, "consent": true })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
        assert!(!state.reference.is_on());
        assert!(!state.cfg.read().unwrap().reference_feeds);
        let _ = std::fs::remove_dir_all(state.cfg.read().unwrap().dir().parent().unwrap());
    }
}
