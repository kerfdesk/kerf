// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk page's routes of `kerf-theme.toml` (`theme.rs` holds the file's rules, `core_theme.rs`
//! the watcher that pushes a change to every page). They sit behind the browser session like every
//! desk route (`needs_session`): an MCP token, an automation-API token and a webhook's signature do
//! not open them, and neither does a page of another origin. A page that does not control the desk
//! (a second window) may read but not write, as with every request that changes the desk.
//!
//! * `GET /api/theme` - the theme shown now, what is wrong in the file and where the file is;
//! * `POST /api/theme` `{"theme": {...}}` - a whole theme (a starter palette) is validated like
//!   the file, written to `kerf-theme.toml` atomically in a readable, commented layout, and the
//!   file that was there is kept as `kerf-theme.toml.bak`; a theme with a value that fails is
//!   refused with the list of problems and nothing is written;
//! * `DELETE /api/theme` - back to the default look: the file is renamed to `kerf-theme.toml.bak`;
//! * `GET /api/theme/background` - the background image the theme names, with a fixed content
//!   type and `nosniff`.
//!
//! A refusal answers `{"ok": false, "error": "<code>: <words>", "code": "<code>"}`; a theme that
//! fails adds `"problems"`.

use super::*;
use crate::core::ThemeOp;
use crate::theme::{self, SaveError};

/// The largest body of `POST /api/theme`: a theme file is at most 64 KiB, and JSON is a little
/// wider than TOML.
const MAX_BODY_BYTES: usize = 128 * 1024;

fn view_only(state: &Shared, headers: &HeaderMap) -> bool {
    headers
        .get(CONNECTION_HEADER)
        .and_then(|value| value.to_str().ok())
        .and_then(|text| text.trim().parse::<u64>().ok())
        .is_some_and(|connection| state.ui_sessions.is_view_only(connection))
}

fn refused(status: StatusCode, code: &str, words: &str) -> Response {
    (
        status,
        Json(json!({ "ok": false, "error": format!("{code}: {words}"), "code": code })),
    )
        .into_response()
}

fn view_only_refusal() -> Response {
    refused(
        StatusCode::CONFLICT,
        VIEW_ONLY,
        "another KERF window controls this desk. Press Take Control Here first (the theme can be read from any window)",
    )
}

async fn ask_core(state: &Shared, op: ThemeOp) -> Result<Value, String> {
    state.core.read().await.request(ApiRequest::Theme(op)).await
}

/// `GET /api/theme`
pub(super) async fn view(State(state): State<Shared>) -> Response {
    reply(ask_core(&state, ThemeOp::View).await)
}

/// `POST /api/theme`
pub(super) async fn save(
    State(state): State<Shared>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    if view_only(&state, &headers) {
        return view_only_refusal();
    }
    // an imported file comes as its text; a starter palette as a JSON object
    let text = body
        .as_ref()
        .and_then(|Json(body)| body.get("theme_toml"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let object = body
        .as_ref()
        .and_then(|Json(body)| body.get("theme"))
        .filter(|theme| theme.is_object())
        .cloned();
    if text.is_none() && object.is_none() {
        return refused(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "send {\"theme\": {...}} (a theme is a JSON object) or {\"theme_toml\": \"...\"} (the text of a kerf-theme.toml)",
        );
    }
    let dir = match config_dir(&state) {
        Ok(dir) => dir,
        Err(error) => return reply(Err(error)),
    };
    let done = tokio::task::spawn_blocking(move || match (text, object) {
        (Some(text), _) => theme::save_text(&dir, &text),
        (None, Some(theme)) => theme::save(&dir, &theme),
        (None, None) => Err(SaveError::Io("nothing to save".into())),
    })
    .await
    .unwrap_or_else(|_| Err(SaveError::Io("the theme could not be saved".into())));
    let saved = match done {
        Ok(saved) => saved,
        Err(SaveError::Invalid(problems)) => {
            let words = theme::problem_words(&problems);
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "ok": false,
                    "error": format!("theme_invalid: {words}"),
                    "code": "theme_invalid",
                    "problems": problems,
                })),
            )
                .into_response();
        }
        Err(SaveError::Io(words)) => {
            return refused(StatusCode::INTERNAL_SERVER_ERROR, "write_failed", &words)
        }
    };
    match ask_core(&state, ThemeOp::Reload).await {
        Ok(mut data) => {
            data["saved"] = json!(true);
            data["backed_up"] = json!(saved.backed_up);
            Json(json!({ "ok": true, "data": data })).into_response()
        }
        Err(error) => reply(Err(error)),
    }
}

/// `DELETE /api/theme`
pub(super) async fn reset(State(state): State<Shared>, headers: HeaderMap) -> Response {
    if view_only(&state, &headers) {
        return view_only_refusal();
    }
    let dir = match config_dir(&state) {
        Ok(dir) => dir,
        Err(error) => return reply(Err(error)),
    };
    let done = tokio::task::spawn_blocking(move || theme::reset(&dir))
        .await
        .unwrap_or_else(|_| Err("the theme could not be reset".into()));
    let moved = match done {
        Ok(moved) => moved,
        Err(words) => return refused(StatusCode::INTERNAL_SERVER_ERROR, "write_failed", &words),
    };
    match ask_core(&state, ThemeOp::Reload).await {
        Ok(mut data) => {
            data["removed"] = json!(moved);
            Json(json!({ "ok": true, "data": data })).into_response()
        }
        Err(error) => reply(Err(error)),
    }
}

/// `GET /api/theme/background`: the image the theme shown now names. The name is the one the
/// validator accepted, never one from the request, and the file is checked again here.
pub(super) async fn background(State(state): State<Shared>) -> Response {
    let not_found = |words: &str| refused(StatusCode::NOT_FOUND, "not_found", words);
    let shown = match ask_core(&state, ThemeOp::View).await {
        Ok(shown) => shown,
        Err(error) => return reply(Err(error)),
    };
    let Some(name) = shown["theme"]["background"]["image"]
        .as_str()
        .map(str::to_string)
    else {
        return not_found("the theme names no background image");
    };
    let dir = match config_dir(&state) {
        Ok(dir) => dir,
        Err(error) => return reply(Err(error)),
    };
    let loaded = tokio::task::spawn_blocking(move || theme::load_background(&dir, &name))
        .await
        .unwrap_or_else(|_| Err("the image could not be read".into()));
    match loaded {
        Ok((bytes, kind)) => Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, kind.content_type())
            .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(CACHE_CONTROL, "no-store")
            .header(CONTENT_SECURITY_POLICY, "default-src 'none'; sandbox")
            .body(Body::from(bytes))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        Err(words) => not_found(&words),
    }
}

/// `GET /api/theme/file` - the theme file as it is, for Export (a download named kerf-theme.toml).
pub(super) async fn file(State(state): State<Shared>) -> Response {
    let dir = match config_dir(&state) {
        Ok(dir) => dir,
        Err(error) => return reply(Err(error)),
    };
    let text = tokio::task::spawn_blocking(move || theme::read_text(&dir))
        .await
        .ok()
        .flatten();
    match text {
        Some(text) => Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, "application/toml; charset=utf-8")
            .header(X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(CACHE_CONTROL, "no-store")
            .header(
                axum::http::header::CONTENT_DISPOSITION,
                "attachment; filename=\"kerf-theme.toml\"",
            )
            .body(Body::from(text))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        None => refused(
            StatusCode::NOT_FOUND,
            "not_found",
            "the desk shows its default look: there is no theme file to export",
        ),
    }
}

/// The body limit of `POST /api/theme`.
pub(super) fn body_limit() -> axum::extract::DefaultBodyLimit {
    axum::extract::DefaultBodyLimit::max(MAX_BODY_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::{backup_in, path_in};
    use tower::ServiceExt;

    struct Answer {
        status: StatusCode,
        headers: HeaderMap,
        bytes: Vec<u8>,
    }

    async fn raw(
        state: &Shared,
        method: &str,
        path: &str,
        headers: &[(&str, String)],
        body: &str,
    ) -> Answer {
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header(HOST, format!("127.0.0.1:{}", state.addr.port()));
        if !headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("content-type"))
        {
            request = request.header(CONTENT_TYPE, "application/json");
        }
        for (name, value) in headers {
            request = request.header(*name, value.as_str());
        }
        let response = router(state.clone())
            .oneshot(request.body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap();
        let (status, headers) = (response.status(), response.headers().clone());
        let bytes = axum::body::to_bytes(response.into_body(), 16 << 20)
            .await
            .unwrap()
            .to_vec();
        Answer {
            status,
            headers,
            bytes,
        }
    }

    async fn call(
        state: &Shared,
        method: &str,
        path: &str,
        headers: &[(&str, String)],
        body: &str,
    ) -> (StatusCode, Value) {
        let answer = raw(state, method, path, headers, body).await;
        (
            answer.status,
            serde_json::from_slice(&answer.bytes).unwrap_or(Value::Null),
        )
    }

    /// A desk whose offline core watches a folder of its own (the folder the routes write to).
    fn desk(tag: &str, port: u16) -> (Shared, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "kerf-api-theme-{tag}-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cfg = Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        // the automation API is on, so its tokens exist and are good for what they are good for
        cfg.extensions.enabled = true;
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
        let state = AppState::new(
            cfg,
            core,
            ui,
            ext,
            format!("127.0.0.1:{port}").parse().unwrap(),
        );
        (Arc::new(state), dir)
    }

    fn session(state: &Shared) -> Vec<(&'static str, String)> {
        vec![("cookie", state.session.cookie_header())]
    }

    /// The theme messages a page on the desk's stream has been sent so far.
    fn heard(feed: &mut tokio::sync::broadcast::Receiver<Arc<str>>) -> Vec<Value> {
        let mut out = Vec::new();
        loop {
            match feed.try_recv() {
                Ok(text) => {
                    let message: Value = serde_json::from_str(&text).unwrap();
                    if message["t"] == "theme" {
                        out.push(message);
                    }
                }
                Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => continue,
                Err(_) => return out,
            }
        }
    }

    /// Waits for a theme message the test is looking for (a state, not a fixed time).
    async fn wait_theme(
        feed: &mut tokio::sync::broadcast::Receiver<Arc<str>>,
        wanted: impl Fn(&Value) -> bool,
    ) -> Value {
        loop {
            match tokio::time::timeout(crate::test_timing::fuse_secs(20), feed.recv()).await {
                Ok(Ok(text)) => {
                    let message: Value = serde_json::from_str(&text).unwrap();
                    if message["t"] == "theme" && wanted(&message) {
                        return message;
                    }
                }
                Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => continue,
                other => panic!("no such theme message came: {other:?}"),
            }
        }
    }

    fn png() -> Vec<u8> {
        let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
        bytes.extend_from_slice(&[7u8; 40]);
        bytes
    }

    /// 1.3.0: Import sends the text of a theme file and Export downloads the file as it is.
    #[tokio::test]
    async fn a_theme_file_is_imported_as_its_text_and_exported_as_a_download() {
        let (state, dir) = desk("import", 8988);
        let cookie = session(&state);
        let (status, none) = call(&state, "GET", "/api/theme/file", &cookie, "").await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{none}");
        let text = "name = \"Imported\"\n[colors]\nbid = \"#1F8F5A\"\n";
        let body = json!({ "theme_toml": text }).to_string();
        let (status, saved) = call(&state, "POST", "/api/theme", &cookie, &body).await;
        assert_eq!(status, StatusCode::OK, "{saved}");
        let written = std::fs::read_to_string(path_in(&dir)).unwrap();
        assert!(
            written.contains("Imported") && written.to_lowercase().contains("#1f8f5a"),
            "{written}"
        );
        let out = raw(&state, "GET", "/api/theme/file", &cookie, "").await;
        assert_eq!(out.status, StatusCode::OK);
        assert!(out.headers["content-disposition"]
            .to_str()
            .unwrap()
            .contains("kerf-theme.toml"));
        assert_eq!(String::from_utf8(out.bytes).unwrap(), written);
        // a file that is not TOML is refused in words and nothing changes
        let bad = json!({ "theme_toml": "name = [" }).to_string();
        let (status, refused) = call(&state, "POST", "/api/theme", &cookie, &bad).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
        assert_eq!(refused["code"], "theme_invalid");
        assert_eq!(std::fs::read_to_string(path_in(&dir)).unwrap(), written);
    }

    #[tokio::test]
    async fn the_page_reads_saves_and_resets_the_theme() {
        let (state, dir) = desk("cycle", 8981);
        let cookie = session(&state);
        let mut feed = state.ui.subscribe();
        let file = path_in(&dir);

        let (status, view) = call(&state, "GET", "/api/theme", &cookie, "").await;
        assert_eq!(status, StatusCode::OK, "{view}");
        assert_eq!(view["ok"], true);
        assert_eq!(view["data"]["source"], "default");
        assert_eq!(view["data"]["theme"], json!({}));
        assert_eq!(view["data"]["problems"], json!([]));
        assert_eq!(view["data"]["file"], file.display().to_string());

        let first = json!({ "theme": {
            "name": "First",
            "colors": { "bid": "#ABC" },
            "fonts": { "numbers": { "family": ["Inter", "monospace"], "weight": 500 } },
        } });
        let (status, saved) = call(&state, "POST", "/api/theme", &cookie, &first.to_string()).await;
        assert_eq!(status, StatusCode::OK, "{saved}");
        let data = &saved["data"];
        assert_eq!(
            (&data["saved"], &data["backed_up"]),
            (&json!(true), &json!(false))
        );
        assert_eq!(data["source"], "file");
        assert_eq!(data["theme"]["colors"]["bid"], "#aabbcc");
        assert_eq!(data["problems"], json!([]));
        let first_text = std::fs::read_to_string(&file).unwrap();
        assert!(first_text.contains("bid = \"#aabbcc\""), "{first_text}");
        assert!(
            first_text.contains("family = \"Inter, monospace\""),
            "{first_text}"
        );
        assert!(!backup_in(&dir).exists());
        // every page on the stream was told, with the same content and key
        let told = heard(&mut feed);
        let last = told.last().expect("the pages heard it");
        assert_eq!(last["theme"], data["theme"]);
        assert_eq!(last["rev"], data["rev"]);
        assert_eq!(last["source"], "file");
        // and a page that asks later sees it
        let (_, view) = call(&state, "GET", "/api/theme", &cookie, "").await;
        assert_eq!(view["data"]["theme"], data["theme"]);

        // a second, different save keeps the first file as the backup
        let second = json!({ "theme": { "name": "Second", "colors": { "bid": "#222222" } } });
        let (status, saved) =
            call(&state, "POST", "/api/theme", &cookie, &second.to_string()).await;
        assert_eq!(status, StatusCode::OK, "{saved}");
        assert_eq!(saved["data"]["backed_up"], true);
        assert_eq!(
            std::fs::read_to_string(backup_in(&dir)).unwrap(),
            first_text
        );
        let second_text = std::fs::read_to_string(&file).unwrap();
        assert_eq!(saved["data"]["theme"]["name"], "Second");
        assert!(
            saved["data"]["theme"]["fonts"].is_null(),
            "a save replaces, it does not patch"
        );

        // back to the default: the file is kept as the backup
        let (status, gone) = call(&state, "DELETE", "/api/theme", &cookie, "").await;
        assert_eq!(status, StatusCode::OK, "{gone}");
        assert_eq!(gone["data"]["removed"], true);
        assert_eq!(gone["data"]["source"], "default");
        assert_eq!(gone["data"]["theme"], json!({}));
        assert!(!file.exists());
        assert_eq!(
            std::fs::read_to_string(backup_in(&dir)).unwrap(),
            second_text
        );
        let told = heard(&mut feed);
        assert_eq!(
            told.last().expect("the pages heard it")["source"],
            "default"
        );
        // nothing to reset the second time
        let (status, again) = call(&state, "DELETE", "/api/theme", &cookie, "").await;
        assert_eq!(status, StatusCode::OK, "{again}");
        assert_eq!(again["data"]["removed"], false);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_theme_with_a_value_that_fails_is_refused_and_writes_nothing() {
        let (state, dir) = desk("invalid", 8982);
        let cookie = session(&state);
        let mut feed = state.ui.subscribe();
        let file = path_in(&dir);
        let bad = json!({ "theme": {
            "colors": { "bid": "nope", "ask": "#fff" },
            "shape": { "gap_px": 99 },
            "fonts": { "numbers": { "family": "Inter, url(http://x/f.woff)" } },
            "background": { "image": "../secret.png" },
            "mood": 1,
        } });
        let (status, body) = call(&state, "POST", "/api/theme", &cookie, &bad.to_string()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["ok"], false);
        assert_eq!(body["code"], "theme_invalid");
        assert!(
            body["error"]
                .as_str()
                .unwrap()
                .starts_with("theme_invalid: "),
            "{body}"
        );
        let keys: Vec<&str> = body["problems"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["key"].as_str().unwrap())
            .collect();
        assert_eq!(
            keys,
            [
                "background.image",
                "colors.bid",
                "fonts.numbers.family",
                "mood",
                "shape.gap_px"
            ]
        );
        assert_eq!(body["problems"][0]["level"], "error");
        assert!(
            body["problems"][0]["line"].is_null(),
            "a posted theme has no lines"
        );
        assert!(!file.exists(), "nothing was written");
        assert!(
            heard(&mut feed).iter().all(|m| m["source"] == "default"),
            "nothing was pushed"
        );
        // a file that was there stays as it was
        let (status, _) = call(
            &state,
            "POST",
            "/api/theme",
            &cookie,
            &json!({ "theme": { "colors": { "bid": "#111" } } }).to_string(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let before = std::fs::read_to_string(&file).unwrap();
        let (status, _) = call(&state, "POST", "/api/theme", &cookie, &bad.to_string()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), before);
        assert!(!backup_in(&dir).exists(), "a refused save keeps no backup");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_body_that_is_not_a_theme_is_refused_in_words() {
        let (state, dir) = desk("body", 8983);
        let cookie = session(&state);
        for body in [
            "",
            "{}",
            "not json",
            "{\"theme\": 3}",
            "{\"theme\": []}",
            "{\"theme\": null}",
            "{\"them\": {}}",
            "[{}]",
        ] {
            let (status, answer) = call(&state, "POST", "/api/theme", &cookie, body).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}: {answer}");
            assert_eq!(answer["code"], "bad_request", "{body}");
        }
        // JSON that is not declared as JSON
        let mut headers = session(&state);
        headers.push(("content-type", "text/plain".into()));
        let (status, answer) =
            call(&state, "POST", "/api/theme", &headers, "{\"theme\": {}}").await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
        // more than the limit
        let big = format!(
            "{{\"theme\": {{\"name\": \"{}\"}}}}",
            "x".repeat(130 * 1024)
        );
        let (status, _) = call(&state, "POST", "/api/theme", &cookie, &big).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(!path_in(&dir).exists());
        // a route is for its methods only
        let (status, _) = call(&state, "PUT", "/api/theme", &cookie, "{}").await;
        assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
        let (status, _) = call(&state, "POST", "/api/theme/background", &cookie, "{}").await;
        assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A window beside the one that controls the desk reads the theme but does not change it.
    #[tokio::test]
    async fn a_view_only_window_reads_but_does_not_write() {
        let (state, dir) = desk("view-only", 8984);
        state.ui_sessions.opened(1);
        state.ui_sessions.opened(2);
        let mut beside = session(&state);
        beside.push(("x-kerf-connection", "2".into()));
        let mut controls = session(&state);
        controls.push(("x-kerf-connection", "1".into()));
        let theme = json!({ "theme": { "colors": { "bid": "#111" } } }).to_string();
        let (status, view) = call(&state, "GET", "/api/theme", &beside, "").await;
        assert_eq!(status, StatusCode::OK, "{view}");
        let (status, body) = call(&state, "POST", "/api/theme", &beside, &theme).await;
        assert_eq!(
            (status, &body["code"]),
            (StatusCode::CONFLICT, &json!("view_only")),
            "{body}"
        );
        assert!(!path_in(&dir).exists());
        // the controlling window writes; the window beside cannot undo it
        let (status, body) = call(&state, "POST", "/api/theme", &controls, &theme).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = call(&state, "DELETE", "/api/theme", &beside, "").await;
        assert_eq!(
            (status, &body["code"]),
            (StatusCode::CONFLICT, &json!("view_only")),
            "{body}"
        );
        assert!(path_in(&dir).exists());
        let (_, view) = call(&state, "GET", "/api/theme", &beside, "").await;
        assert_eq!(
            view["data"]["theme"]["colors"]["bid"], "#111111",
            "the other window sees it"
        );
        let (status, _) = call(&state, "DELETE", "/api/theme", &controls, "").await;
        assert_eq!(status, StatusCode::OK);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// No session, no route: the page of another origin, a program with a token, nothing. The
    /// tokens of the automation API and of MCP are not the browser session.
    #[tokio::test]
    async fn no_token_and_no_other_origin_reaches_the_theme() {
        let (state, dir) = desk("session", 8985);
        let file = path_in(&dir);
        std::fs::write(dir.join("wall.png"), png()).unwrap();
        // a theme and an image in place, so that a route that worked would show
        let (status, _) = call(
            &state,
            "POST",
            "/api/theme",
            &session(&state),
            &json!({ "theme": { "name": "Mine", "background": { "image": "wall.png" } } })
                .to_string(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let before = std::fs::read_to_string(&file).unwrap();
        let trade = state
            .cfg
            .read()
            .unwrap()
            .load_ext_token()
            .expect("a trade token");
        let read = state
            .cfg
            .read()
            .unwrap()
            .load_ext_read_token()
            .expect("a read token");
        let mcp = state.mcp.token().unwrap_or_else(|| "m".repeat(64));
        let body = json!({ "theme": { "name": "Theirs" } }).to_string();
        let routes = [
            ("GET", "/api/theme"),
            ("POST", "/api/theme"),
            ("DELETE", "/api/theme"),
            ("GET", "/api/theme/background"),
        ];
        for (method, path) in routes {
            let (status, answer) = call(&state, method, path, &[], &body).await;
            assert_eq!(
                status,
                StatusCode::UNAUTHORIZED,
                "{method} {path}: {answer}"
            );
            for token in [&trade, &read, &mcp] {
                let bearer = vec![("authorization", format!("Bearer {token}"))];
                let (status, _) = call(&state, method, path, &bearer, &body).await;
                assert_eq!(
                    status,
                    StatusCode::UNAUTHORIZED,
                    "{method} {path} with a token"
                );
            }
            // another origin does not get past the origin check, even with the cookie or a token
            let mut headers = session(&state);
            headers.push(("origin", "http://evil.example".to_string()));
            let (status, _) = call(&state, method, path, &headers, &body).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}");
            let foreign = vec![
                ("authorization", format!("Bearer {trade}")),
                ("origin", "http://evil.example".to_string()),
            ];
            let (status, _) = call(&state, method, path, &foreign, &body).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}");
            // nor does a foreign host name (DNS rebinding)
            let rebound = vec![
                ("host", "evil.example".to_string()),
                ("cookie", state.session.cookie_header()),
            ];
            let (status, _) = call(&state, method, path, &rebound, &body).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}");
        }
        // the automation API has no theme route
        for path in ["/api/ext/v1/theme", "/api/ext/v1/theme/background"] {
            let bearer = vec![("authorization", format!("Bearer {trade}"))];
            let (status, _) = call(&state, "GET", path, &bearer, "").await;
            assert!(!status.is_success(), "{path}: {status}");
        }
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            before,
            "nothing of that changed the file"
        );
        assert!(!backup_in(&dir).exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn the_background_image_is_served_with_a_fixed_type_and_only_the_one_the_theme_names() {
        let (state, dir) = desk("background", 8986);
        let cookie = session(&state);
        // no theme, nothing to serve
        let answer = raw(&state, "GET", "/api/theme/background", &cookie, "").await;
        assert_eq!(answer.status, StatusCode::NOT_FOUND);
        let wall = dir.join("wall.png");
        std::fs::write(&wall, png()).unwrap();
        // a theme that names an image that is not there, or not in the folder, is refused
        for image in [
            "missing.png",
            "../wall.png",
            "C:\\wall.png",
            "http://evil.example/a.png",
            "sub/wall.png",
        ] {
            let theme = json!({ "theme": { "background": { "image": image } } });
            let (status, body) =
                call(&state, "POST", "/api/theme", &cookie, &theme.to_string()).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{image}: {body}");
            assert_eq!(body["problems"][0]["key"], "background.image", "{image}");
        }
        let theme = json!({ "theme": { "background": { "image": "wall.png", "dim": 0.4 } } });
        let (status, saved) = call(&state, "POST", "/api/theme", &cookie, &theme.to_string()).await;
        assert_eq!(status, StatusCode::OK, "{saved}");
        assert_eq!(
            saved["data"]["theme"]["background"],
            json!({ "image": "wall.png", "dim": 0.4 })
        );
        let answer = raw(&state, "GET", "/api/theme/background", &cookie, "").await;
        assert_eq!(answer.status, StatusCode::OK);
        let header = |name: &str| {
            answer
                .headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string()
        };
        assert_eq!(header("content-type"), "image/png");
        assert_eq!(header("x-content-type-options"), "nosniff");
        assert_eq!(header("cache-control"), "no-store");
        assert!(header("content-security-policy").contains("default-src 'none'"));
        assert_eq!(answer.bytes, png());
        // what the request says is not looked at: only the theme's image is served
        let other = raw(
            &state,
            "GET",
            "/api/theme/background?image=../../secret.png&name=x",
            &cookie,
            "",
        )
        .await;
        assert_eq!((other.status, other.bytes), (StatusCode::OK, png()));
        // the file is checked again at every request: a page in its place is not served
        std::fs::write(&wall, "<html><script>alert(1)</script></html>").unwrap();
        let answer = raw(&state, "GET", "/api/theme/background", &cookie, "").await;
        assert_eq!(answer.status, StatusCode::NOT_FOUND);
        std::fs::write(&wall, png()).unwrap();
        assert_eq!(
            raw(&state, "GET", "/api/theme/background", &cookie, "")
                .await
                .status,
            StatusCode::OK
        );
        std::fs::remove_file(&wall).unwrap();
        assert_eq!(
            raw(&state, "GET", "/api/theme/background", &cookie, "")
                .await
                .status,
            StatusCode::NOT_FOUND
        );
        // back to the default: no image is named
        std::fs::write(&wall, png()).unwrap();
        let (status, _) = call(&state, "DELETE", "/api/theme", &cookie, "").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            raw(&state, "GET", "/api/theme/background", &cookie, "")
                .await
                .status,
            StatusCode::NOT_FOUND
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The file is the person's: saved by hand, it reaches the pages by the core's own look, with
    /// the problems it has; fixed, the problems go; deleted, the default look comes back.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_file_edited_by_hand_reaches_the_pages_through_the_running_core() {
        let (state, dir) = desk("hand", 8987);
        let mut feed = state.ui.subscribe();
        let file = path_in(&dir);
        std::fs::write(&file, "[colors]\nbid = \"#abc\"\nask = \"salmon\"\n").unwrap();
        let message = wait_theme(&mut feed, |m| m["source"] == "file").await;
        assert_eq!(message["theme"]["colors"], json!({ "bid": "#aabbcc" }));
        assert_eq!(message["problems"][0]["key"], "colors.ask");
        assert_eq!(message["problems"][0]["line"], 3);
        assert_eq!(message["file"], file.display().to_string());
        std::fs::write(&file, "[colors]\nbid = \"#abc\"\nask = \"#fff\"\n").unwrap();
        let message = wait_theme(&mut feed, |m| {
            m["source"] == "file" && m["problems"] == json!([])
        })
        .await;
        assert_eq!(message["theme"]["colors"]["ask"], "#ffffff");
        // a page that starts now gets the same in its first hello
        state
            .core
            .read()
            .await
            .request(ApiRequest::Resync)
            .await
            .unwrap();
        let message = wait_theme(&mut feed, |m| m["theme"]["colors"]["ask"] == "#ffffff").await;
        assert_eq!(message["source"], "file");
        std::fs::remove_file(&file).unwrap();
        let message = wait_theme(&mut feed, |m| m["source"] == "default").await;
        assert_eq!(message["theme"], json!({}));
        let _ = std::fs::remove_dir_all(dir);
    }
}
