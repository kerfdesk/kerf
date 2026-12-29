// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Several desks in one program (offline PAPER desks of three saved accounts): one that does not
//! answer holds up neither the others nor the emergency buttons, an order goes to the account it was
//! meant for whatever is switched meanwhile, and no lock is waited for in a circle.

use super::*;
use crate::core::CoreMsg;
use crate::desks::DeskLink;
use std::time::{Duration, Instant};
use tower::ServiceExt;

#[path = "api_desks_review_tests.rs"]
mod review;

const MAIN: &str = "0x00000000000000000000000000000000000000a1";
const ONE: &str = "0x00000000000000000000000000000000000000b1";
const TWO: &str = "0x00000000000000000000000000000000000000b2";
/// How long a test waits for what has to come: far more than it takes, so that a slow machine is no
/// fault, and an end for what never comes.
const PATIENCE: Duration = Duration::from_secs(40);

/// Main, Scalps and Hedge, saved on both networks.
fn three_accounts() -> Config {
    let name = format!(
        "kerf-desks-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    );
    let dir = std::env::temp_dir().join(name);
    std::fs::create_dir_all(&dir).unwrap();
    let mut cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        network: Network::Mainnet,
        ..Config::default()
    };
    for network in [Network::Mainnet, Network::Testnet] {
        for (name, address) in [("Main", MAIN), ("Scalps", ONE), ("Hedge", TWO)] {
            cfg.save_account(network, name, address).unwrap();
        }
    }
    cfg.save().unwrap();
    cfg
}

async fn send(state: &Shared, method: &str, uri: &str, body: Value) -> (StatusCode, Value) {
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .header(HOST, "127.0.0.1:8787")
        .header(COOKIE, state.session.cookie_header())
        .header(CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = router(state.clone()).oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await;
    let answer = serde_json::from_slice(&bytes.unwrap()).unwrap_or(Value::Null);
    (status, answer)
}

async fn post(state: &Shared, uri: &str, body: Value) -> (StatusCode, Value) {
    send(state, "POST", uri, body).await
}

async fn done(state: &Shared, uri: &str, body: Value) -> Value {
    let (status, answer) = post(state, uri, body).await;
    assert_eq!(status, StatusCode::OK, "{uri}: {answer}");
    answer["data"].clone()
}

/// A press that goes on by itself, as a page's does.
fn press(state: &Shared, uri: &str, body: Value) -> tokio::task::JoinHandle<(StatusCode, Value)> {
    let (state, uri) = (state.clone(), uri.to_string());
    tokio::spawn(async move { post(&state, &uri, body).await })
}

async fn ended<T>(what: &str, task: tokio::task::JoinHandle<T>) -> T {
    match tokio::time::timeout(PATIENCE, task).await {
        Ok(result) => result.unwrap(),
        Err(_) => panic!("{what} never ended"),
    }
}

/// Main on screen, the others named in the background.
async fn desks_of(background: &[&str]) -> Shared {
    let state = offline_state(three_accounts(), "127.0.0.1:8787".parse().unwrap());
    done(&state, "/api/accounts/select", json!({ "address": MAIN })).await;
    for address in background {
        done(&state, "/api/desks/start", json!({ "address": address })).await;
    }
    state
}

/// The copy settings: `leader` and its followers, all switched on.
fn group(leader: &str, followers: &[&str]) -> Value {
    let followers: Vec<Value> = followers
        .iter()
        .map(|address| json!({ "address": address, "sizing": { "mode": "fixed", "value": 1.0 }, "enabled": true }))
        .collect();
    json!({ "leader": leader, "slippage_bps": 50, "group": {}, "followers": followers })
}

/// What reaches a desk, and a hold on its answers: a desk that has stopped answering, until `answers`.
struct Tap {
    seen: Arc<std::sync::Mutex<Vec<String>>>,
    silent: tokio::sync::watch::Sender<bool>,
}

impl Tap {
    fn on(core: &mut CoreHandle, silent: bool) -> Tap {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let core = std::mem::replace(&mut core.tx, tx);
        let seen: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
        let (hold, mut held) = tokio::sync::watch::channel(silent);
        let list = seen.clone();
        tokio::spawn(async move {
            let mut kept = Vec::new();
            loop {
                tokio::select! {
                    message = rx.recv() => {
                        let Some(message) = message else { return };
                        if let CoreMsg::Api(request, _) = &message {
                            list.lock().unwrap().push(format!("{request:?}"));
                            if *held.borrow() {
                                kept.push(message);
                                continue;
                            }
                        }
                        if core.send(message).is_err() {
                            return;
                        }
                    }
                    Ok(()) = held.changed() => {
                        if !*held.borrow() {
                            for message in kept.drain(..) {
                                let _ = core.send(message);
                            }
                        }
                    }
                }
            }
        });
        Tap { seen, silent: hold }
    }

    async fn of_screen(state: &Shared, silent: bool) -> Tap {
        let mut core = state.core.write().await;
        let tap = Tap::on(&mut core, silent);
        state.board.tapped(&core);
        tap
    }

    async fn of(state: &Shared, address: &str, silent: bool) -> Tap {
        let mut desks = state.desks.lock().await;
        let desk = desks.iter_mut().find(|d| d.address == address).unwrap();
        Tap::on(&mut desk.handle, silent)
    }

    fn silent(&self, silent: bool) {
        self.silent.send(silent).unwrap();
    }

    /// Whether a request whose words hold every one of `words` has come.
    fn got(&self, words: &[&str]) -> bool {
        let seen = self.seen.lock().unwrap();
        seen.iter().any(|r| words.iter().all(|w| r.contains(w)))
    }

    async fn gets(&self, words: &[&str]) {
        until(&format!("the desk to be asked {words:?}"), || {
            self.got(words)
        })
        .await;
    }
}

async fn until(what: &str, holds: impl Fn() -> bool) {
    let end = Instant::now() + PATIENCE;
    while !holds() {
        assert!(Instant::now() < end, "waited in vain for {what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// The tray's CANCEL ALL, as `app.rs` calls it.
fn cancel_all_of_the_tray(state: &Shared) -> tokio::task::JoinHandle<()> {
    let state = state.clone();
    tokio::spawn(async move {
        desks_api::cancel_all_desks(&state).await;
    })
}

/// What the desk's own window would show in the corner of the screen.
fn toasts(state: &Shared) -> Arc<std::sync::Mutex<Vec<String>>> {
    let shown: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
    let list = shown.clone();
    let shell: crate::window::ShellLink = Arc::new(move |command| {
        if let crate::window::ShellCommand::Notify(toast) = command {
            let text = format!("{}: {}", toast.title, toast.body);
            list.lock().unwrap().push(text);
        }
    });
    assert!(state.shell.set(shell).is_ok());
    shown
}

// ---- the emergency buttons ----

/// The tray's CANCEL ALL goes to every desk at once: the one that does not answer keeps nobody else's
/// orders on the exchange, and the person is told whose orders were not confirmed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_all_of_the_tray_reaches_every_desk_though_one_is_silent() {
    let state = desks_of(&[ONE, TWO]).await;
    let screen = Tap::of_screen(&state, false).await;
    let _silent = Tap::of(&state, ONE, true).await;
    let last = Tap::of(&state, TWO, false).await;
    let pressed = cancel_all_of_the_tray(&state);
    last.gets(&["CancelAll"]).await;
    screen.gets(&["CancelAll"]).await;
    screen
        .gets(&["GroupNote", "CANCEL ALL", "Scalps", "critical: true"])
        .await;
    ended("CANCEL ALL", pressed).await;
}

/// The same with the desk on screen silent: the others get it, and the window itself says so (the log
/// of the silent desk cannot).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_all_of_the_tray_passes_a_silent_desk_on_screen_and_the_window_says_so() {
    let state = desks_of(&[ONE]).await;
    let shown = toasts(&state);
    let _silent = Tap::of_screen(&state, true).await;
    let other = Tap::of(&state, ONE, false).await;
    let pressed = cancel_all_of_the_tray(&state);
    other.gets(&["CancelAll"]).await;
    until("the window to name the account", || {
        let shown = shown.lock().unwrap();
        shown
            .iter()
            .any(|t| t.contains("CANCEL ALL") && t.contains("Main"))
    })
    .await;
    ended("CANCEL ALL", pressed).await;
}

/// The group's emergency button is not kept by a start of the copy that waits for a silent desk.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_accounts_does_not_wait_for_a_start_of_the_copy() {
    let state = desks_of(&[ONE, TWO]).await;
    done(&state, "/api/copy/config", group(MAIN, &[ONE, TWO])).await;
    let silent = Tap::of(&state, ONE, true).await;
    let last = Tap::of(&state, TWO, false).await;
    let start = press(&state, "/api/copy/start", json!({}));
    silent.gets(&["DeskSummary"]).await;
    let flatten = press(&state, "/api/copy/flatten-all", json!({}));
    last.gets(&["FlattenAll"]).await;
    let (_, report) = ended("FLATTEN ALL ACCOUNTS", flatten).await;
    let of = |address: &str| {
        let rows = report["data"]["accounts"].as_array().unwrap().iter();
        rows.clone().find(|r| r["address"] == address).cloned()
    };
    assert_eq!(of(TWO).unwrap()["ok"], true, "{report}");
    assert_eq!(of(ONE).unwrap()["ok"], false, "{report}");
    // whatever the start was told, no copy runs once everything has been flattened
    silent.silent(false);
    ended("the start of the copy", start).await;
    assert!(
        state.copy.lock().await.is_none(),
        "the copy runs after the button"
    );
}

/// An account of the group whose desk does not run keeps its position: the button says so.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn flatten_all_accounts_names_the_account_whose_desk_does_not_run() {
    let state = desks_of(&[ONE]).await;
    done(&state, "/api/copy/config", group(MAIN, &[ONE, TWO])).await;
    let report = done(&state, "/api/copy/flatten-all", json!({})).await;
    let rows = report["accounts"].as_array().unwrap();
    let left = rows.iter().find(|r| r["address"] == TWO);
    let left = left.unwrap_or_else(|| panic!("Hedge is not named: {report}"));
    assert_eq!(left["ok"], false, "{left}");
    assert_eq!(left["name"], "Hedge", "{left}");
    assert!(left["text"].as_str().unwrap().contains("no desk"), "{left}");
    assert_eq!(rows.len(), 3, "{report}");
}

/// QUIT ENGINE stops the desks in the background though one of them does not answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_silent_desk_does_not_keep_the_others_from_being_stopped_at_the_quit() {
    let state = desks_of(&[ONE, TWO]).await;
    let _silent = Tap::of(&state, ONE, true).await;
    let last = Tap::of(&state, TWO, false).await;
    let quit = {
        let state = state.clone();
        tokio::spawn(async move { desks_api::stop_background_desks(&state).await })
    };
    last.gets(&["StopAll"]).await;
    ended("the quit", quit).await;
}

// ---- the locks ----

/// A switch of account and a start of the copy (or a new follower) at the same moment: each held what
/// the other waited for, and the whole program stood, the emergency buttons too.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_switch_of_account_and_an_edit_of_the_copy_at_once_both_end() {
    for uri in ["/api/copy/start", "/api/copy/followers/add"] {
        let state = desks_of(&[ONE]).await;
        done(&state, "/api/copy/config", group(MAIN, &[ONE])).await;
        // the switch is under way and its desk takes a moment to answer, when the other press comes
        let slow = Tap::of_screen(&state, true).await;
        let switch = press(&state, "/api/accounts/select", json!({ "address": ONE }));
        until("the switch to ask", || {
            !slow.seen.lock().unwrap().is_empty()
        })
        .await;
        let other = press(&state, uri, json!({ "address": TWO }));
        tokio::time::sleep(Duration::from_millis(300)).await;
        slow.silent(false);
        ended(&format!("the switch beside {uri}"), switch).await;
        ended(uri, other).await;
    }
}

/// A desk on screen that has stopped answering does not keep the switch to another account, nor what
/// is pressed while the switch waits for it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_switch_away_from_a_silent_desk_holds_up_nothing() {
    let state = desks_of(&[ONE, TWO]).await;
    done(&state, "/api/copy/config", group(ONE, &[TWO])).await;
    let silent = Tap::of_screen(&state, true).await;
    let last = Tap::of(&state, TWO, false).await;
    let switch = press(&state, "/api/accounts/select", json!({ "address": ONE }));
    until("the switch to ask", || {
        !silent.seen.lock().unwrap().is_empty()
    })
    .await;
    let flatten = press(&state, "/api/copy/flatten-all", json!({}));
    last.gets(&["FlattenAll"]).await;
    ended("FLATTEN ALL ACCOUNTS", flatten).await;
    let (status, answer) = ended("the switch", switch).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    // whether it has work is not known: it goes on in the background
    let kept = state.desks.lock().await.iter().any(|d| d.address == MAIN);
    assert!(kept, "the desk that did not answer was dropped: {answer}");
}

/// The order of the locks (`Board`): everything that changes the desks or the copy, and the emergency
/// buttons, many times at once with pauses that never fall together, beside a desk that does not
/// answer. Whatever each is told, each ends, and nothing is left held.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn everything_that_takes_the_desks_at_once_ends_beside_a_silent_desk() {
    let programs = (1..=3u64).map(|seed| {
        tokio::spawn(async move {
            let state = desks_of(&[ONE, TWO]).await;
            done(&state, "/api/copy/config", group(MAIN, &[ONE, TWO])).await;
            let _silent = Tap::of(&state, TWO, true).await;
            let presses: [&[(&str, Value)]; 4] = [
                &[
                    ("/api/accounts/select", json!({ "address": ONE })),
                    ("/api/accounts/select", json!({ "address": MAIN })),
                ],
                &[
                    ("/api/copy/start", json!({})),
                    ("/api/copy/stop", json!({})),
                ],
                &[("/api/copy/followers/add", json!({ "address": TWO }))],
                &[("/api/copy/flatten-all", json!({}))],
            ];
            let mut hands = Vec::new();
            for (hand, presses) in presses.iter().enumerate() {
                let (state, presses) = (state.clone(), presses.to_vec());
                hands.push(tokio::spawn(async move {
                    for round in 0..6 {
                        for (uri, body) in &presses {
                            pause(seed, hand, round).await;
                            ended(uri, press(&state, uri, body.clone())).await;
                        }
                    }
                }));
            }
            let tray = state.clone();
            hands.push(tokio::spawn(async move {
                for round in 0..6 {
                    pause(seed, 4, round).await;
                    ended("CANCEL ALL", cancel_all_of_the_tray(&tray)).await;
                }
            }));
            for hand in hands {
                hand.await.unwrap();
            }
            // nothing is held any more, and the desks that answer are still reached
            assert!(state.core.try_write().is_ok(), "the desk on screen is held");
            assert!(state.desks.try_lock().is_ok(), "the desks are held");
            assert!(state.copy.try_lock().is_ok(), "the copy is held");
            let report = done(&state, "/api/copy/flatten-all", json!({})).await;
            for account in report["accounts"].as_array().unwrap() {
                assert_eq!(account["ok"], account["address"] != TWO, "{report}");
            }
        })
    });
    for program in programs.collect::<Vec<_>>() {
        program.await.unwrap();
    }
}

/// Up to 60 ms, another each time.
async fn pause(seed: u64, hand: usize, round: u64) {
    let mut x = (seed * 1_000 + hand as u64 * 100 + round + 1).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    x ^= x >> 29;
    x = x.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    tokio::time::sleep(Duration::from_millis((x >> 32) % 60)).await;
}

// ---- an order goes to its account ----

/// Align pressed in the moment of a switch closes the follower's position, not the one of the account
/// that comes to the screen.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn align_in_the_moment_of_a_switch_goes_to_the_follower() {
    let state = desks_of(&[ONE, TWO]).await;
    done(&state, "/api/copy/config", group(ONE, &[MAIN])).await;
    let follower = Tap::of_screen(&state, false).await;
    let stranger = Tap::of(&state, TWO, false).await;
    done(&state, "/api/copy/start", json!({})).await;
    // the press waits for the copy's settings, and the switch comes right behind it
    let copy = state.copy.lock().await;
    let align = press(
        &state,
        "/api/copy/align",
        json!({ "follower": MAIN, "coin": "SOAK2" }),
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    let switch = press(&state, "/api/accounts/select", json!({ "address": TWO }));
    follower.gets(&["ActiveCount"]).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    drop(copy);
    let (_, aligned) = ended("Align", align).await;
    ended("the switch", switch).await;
    assert!(
        !stranger.got(&["ClosePosition"]),
        "the close of Main went to Hedge: {aligned}"
    );
    assert!(follower.got(&["ClosePosition"]), "{aligned}");
}

/// A desk of the same address on the other network is another account: the copy of this network does not
/// take it, and it does not keep a desk of this network from starting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_desk_of_the_other_network_is_not_taken_for_this_ones() {
    let state = desks_of(&[ONE]).await;
    done(&state, "/api/session", json!({ "network": "testnet" })).await;
    done(&state, "/api/accounts/select", json!({ "address": MAIN })).await;
    done(&state, "/api/copy/config", group(MAIN, &[ONE])).await;
    let (_, refused) = post(&state, "/api/copy/start", json!({})).await;
    let why = refused["error"].as_str().unwrap_or_default();
    assert!(why.contains("no desk of the follower"), "{refused}");
    let started = done(&state, "/api/desks/start", json!({ "address": ONE })).await;
    assert_eq!(started["network"], "testnet", "{started}");
    let running = state.desks.lock().await;
    let of = |network| running.iter().filter(|d| d.network == network).count();
    assert_eq!((of(Network::Mainnet), of(Network::Testnet)), (1, 1));
}

// ---- the three places ----

/// Work for the desk on screen that opens no position however long the test takes: buys far under the
/// market. (A chase is filled within three seconds here, and then the desk rightly stays.)
async fn work_that_fills_nothing(state: &Shared) {
    let ladder = json!({
        "coin": "xyz:SOAK1", "is_buy": true, "total_usd": 200.0, "orders": 3,
        "start_bps": 2600.0, "end_bps": 3000.0, "profile": "flat",
    });
    done(state, "/api/ladder/start", ladder).await;
}

/// Waits until the desk of `address` has given its place back, and says what is left on it if it does not.
async fn gives_its_place_back(state: &Shared, desk: &DeskLink) {
    let end = Instant::now() + PATIENCE;
    while state
        .desks
        .lock()
        .await
        .iter()
        .any(|d| d.address == desk.address)
    {
        if Instant::now() >= end {
            let work = desk.request(ApiRequest::ActiveCount).await.unwrap();
            let all = desk.request(ApiRequest::ExtState).await.unwrap();
            let (orders, positions, bots) = (&all["orders"], &all["positions"], &all["bots"]);
            panic!("the desk still holds a place: {work} {orders} {positions} {bots}");
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// A desk that went on in the background because it had work gives its place back once the work is done.
/// One the person started there stays, and so does one with a position.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_desk_that_finished_its_work_in_the_background_gives_its_place_back() {
    let state = desks_of(&[TWO]).await;
    desks_api::spawn_desks_monitor(state.clone());
    work_that_fills_nothing(&state).await;
    let switched = done(&state, "/api/accounts/select", json!({ "address": ONE })).await;
    assert_eq!(switched["left_running"], MAIN, "{switched}");
    let main = {
        let desks = state.desks.lock().await;
        desks.iter().find(|d| d.address == MAIN).unwrap().link()
    };
    main.request(ApiRequest::CancelAll).await.unwrap();
    gives_its_place_back(&state, &main).await;
    let started = |address: &'static str| {
        let state = state.clone();
        async move {
            state
                .desks
                .lock()
                .await
                .iter()
                .any(|d| d.address == address)
        }
    };
    assert!(
        started(TWO).await,
        "the desk the person started was stopped"
    );
}

/// A desk that still holds a position stays, however long it has had no engine, and goes once the
/// position is closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_desk_with_a_position_keeps_its_place_until_the_position_is_closed() {
    let state = desks_of(&[]).await;
    desks_api::spawn_desks_monitor(state.clone());
    let main = state.core.read().await.link(MAIN);
    crate::desks_group::warm(&main, "SOAK2", Duration::from_secs(3))
        .await
        .unwrap();
    let bought = json!({ "coin": "SOAK2", "is_buy": true, "size": 2.0, "slippage_bps": 100 });
    done(&state, "/api/order/market", bought).await;
    let holds = || async {
        let desk = main.request(ApiRequest::DeskSummary).await.unwrap();
        !desk["positions"].as_array().unwrap().is_empty()
    };
    let end = Instant::now() + PATIENCE;
    while !holds().await {
        assert!(Instant::now() < end, "Main has no position");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    work_that_fills_nothing(&state).await;
    done(&state, "/api/accounts/select", json!({ "address": ONE })).await;
    main.request(ApiRequest::CancelAll).await.unwrap();
    let waits = || async { state.desks.lock().await.iter().any(|d| d.address == MAIN) };
    tokio::time::sleep(Duration::from_secs(8)).await;
    assert!(waits().await, "a desk with a position was closed");
    let close = ApiRequest::ClosePosition {
        coin: "SOAK2".into(),
        fraction: 1.0,
        maker: false,
    };
    main.request(close).await.unwrap();
    gives_its_place_back(&state, &main).await;
}

/// A desk that went to the background for its part in the copy stays there, though it has no work.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_desk_of_the_copy_keeps_its_place() {
    let state = desks_of(&[ONE]).await;
    desks_api::spawn_desks_monitor(state.clone());
    done(&state, "/api/copy/config", group(MAIN, &[ONE])).await;
    done(&state, "/api/copy/start", json!({})).await;
    let switched = done(&state, "/api/accounts/select", json!({ "address": ONE })).await;
    assert_eq!(switched["left_running"], MAIN, "{switched}");
    tokio::time::sleep(Duration::from_secs(8)).await;
    assert!(
        state.desks.lock().await.iter().any(|d| d.address == MAIN),
        "the leader's desk was closed"
    );
    assert!(state.copy.lock().await.is_some(), "the copy was stopped");
}

/// While a button is at work on the desks, none of them is ended: a switch of network and a stop of a
/// desk are refused in words, and go through once it is over.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_desk_is_ended_under_a_button_at_work_on_it() {
    let state = desks_of(&[ONE, TWO]).await;
    done(&state, "/api/copy/config", group(MAIN, &[ONE])).await;
    done(&state, "/api/copy/start", json!({})).await;
    let slow = Tap::of(&state, ONE, true).await;
    let align = press(
        &state,
        "/api/copy/align",
        json!({ "follower": ONE, "coin": "SOAK2" }),
    );
    slow.gets(&["ClosePosition"]).await;
    let ends = [
        ("/api/session", json!({ "network": "testnet" })),
        ("/api/desks/stop", json!({ "address": TWO })),
    ];
    for (uri, body) in &ends {
        let (status, refused) = post(&state, uri, body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {refused}");
        let why = refused["error"].as_str().unwrap();
        assert!(why.contains("still at work"), "{uri}: {why}");
    }
    slow.silent(false);
    ended("Align", align).await;
    done(&state, "/api/copy/stop", json!({})).await;
    for (uri, body) in ends.into_iter().rev() {
        done(&state, uri, body).await;
    }
}

// ---- the desk on screen and the copy ----

/// Everything that ends the desk on screen and starts another in its place, and whether that is a desk in LIVE.
fn doors() -> Vec<(&'static str, Value, bool)> {
    let live = json!({ "exec_mode": "live", "expect_network": "mainnet", "expect_account": MAIN });
    let unlock = json!({
        "confirm": "LIVE", "expect_network": "mainnet", "expect_account": MAIN, "go_live": true,
    });
    let new = "0x00000000000000000000000000000000000000c1";
    vec![
        ("/api/session", json!({ "network": "testnet" }), false),
        ("/api/session", json!({ "exec_mode": "paper" }), true),
        ("/api/session", live, true),
        ("/api/onboarding/agent", json!({ "force": true }), false),
        ("/api/onboarding/account", json!({ "address": new }), false),
        ("/api/live/unlock", unlock, true),
        ("/api/live/lock", json!({}), true),
    ]
}

/// Main on screen, the two others in the background, `leader` copied by `follower`, and the screen in the mode the
/// door is for.
async fn before_a_door(leader: &str, follower: &str, live: bool) -> Shared {
    let state = desks_of(&[ONE, TWO]).await;
    done(&state, "/api/copy/config", group(leader, &[follower])).await;
    done(&state, "/api/copy/start", json!({})).await;
    if live {
        state.core.write().await.exec_mode = ExecMode::Live;
        state.cfg.write().unwrap().allow_mainnet_live = true;
    }
    state
}

/// (Every one of them starts desks of its own: all at once are too much for a small machine.)
async fn a_few_at_once(
    tries: impl Iterator<Item = impl std::future::Future<Output = ()> + Send + 'static>,
) {
    let mut tries = tries.peekable();
    while tries.peek().is_some() {
        let few: Vec<_> = tries.by_ref().take(4).map(tokio::spawn).collect();
        for one in few {
            one.await.unwrap();
        }
    }
}

/// The desk that is on screen now, told from the one that may take its place.
async fn screen(state: &Shared) -> tokio::sync::mpsc::UnboundedSender<CoreMsg> {
    state.core.read().await.tx.clone()
}

/// The desk on screen leads or follows in the copy that runs: every switch that would end it is refused, says what to
/// do and changes nothing. The copy stopped, the same switch goes through at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_switch_ends_the_desk_on_screen_under_the_running_copy() {
    let rows = [(MAIN, ONE), (ONE, MAIN)].into_iter();
    let rows = rows.flat_map(|roles| doors().into_iter().map(move |door| (roles, door)));
    let tries = rows.map(|((leader, follower), (uri, body, live))| {
        Box::pin(async move {
            let what = format!("{uri} {body}, the leader is {leader}");
            let state = before_a_door(leader, follower, live).await;
            let shown = screen(&state).await;
            let written = std::fs::read(&state.cfg.read().unwrap().path).unwrap();
            let (status, refused) = post(&state, uri, body.clone()).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{what}: {refused}");
            let why = refused["error"].as_str().unwrap();
            assert!(why.contains("press Stop copying"), "{what}: {why}");
            assert!(shown.same_channel(&screen(&state).await), "{what}");
            let kept = std::fs::read(&state.cfg.read().unwrap().path).unwrap();
            assert_eq!(kept, written, "{what}: the settings were written");
            let runs = state.copy.lock().await.as_ref().unwrap().status().running;
            assert!(runs, "{what}: the copy was stopped");
            done(&state, "/api/copy/stop", json!({})).await;
            let (status, answer) = post(&state, uri, body).await;
            assert_eq!(status, StatusCode::OK, "{what}: {answer}");
            assert!(!shown.same_channel(&screen(&state).await), "{what}");
        })
    });
    a_few_at_once(tries).await;
}

/// A copy between two other accounts, and a copy that is over (its accounts were flattened) but still on the page: no
/// switch of the desk on screen waits for either.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_copy_the_screen_takes_no_part_in_holds_no_switch() {
    let rows = [(ONE, TWO), (MAIN, ONE)].into_iter();
    let rows = rows.flat_map(|roles| doors().into_iter().map(move |door| (roles, door)));
    let tries = rows.map(|((leader, follower), (uri, body, live))| {
        Box::pin(async move {
            let what = format!("{uri} {body}, the leader is {leader}");
            let state = before_a_door(leader, follower, live).await;
            if leader == MAIN {
                done(&state, "/api/copy/flatten-all", json!({})).await;
            }
            let runs = || async { state.copy.lock().await.as_ref().unwrap().status().running };
            assert_eq!(runs().await, leader != MAIN, "{what}");
            let shown = screen(&state).await;
            let (status, answer) = post(&state, uri, body).await;
            assert_eq!(status, StatusCode::OK, "{what}: {answer}");
            assert!(!shown.same_channel(&screen(&state).await), "{what}");
            assert_eq!(runs().await, leader != MAIN, "{what}");
        })
    });
    a_few_at_once(tries).await;
}
