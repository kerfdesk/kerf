// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.2.1 at the API: the routes the Connect Wallet wizard and the MARKETS panel gained.

use super::*;
use tower::ServiceExt;

fn desk(port: u16) -> Shared {
    offline_state(
        Config::default(),
        format!("127.0.0.1:{port}").parse().unwrap(),
    )
}

/// `POST uri` as the signed-in desk (or without the session), with a JSON body or none at all.
async fn post(
    state: &Shared,
    uri: &str,
    body: Option<Value>,
    signed_in: bool,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method("POST")
        .uri(uri)
        .header(HOST, format!("127.0.0.1:{}", state.addr.port()));
    if signed_in {
        request = request.header(COOKIE, state.session.cookie_header());
    }
    let body = match body {
        Some(body) => {
            request = request.header(CONTENT_TYPE, "application/json");
            Body::from(body.to_string())
        }
        None => Body::empty(),
    };
    let response = router(state.clone())
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 16)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

/// The links the desk opened in the system browser for the desk on `port`.
fn opened(port: u16) -> Vec<String> {
    let prefix = format!("http://127.0.0.1:{port}/connect-wallet?token=");
    OPENED
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .iter()
        .filter(|url| url.starts_with(&prefix))
        .cloned()
        .collect()
}

/// The handoff from the desk's window to the system browser, both ways. `Open in Browser`: the
/// desk opens the one-time link itself and the page never sees it. `Copy Link` (`open: false`):
/// nothing is opened and the link is the answer; pasted into a browser it signs that browser in
/// once and lands on the wallet page, and a second use is refused.
#[tokio::test]
async fn the_wizard_link_is_opened_by_the_desk_or_handed_over_for_copying() {
    let state = desk(8881);
    let uri = "/api/onboarding/connect-link";
    let (status, _) = post(&state, uri, Some(json!({ "open": false })), false).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "only the signed-in desk");

    // Open in Browser, as the page of v1.2.0 asks (no body) and as the wizard does
    for body in [None, Some(json!({})), Some(json!({ "open": true }))] {
        let before = opened(8881).len();
        let (status, answer) = post(&state, uri, body, true).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["data"]["opened"], true);
        assert_eq!(answer["data"]["expires_s"], 600);
        assert!(
            answer["data"].get("url").is_none() && !answer.to_string().contains("token"),
            "the page never sees a link the desk opened itself: {answer}"
        );
        assert_eq!(opened(8881).len(), before + 1, "opened once");
    }

    // Copy Link
    let before = opened(8881).len();
    let (status, answer) = post(&state, uri, Some(json!({ "open": false })), true).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["data"]["opened"], false);
    assert_eq!(answer["data"]["expires_s"], 600);
    assert_eq!(opened(8881).len(), before, "nothing is opened");
    let url = answer["data"]["url"].as_str().unwrap().to_string();
    let path = url
        .strip_prefix("http://127.0.0.1:8881")
        .expect("the desk's own address");
    assert_eq!(
        path.strip_prefix("/connect-wallet?token=").map(str::len),
        Some(64),
        "{url}"
    );
    let browser = |path: &str| {
        Request::builder()
            .uri(path)
            .header(HOST, "127.0.0.1:8881")
            .body(Body::empty())
            .unwrap()
    };
    let first = router(state.clone()).oneshot(browser(path)).await.unwrap();
    assert_eq!(first.status(), StatusCode::SEE_OTHER);
    assert_eq!(first.headers().get(LOCATION).unwrap(), "/#connect-wallet");
    let cookie = first.headers().get(SET_COOKIE).unwrap().to_str().unwrap();
    assert!(
        cookie.starts_with(&state.session.cookie_header()) && cookie.contains("HttpOnly"),
        "the browser that got the link is signed in: {cookie}"
    );
    let again = router(state.clone()).oneshot(browser(path)).await.unwrap();
    assert_eq!(again.status(), StatusCode::FORBIDDEN, "a link works once");
}

/// `Already approved? Check status` on a desk with no account yet: answered at once with what is
/// known - nothing is claimed approved - and only for the signed-in desk.
#[tokio::test]
async fn the_status_check_answers_what_the_desk_knows() {
    let state = desk(8882);
    let (status, _) = post(&state, "/api/onboarding/check", Some(json!({})), false).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, answer) = post(&state, "/api/onboarding/check", Some(json!({})), true).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(
        answer["data"],
        json!({ "account": null, "agent": null, "agent_approved": null, "fee_approved": null })
    );
}

/// `Refresh Markets` on a desk without an exchange behind it is refused in a sentence a person
/// can read (HTTP 400, like every refusal of the desk).
#[tokio::test]
async fn refresh_markets_says_why_it_cannot_read() {
    let state = desk(8883);
    let (status, _) = post(&state, "/api/markets/refresh", None, false).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, answer) = post(&state, "/api/markets/refresh", None, true).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
    assert_eq!(answer["ok"], false);
    assert!(
        answer["error"]
            .as_str()
            .is_some_and(|why| why.contains("without an exchange")),
        "{answer}"
    );
}

/// QUIT ENGINE is said to every window of the desk, not only answered to the one that asked:
/// the others would take the connection that ends for a crash and knock on a closed port.
#[tokio::test]
async fn quit_is_said_to_every_window_of_the_desk() {
    let state = desk(8884);
    let mut feed = state.ui.subscribe();
    let (status, answer) = post(&state, "/api/quit", None, true).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["data"]["stopping"], true);
    assert!(state.stopping.load(Ordering::SeqCst));
    let mut frames = Vec::new();
    while let Ok(frame) = feed.try_recv() {
        frames.push(serde_json::from_str::<Value>(&frame).unwrap());
    }
    assert!(
        frames.iter().any(|frame| frame["t"] == "engine_quit"),
        "{frames:?}"
    );
}

/// Desktop notifications are one choice of three, saved in kerf.toml as the two switches older
/// files have and said in `hello.window`; a desk with no window of its own cannot send the test
/// notification and says why.
#[tokio::test]
async fn the_notification_mode_is_saved_and_said() {
    use crate::window::NotifyMode;
    let dir = std::env::temp_dir().join(format!(
        "kerf-notify-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        ..Config::default()
    };
    assert_eq!(
        cfg.window.notify_mode(),
        NotifyMode::Critical,
        "the default"
    );
    let state = offline_state(cfg, "127.0.0.1:8885".parse().unwrap());
    for (mode, switches) in [
        ("all", (true, true)),
        ("off", (false, false)),
        ("critical", (true, false)),
    ] {
        let (status, answer) = post(
            &state,
            "/api/window/notifications",
            Some(json!({ "mode": mode })),
            true,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["data"]["mode"], mode);
        assert_eq!(answer["data"]["window"]["notify_mode"], mode);
        let window = state.cfg.read().unwrap().window.clone();
        assert_eq!(
            (window.notifications, window.notify_fills),
            switches,
            "{mode}"
        );
        let saved = std::fs::read_to_string(dir.join(crate::config::DEFAULT_CONFIG_FILE)).unwrap();
        assert!(
            saved.contains(&format!("notifications = {}", switches.0)),
            "{mode}: {saved}"
        );
    }
    let (status, answer) = post(
        &state,
        "/api/window/notifications",
        Some(json!({ "mode": "loud" })),
        true,
    )
    .await;
    assert_ne!(
        status,
        StatusCode::OK,
        "an unknown mode is refused: {answer}"
    );
    let (_, answer) = post(&state, "/api/window/notifications/test", None, true).await;
    assert_eq!(answer["ok"], false);
    assert!(
        answer["error"]
            .as_str()
            .unwrap_or_default()
            .contains("come from the KERF window"),
        "{answer}"
    );
    crate::window::set_notify_mode(NotifyMode::Critical);
    let _ = std::fs::remove_dir_all(dir);
}
