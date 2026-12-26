// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Crash Mode's switch (`GET` / `POST /api/crash-mode`): what the mode is doing now (the rate of
//! market data against its baseline, whether the secondary pushes are slowed) and the person's
//! choice, Auto (the default: the desk decides from the rate) or Off (never slow anything). The
//! choice is kept in the `crash` section of `kerf-prefs.json` and applied at once. Neither
//! changes anything on the order path.

use super::*;

/// `GET /api/crash-mode`
pub(super) async fn mode_get(State(state): State<Shared>) -> Response {
    ask(&state, ApiRequest::CrashMode(None)).await
}

#[derive(Deserialize)]
pub(super) struct ModeBody {
    mode: crate::core::CrashOverride,
}

/// `POST /api/crash-mode { "mode": "auto" | "off" }`
pub(super) async fn mode_set(State(state): State<Shared>, Json(body): Json<ModeBody>) -> Response {
    ask(&state, ApiRequest::CrashMode(Some(body.mode))).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tower::ServiceExt;

    async fn call(state: &Shared, method: &str, body: &str) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri("/api/crash-mode")
            .header(HOST, "127.0.0.1:8793")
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

    fn desk() -> Shared {
        let cfg = Config::default();
        let ext = crate::ext_api::ExtRuntime::new(&cfg);
        let core = crate::core::spawn_offline(ext.link());
        let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
        Arc::new(AppState::new(
            cfg,
            core,
            ui,
            ext,
            "127.0.0.1:8793".parse().unwrap(),
        ))
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_choice_is_read_set_and_refused_when_it_is_nonsense() {
        let state = desk();
        let (status, body) = call(&state, "GET", "").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["data"]["override"], "auto");
        assert_eq!(body["data"]["on"], false);
        assert!(body["data"]["slowdown"].as_u64().unwrap() >= 2);
        let (status, body) = call(&state, "POST", r#"{"mode":"off"}"#).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["data"]["override"], "off");
        let (_, body) = call(&state, "GET", "").await;
        assert_eq!(body["data"]["override"], "off");
        let (status, _) = call(&state, "POST", r#"{"mode":"always"}"#).await;
        assert!(status.is_client_error());
        let (status, _) = call(&state, "POST", "{}").await;
        assert!(status.is_client_error());
        let (_, body) = call(&state, "POST", r#"{"mode":"auto"}"#).await;
        assert_eq!(body["data"]["override"], "auto");
        // without the session cookie the desk does not answer
        let request = Request::builder()
            .method("GET")
            .uri("/api/crash-mode")
            .header(HOST, "127.0.0.1:8793")
            .body(Body::empty())
            .unwrap();
        let response = router(state.clone()).oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
}
