// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A request with a key is done once: a counting route behind the layer, and the desk's own routes that enter.

use super::*;
use crate::api::{offline_state, router};
use crate::config::Config;
use axum::http::header::{COOKIE, HOST};
use axum::routing::post;
use axum::Router;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::sync::Notify;
use tower::ServiceExt;

const AT: &str = "127.0.0.1:8787";

/// What the counting route has seen.
#[derive(Default)]
struct Seen {
    begun: AtomicUsize,
    ended: AtomicUsize,
    /// the route waits here before it answers, when it is told to
    gate: Notify,
    held: std::sync::atomic::AtomicBool,
}

/// A desk whose entry route counts what reaches it and answers with the count and the body it got.
fn counting() -> (Router, Arc<Seen>) {
    let state = offline_state(Config::default(), AT.parse().unwrap());
    let seen = Arc::new(Seen::default());
    let route = |seen: Arc<Seen>| {
        post(move |body: String| async move {
            let n = seen.begun.fetch_add(1, Ordering::SeqCst) + 1;
            if seen.held.load(Ordering::SeqCst) {
                seen.gate.notified().await;
            }
            seen.ended.fetch_add(1, Ordering::SeqCst);
            Json(json!({ "ok": true, "data": { "n": n, "got": body } }))
        })
    };
    let desk = Router::new()
        .route("/api/order/market", route(seen.clone()))
        .route("/api/order/limit", route(seen.clone()))
        .route("/api/orders/cancel", route(seen.clone()))
        .layer(axum::middleware::from_fn_with_state(state.clone(), once))
        .with_state(state);
    (desk, seen)
}

fn key(n: u8) -> String {
    format!("{n:02x}").repeat(16)
}

async fn send(
    desk: &Router,
    path: &str,
    key: Option<&str>,
    body: &str,
) -> (StatusCode, bool, String) {
    let mut request = Request::builder().method("POST").uri(path).header(HOST, AT);
    if let Some(key) = key {
        request = request.header(HEADER, key);
    }
    let request = request.body(Body::from(body.to_string())).unwrap();
    let response = desk.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let again = response.headers().contains_key(REPEAT_HEADER);
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    (status, again, String::from_utf8_lossy(&bytes).to_string())
}

/// The answer to the first was lost and the person pressed again: the same key, the same order. The route sees one
/// request, and the second is answered what the first was answered.
#[tokio::test]
async fn an_entry_sent_again_under_its_key_is_done_once() {
    let (desk, seen) = counting();
    let order = r#"{"coin":"BTC","is_buy":true,"size":1}"#;
    let first = send(&desk, "/api/order/market", Some(&key(1)), order).await;
    assert_eq!(first.0, StatusCode::OK);
    assert!(!first.1, "the first is no repeat");
    for _ in 0..3 {
        let again = send(&desk, "/api/order/market", Some(&key(1)), order).await;
        assert_eq!((again.0, again.2.as_str()), (first.0, first.2.as_str()));
        assert!(again.1, "it says that it is the first answer again");
    }
    assert_eq!(seen.begun.load(Ordering::SeqCst), 1, "one order, not four");
    // another press of the person is another key, and another order
    let next = send(&desk, "/api/order/market", Some(&key(2)), order).await;
    assert!(!next.1);
    assert_eq!(seen.begun.load(Ordering::SeqCst), 2);
    // a request with no key is done every time, as before
    for n in 3..5 {
        send(&desk, "/api/order/market", None, order).await;
        assert_eq!(seen.begun.load(Ordering::SeqCst), n);
    }
}

/// A refusal is an answer as well: the repeat gets the same words, and the route is not asked again.
#[tokio::test]
async fn a_refusal_is_answered_again_as_it_was() {
    let state = offline_state(Config::default(), AT.parse().unwrap());
    let tried = Arc::new(AtomicUsize::new(0));
    let counted = tried.clone();
    let refuse = post(move || async move {
        let n = counted.fetch_add(1, Ordering::SeqCst) + 1;
        let said = json!({ "ok": false, "error": format!("stale price ({n})"), "code": "stale" });
        (StatusCode::BAD_REQUEST, Json(said))
    });
    let desk = Router::new()
        .route("/api/order/limit", refuse)
        .layer(axum::middleware::from_fn_with_state(state.clone(), once))
        .with_state(state);
    let first = send(&desk, "/api/order/limit", Some(&key(3)), "{}").await;
    let again = send(&desk, "/api/order/limit", Some(&key(3)), "{}").await;
    assert_eq!(first.0, StatusCode::BAD_REQUEST);
    assert!(first.2.contains("stale price (1)"), "{}", first.2);
    assert_eq!((again.0, again.2.as_str()), (first.0, first.2.as_str()));
    assert!(again.1);
    assert_eq!(tried.load(Ordering::SeqCst), 1);
}

/// The person presses again while the first is still at work in the core: the second waits and gets the first's
/// answer. Nothing is done twice.
#[tokio::test]
async fn a_repeat_that_comes_while_the_first_is_at_work_waits_for_its_answer() {
    let (desk, seen) = counting();
    seen.held.store(true, Ordering::SeqCst);
    let (a, b) = (desk.clone(), desk.clone());
    let first =
        tokio::spawn(async move { send(&a, "/api/order/market", Some(&key(4)), "{}").await });
    while seen.begun.load(Ordering::SeqCst) == 0 {
        tokio::task::yield_now().await;
    }
    let second =
        tokio::spawn(async move { send(&b, "/api/order/market", Some(&key(4)), "{}").await });
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
    assert!(!second.is_finished(), "it waits for the first");
    assert_eq!(seen.begun.load(Ordering::SeqCst), 1);
    seen.gate.notify_one();
    let (first, second) = (first.await.unwrap(), second.await.unwrap());
    assert_eq!(first.2, second.2);
    assert!(!first.1 && second.1);
    assert_eq!(seen.begun.load(Ordering::SeqCst), 1);
}

/// The page hangs up before the answer (its connection broke, the tab was closed): the request is not stopped half
/// way - the core would have had the order all the same - and the repeat gets its answer.
#[tokio::test]
async fn a_page_that_hangs_up_does_not_stop_the_first_and_its_repeat_gets_the_answer() {
    let (desk, seen) = counting();
    seen.held.store(true, Ordering::SeqCst);
    let a = desk.clone();
    let first =
        tokio::spawn(async move { send(&a, "/api/order/market", Some(&key(5)), "{}").await });
    while seen.begun.load(Ordering::SeqCst) == 0 {
        tokio::task::yield_now().await;
    }
    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());
    seen.gate.notify_one();
    let again = send(&desk, "/api/order/market", Some(&key(5)), "{}").await;
    assert_eq!(again.0, StatusCode::OK);
    assert!(again.1);
    assert!(again.2.contains(r#""n":1"#), "{}", again.2);
    assert_eq!(seen.begun.load(Ordering::SeqCst), 1);
    assert_eq!(
        seen.ended.load(Ordering::SeqCst),
        1,
        "the first ran to its end"
    );
}

/// A key is one request's: with another body, or on another route, it is refused and nothing is done.
#[tokio::test]
async fn a_key_sent_with_another_request_is_refused() {
    let (desk, seen) = counting();
    send(&desk, "/api/order/market", Some(&key(6)), r#"{"size":1}"#).await;
    let other_body = send(&desk, "/api/order/market", Some(&key(6)), r#"{"size":2}"#).await;
    let other_route = send(&desk, "/api/order/limit", Some(&key(6)), r#"{"size":1}"#).await;
    for said in [other_body, other_route] {
        assert_eq!(said.0, StatusCode::CONFLICT, "{}", said.2);
        assert!(
            said.2.contains("this key was sent with another request"),
            "{}",
            said.2
        );
        assert!(said.2.contains("Nothing was sent"), "{}", said.2);
    }
    assert_eq!(seen.begun.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_key_the_page_would_not_make_is_refused() {
    let (desk, seen) = counting();
    let long = "a".repeat(65);
    for bad in [
        "short",
        "has a space in it, and is long",
        long.as_str(),
        "semi;colon;semi;colon",
    ] {
        let said = send(&desk, "/api/order/market", Some(bad), "{}").await;
        assert_eq!(said.0, StatusCode::BAD_REQUEST, "{bad}: {}", said.2);
    }
    assert_eq!(seen.begun.load(Ordering::SeqCst), 0);
}

/// Only what enters has keys: a cancel is sent as often as it is pressed.
#[tokio::test]
async fn the_header_says_nothing_where_nothing_enters() {
    let (desk, seen) = counting();
    for n in 1..4 {
        let said = send(&desk, "/api/orders/cancel", Some(&key(7)), "{}").await;
        assert!(!said.1);
        assert_eq!(seen.begun.load(Ordering::SeqCst), n);
    }
    assert!(is_entry("/api/proposals/p-17/confirm"));
    assert!(!is_entry("/api/proposals//confirm"));
    assert!(!is_entry("/api/proposals/p-17/confirm/more"));
    assert!(!is_entry("/api/order/market/"));
}

/// Two minutes from the first request, then the key is new again; and the desk keeps no more than its most.
#[test]
fn a_key_is_remembered_for_two_minutes() {
    let keys = RequestKeys::default();
    let start = Instant::now();
    let what = what_of("/api/order/market", b"{}");
    assert!(matches!(keys.begin("k", what, start), Begin::First(_)));
    let later = start + Duration::from_secs(119);
    assert!(matches!(keys.begin("k", what, later), Begin::Again(_)));
    // a repeat does not make it younger
    let over = start + Duration::from_secs(121);
    assert!(matches!(keys.begin("k", what, over), Begin::First(_)));
    for n in 0..MOST + 10 {
        keys.begin(&format!("many-{n}"), what, over);
    }
    assert_eq!(keys.kept.lock().unwrap().len(), MOST);
    assert_ne!(
        what,
        what_of("/api/order/marke", b"t{}"),
        "the route and the body are told apart"
    );
}

/// The page's list and the desk's are one list.
#[test]
fn the_entry_routes_are_the_pages() {
    let page = include_str!("../../../ui/src/pressGuard.ts");
    let list = page
        .split_once("export const ENTRY_ROUTES: readonly string[] = [")
        .and_then(|(_, rest)| rest.split_once("];"))
        .map(|(list, _)| list)
        .expect("the page's list of entry routes");
    let of_page: Vec<&str> = list
        .split(',')
        .map(|route| route.trim().trim_matches('"'))
        .filter(|route| !route.is_empty())
        .collect();
    assert_eq!(of_page, ENTRY_ROUTES);
}

/// Every route of the desk that enters, as the page calls it: the same request under the same key a second time is
/// answered with the first answer, marked as such, whatever that answer was.
#[tokio::test]
async fn every_entry_route_of_the_desk_answers_a_repeat_with_the_first_answer() {
    let state = offline_state(Config::default(), AT.parse().unwrap());
    let cookie = state.session.cookie_header();
    for (n, route) in ENTRY_ROUTES.iter().enumerate() {
        let path = route.replace(":id", "p-1");
        let mut said = Vec::new();
        for _ in 0..2 {
            let request = Request::builder()
                .method("POST")
                .uri(&path)
                .header(HOST, AT)
                .header(COOKIE, &cookie)
                .header(CONTENT_TYPE, "application/json")
                .header(HEADER, key(100 + n as u8))
                .body(Body::from(r#""not an order""#))
                .unwrap();
            let response = router(state.clone()).oneshot(request).await.unwrap();
            let status = response.status();
            let again = response.headers().contains_key(REPEAT_HEADER);
            let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
                .await
                .unwrap();
            said.push((status, again, String::from_utf8_lossy(&bytes).to_string()));
        }
        // a route of the desk: where the answer is 404 it is the route's own (no such proposal), in words
        let missing = said[0].0 == StatusCode::NOT_FOUND && said[0].2.is_empty();
        assert!(!missing, "{path} is a route of the desk");
        assert!(!said[0].1, "{path}: the first is done");
        assert!(
            said[1].1,
            "{path}: the second is the first answer again, not a second request"
        );
        assert_eq!((said[0].0, &said[0].2), (said[1].0, &said[1].2), "{path}");
    }
    // a request that is not signed in gets no further than before, key or no key
    let request = Request::builder()
        .method("POST")
        .uri("/api/order/market")
        .header(HOST, AT)
        .header(HEADER, key(200))
        .body(Body::from("{}"))
        .unwrap();
    let response = router(state.clone()).oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

// ---------------------------------------------------------------- an entry goes only where its window shows

const BUY: &str = r#"{"coin":"BTC","is_buy":true,"size":0.01}"#;

/// One press in a window of the desk's page: the status and the reason of a refusal ("" when there is none).
async fn press(
    state: &Shared,
    path: &str,
    shows: Option<&str>,
    body: &str,
) -> (StatusCode, String) {
    let mut request = Request::builder()
        .method("POST")
        .uri(path)
        .header(HOST, AT)
        .header(COOKIE, state.session.cookie_header())
        .header(CONTENT_TYPE, "application/json");
    if let Some(shows) = shows {
        request = request.header(SHOWS_HEADER, shows);
    }
    let request = request.body(Body::from(body.to_string())).unwrap();
    let response = router(state.clone()).oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    let said: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or_default();
    (
        status,
        said["error"].as_str().unwrap_or_default().to_string(),
    )
}

const BEHIND: &str = "This window shows PAPER, the desk is LIVE now. Nothing was sent.";

/// A ticket in a window of its own is pressed while the desk goes from PAPER to LIVE. The entry waits for the switch,
/// as it always did, and then it is refused in words: the window showed PAPER. A window that shows LIVE, and a client
/// that says nothing, are answered by the core as before; a cancel is done whatever its window shows.
#[tokio::test]
async fn an_entry_pressed_in_a_window_that_shows_paper_is_not_done_once_the_desk_is_live() {
    let state = offline_state(Config::default(), AT.parse().unwrap());
    let network = state.core.read().await.network;
    let paper = format!("paper {network} -");
    // the switch has the core
    let mut switch = state.core.write().await;
    let window = (state.clone(), paper.clone());
    let pressed = tokio::spawn(async move {
        let (state, paper) = window;
        press(&state, "/api/order/market", Some(&paper), BUY).await
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(
        !pressed.is_finished(),
        "the entry waits for the switch to end"
    );
    switch.exec_mode = ExecMode::Live;
    drop(switch);
    let (status, said) = pressed.await.unwrap();
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(said, BEHIND);
    let live = format!("live {network} -");
    for shows in [Some(live.as_str()), None] {
        let (_, said) = press(&state, "/api/order/market", shows, BUY).await;
        assert!(!said.starts_with("This window"), "{shows:?}: {said}");
    }
    let (_, said) = press(&state, "/api/cancel-all", Some(&paper), "{}").await;
    assert!(!said.starts_with("This window"), "a cancel: {said}");
}

/// The second look, where the request is handed to the core under the lock a switch takes: the route was called
/// while the desk was in PAPER, and by the time it has the core the desk is LIVE. The core is handed nothing.
#[tokio::test]
async fn the_core_is_handed_no_entry_of_a_window_that_is_behind_the_desk() {
    use crate::core::ApiRequest;
    let state = offline_state(Config::default(), AT.parse().unwrap());
    let network = state.core.read().await.network;
    let window = |mode: &str| Shown::read(&format!("{mode} {network} -"));
    state.core.write().await.exec_mode = ExecMode::Live;
    let hand = || async {
        state
            .core
            .read()
            .await
            .request(ApiRequest::ActiveCount)
            .await
    };
    let said = showing(window("paper"), state.clone(), hand()).await;
    assert_eq!(said.unwrap_err(), BEHIND);
    // the window that shows what the desk trades, and what is no entry of a window at all
    let said = showing(window("live"), state.clone(), hand()).await;
    assert!(said.is_ok(), "{said:?}");
    assert!(hand().await.is_ok());
}

/// Every route that enters is held to what its window shows before it is called, whatever it was sent.
#[tokio::test]
async fn every_entry_route_refuses_a_window_that_shows_another_mode() {
    let state = offline_state(Config::default(), AT.parse().unwrap());
    let network = state.core.read().await.network;
    let live = format!("live {network} -");
    for route in ENTRY_ROUTES {
        let path = route.replace(":id", "p-1");
        let (status, said) = press(&state, &path, Some(&live), r#""not an order""#).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path}");
        assert_eq!(
            said, "This window shows LIVE, the desk is PAPER now. Nothing was sent.",
            "{path}"
        );
    }
    for other in [
        "paper",
        "paper mainnet",
        "PAPER mainnet -",
        "paper moon -",
        "paper mainnet 0x12",
    ] {
        let (status, said) = press(&state, "/api/order/market", Some(other), BUY).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{other}");
        assert!(
            said.starts_with("This window did not say what it shows"),
            "{other}: {said}"
        );
    }
}

#[test]
fn a_window_says_the_mode_the_network_and_the_account_it_shows() {
    let mine = "0x00000000000000000000000000000000000000Aa";
    let (same, other) = (
        mine.to_lowercase(),
        "0x00000000000000000000000000000000000000bb",
    );
    let shown = Shown::read(&format!("live testnet {mine}")).unwrap();
    let differs = |mode: ExecMode, network: Network, account: Option<&str>| {
        shown.differs(mode, network, account).unwrap_or_default()
    };
    assert_eq!(
        differs(ExecMode::Live, Network::Testnet, Some(same.as_str())),
        ""
    );
    assert_eq!(
        differs(ExecMode::Paper, Network::Testnet, Some(same.as_str())),
        "This window shows LIVE, the desk is PAPER now. Nothing was sent."
    );
    assert_eq!(
        differs(ExecMode::Live, Network::Mainnet, Some(same.as_str())),
        "This window shows TESTNET, the desk is on MAINNET now. Nothing was sent."
    );
    assert_eq!(
        differs(ExecMode::Live, Network::Testnet, Some(other)),
        "This window shows account 0x0000...00aa, the desk trades account 0x0000...00bb now. Nothing was sent."
    );
    assert_eq!(
        differs(ExecMode::Live, Network::Testnet, None),
        "This window shows account 0x0000...00aa, the desk trades no account now. Nothing was sent."
    );
    assert_eq!(
        Shown::read("paper mainnet -")
            .unwrap()
            .differs(ExecMode::Paper, Network::Mainnet, None),
        None
    );
    assert!(Shown::read("").is_none());
    assert!(Shown::read("paper mainnet - more").is_none());
}
