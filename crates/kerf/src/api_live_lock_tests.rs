// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The mainnet lock opened and closed from the desk (`/api/live/unlock`, `/api/live/lock`), the
//! wallet step's preview of an address and the folder button. The unlock must do what a hand edit
//! of kerf.toml plus a restart used to do, in one call and without the restart, and must never
//! leave the file saying something else than the desk does.

use super::*;
use crate::core::{ChaseParams, UiTx};
use tokio::sync::broadcast::error::RecvError;
use tower::ServiceExt;

const ACCOUNT: &str = "0x00000000000000000000000000000000000000a1";
const OTHER: &str = "0x00000000000000000000000000000000000000b2";

static NEXT_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(8930);

fn temp_config(tag: &str) -> Config {
    let dir = std::env::temp_dir().join(format!(
        "kerf-lock-{tag}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let mut cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        ..Config::default()
    };
    cfg.save_account(Network::Mainnet, "Main", ACCOUNT).unwrap();
    cfg.save().unwrap();
    cfg
}

/// As `core::spawn` judges a LIVE request by the lock: a mainnet core comes up LIVE only when
/// the config it was started from has the lock open (an offline core never trades by itself).
fn spawn_by_the_lock(
    cfg: Config,
    network: Network,
    mode: ExecMode,
    ui: UiTx,
    ext: core::ExtLink,
) -> Result<CoreHandle, String> {
    let open = !network.is_mainnet() || cfg.allow_mainnet_live;
    let mut handle = crate::core::spawn_offline_as(cfg, network, mode, ui, ext)?;
    if mode == ExecMode::Live && open {
        handle.exec_mode = ExecMode::Live;
        handle.live_blockers.clear();
    }
    Ok(handle)
}

fn spawn_fails(
    _: Config,
    _: Network,
    _: ExecMode,
    _: UiTx,
    _: core::ExtLink,
) -> Result<CoreHandle, String> {
    Err("the agent key could not be read".into())
}

fn desk_with(
    cfg: Config,
    spawn: SpawnCore,
) -> (Shared, tokio::sync::broadcast::Receiver<Arc<str>>) {
    desk_of(cfg, spawn, false)
}

/// `markets`: the first core is the one with live-looking books (a task can start on it).
fn desk_of(
    cfg: Config,
    spawn: SpawnCore,
    markets: bool,
) -> (Shared, tokio::sync::broadcast::Receiver<Arc<str>>) {
    let ext = crate::ext_api::ExtRuntime::new(&cfg);
    let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
    let core = if markets {
        crate::core::spawn_offline(ext.link())
    } else {
        crate::core::spawn_offline_as(
            cfg.clone(),
            Network::Mainnet,
            ExecMode::Paper,
            ui.clone(),
            ext.link(),
        )
        .unwrap()
    };
    let port = NEXT_PORT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let feed = ui.subscribe();
    let mut state = AppState::new(
        cfg,
        core,
        ui,
        ext,
        format!("127.0.0.1:{port}").parse().unwrap(),
    );
    state.spawn_core = spawn;
    state.folder_opener = |dir| {
        OPENED
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(format!("folder:{}", dir.display()));
        Ok(())
    };
    (Arc::new(state), feed)
}

async fn post(state: &Shared, uri: &str, body: Value) -> (StatusCode, Value) {
    let request = Request::builder()
        .method("POST")
        .uri(uri)
        .header(HOST, format!("127.0.0.1:{}", state.addr.port()))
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

fn unlock_body(go_live: bool) -> Value {
    json!({ "confirm": "LIVE", "expect_network": "mainnet", "expect_account": ACCOUNT, "go_live": go_live })
}

fn lock_on_file(path: &std::path::Path) -> bool {
    Config::load(path).unwrap().allow_mainnet_live
}

/// The whole way a newcomer goes: the lock is closed, one confirmed call opens it in kerf.toml
/// and the desk is LIVE in the same process (the same shared state, a new core), then one call
/// closes it again and the desk is back in PAPER.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_lock_opens_from_the_desk_and_the_desk_goes_live_without_a_restart() {
    let cfg = temp_config("cycle");
    let path = cfg.path.clone();
    let (state, mut feed) = desk_with(cfg, spawn_by_the_lock);
    assert!(!lock_on_file(&path));

    // the old way in still refuses while the lock is closed: LIVE asked, PAPER given
    let (status, answer) = post(
        &state,
        "/api/session",
        json!({ "exec_mode": "live", "expect_network": "mainnet", "expect_account": ACCOUNT }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["data"]["exec_mode"], "paper", "{answer}");

    let (status, answer) = post(&state, "/api/live/unlock", unlock_body(true)).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let data = &answer["data"];
    assert_eq!(data["allow_mainnet_live"], true, "{answer}");
    assert_eq!(data["exec_mode"], "live", "{answer}");
    assert_eq!(data["mode"], "live", "{answer}");
    assert_eq!(data["network"], "mainnet", "{answer}");
    assert!(lock_on_file(&path), "kerf.toml still has the lock closed");
    assert!(state.cfg.read().unwrap().allow_mainnet_live);
    assert_eq!(state.core.read().await.exec_mode, ExecMode::Live);
    // the page hears it from the core itself
    let hello = next_hello(&mut feed, |h| h["allow_mainnet_live"] == true).await;
    assert_eq!(hello["network"], "mainnet");
    // nothing else of the file moved: the account is the one that was bound
    assert_eq!(
        Config::load(&path).unwrap().mainnet.account_address,
        ACCOUNT
    );
    // no temporary file is left next to it
    let stray: Vec<_> = std::fs::read_dir(path.parent().unwrap())
        .unwrap()
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_name().to_string_lossy().contains(".tmp"))
        .collect();
    assert!(stray.is_empty(), "{stray:?}");

    // one call back: PAPER, the lock closed on file and in the running desk
    let (status, answer) = post(&state, "/api/live/lock", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["data"]["allow_mainnet_live"], false, "{answer}");
    assert_eq!(answer["data"]["exec_mode"], "paper", "{answer}");
    assert!(!lock_on_file(&path));
    assert_eq!(state.core.read().await.exec_mode, ExecMode::Paper);
    // (hellos from before the unlock are still in the channel: the one meant names the lock)
    let hello = next_hello(&mut feed, |h| {
        h["allow_mainnet_live"] == false
            && h["live_blockers"]
                .as_array()
                .is_some_and(|list| list.iter().any(|b| b == crate::core::MAINNET_LOCKED))
    })
    .await;
    assert_eq!(hello["network"], "mainnet");
    // and LIVE asked the old way is PAPER again
    let (_, answer) = post(
        &state,
        "/api/session",
        json!({ "exec_mode": "live", "expect_network": "mainnet", "expect_account": ACCOUNT }),
    )
    .await;
    assert_eq!(answer["data"]["exec_mode"], "paper", "{answer}");
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

/// The Go live question names an account: a desk that trades another one by then stays in PAPER,
/// and the account the question named is the one that goes LIVE. A caller that names none is
/// refused: nobody goes LIVE without saying on which account.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn going_live_holds_the_account_the_question_named() {
    let cfg = temp_config("named");
    let path = cfg.path.clone();
    let (state, _feed) = desk_with(cfg, spawn_by_the_lock);
    let (status, answer) = post(&state, "/api/live/unlock", unlock_body(false)).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    for wrong in [json!(OTHER), json!("0x12"), json!(""), Value::Null] {
        let mut body = json!({ "exec_mode": "live", "expect_network": "mainnet" });
        if !wrong.is_null() {
            body["expect_account"] = wrong.clone();
        }
        let (status, answer) = post(&state, "/api/session", body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{wrong}: {answer}");
        let said = answer["error"].as_str().unwrap_or_default();
        assert!(said.starts_with("account mismatch:"), "{wrong}: {answer}");
        assert_eq!(
            state.core.read().await.exec_mode,
            ExecMode::Paper,
            "{wrong}"
        );
    }
    let (status, answer) = post(
        &state,
        "/api/session",
        json!({ "exec_mode": "live", "expect_network": "mainnet", "expect_account": ACCOUNT }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["data"]["exec_mode"], "live", "{answer}");
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

/// The account is looked at under the lock a switch takes, and not before it. The person answers
/// the question for one account; another switch has the core at that moment and moves the desk to
/// another account (`/api/accounts/select` does it under the same lock). The Go live that waited
/// behind it finds the other account and is refused: the desk stays in PAPER.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_account_switched_while_go_live_waited_is_not_taken_live() {
    let cfg = temp_config("raced");
    let path = cfg.path.clone();
    let (state, _feed) = desk_with(cfg, spawn_by_the_lock);
    let (status, answer) = post(&state, "/api/live/unlock", unlock_body(false)).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let other_switch = state.core.write().await;
    let page = state.clone();
    let asked = tokio::spawn(async move {
        let body =
            json!({ "exec_mode": "live", "expect_network": "mainnet", "expect_account": ACCOUNT });
        post(&page, "/api/session", body).await
    });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(
        !asked.is_finished(),
        "the Go live waits for the switch before it"
    );
    {
        let mut cfg = state.cfg.write().unwrap();
        cfg.save_account(Network::Mainnet, "Second", OTHER).unwrap();
        cfg.select_account(Network::Mainnet, OTHER).unwrap();
    }
    assert_eq!(
        state
            .cfg
            .read()
            .unwrap()
            .account_address(Network::Mainnet)
            .map(|a| a.to_hex()),
        Some(OTHER.to_string()),
        "the desk trades the other account now"
    );
    drop(other_switch);
    let (status, answer) = asked.await.unwrap();
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
    let said = answer["error"].as_str().unwrap_or_default();
    assert!(
        said.starts_with("account mismatch: this page shows"),
        "{answer}"
    );
    assert_eq!(state.core.read().await.exec_mode, ExecMode::Paper);
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

/// Opening the lock without going LIVE keeps the running core: only its list of blockers and
/// its hello change, and the file. Closing it on a PAPER desk is the same the other way.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_lock_alone_changes_under_the_running_core() {
    let cfg = temp_config("alone");
    let path = cfg.path.clone();
    let (state, mut feed) = desk_with(cfg, spawn_fails);
    // the core says what a real one says of a locked mainnet desk
    let (status, answer) = post(&state, "/api/live/lock", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let blockers = answer["data"]["live_blockers"].as_array().unwrap().clone();
    assert!(
        blockers.iter().any(|b| b == crate::core::MAINNET_LOCKED),
        "{answer}"
    );
    assert_eq!(answer["data"]["live_ready"], false);

    // `spawn_fails` would refuse any new core: the unlock without go_live needs none
    let (status, answer) = post(&state, "/api/live/unlock", unlock_body(false)).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["data"]["allow_mainnet_live"], true);
    assert_eq!(answer["data"]["exec_mode"], "paper");
    assert!(
        !answer["data"]["live_blockers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b == crate::core::MAINNET_LOCKED),
        "{answer}"
    );
    assert!(lock_on_file(&path));
    let hello = next_hello(&mut feed, |h| h["allow_mainnet_live"] == true).await;
    assert!(!hello["live_blockers"]
        .as_array()
        .unwrap()
        .iter()
        .any(|b| b == crate::core::MAINNET_LOCKED));
    // the handle the next switch reads agrees with the core
    assert!(!state
        .core
        .read()
        .await
        .live_blockers
        .iter()
        .any(|b| b == crate::core::MAINNET_LOCKED));
    // twice is the same as once
    let (status, again) = post(&state, "/api/live/unlock", unlock_body(false)).await;
    assert_eq!(status, StatusCode::OK, "{again}");
    assert_eq!(again["data"]["allow_mainnet_live"], true);
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

/// A new core that cannot start: the lock goes back as it was, in kerf.toml byte for byte, and
/// the old core is still the desk's.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failed_switch_to_live_puts_the_lock_back() {
    let cfg = temp_config("fail");
    let path = cfg.path.clone();
    let toml = std::fs::read(&path).unwrap();
    let (state, _feed) = desk_with(cfg, spawn_fails);
    let (status, answer) = post(&state, "/api/live/unlock", unlock_body(true)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
    assert!(
        answer["error"]
            .as_str()
            .unwrap_or_default()
            .contains("agent key"),
        "{answer}"
    );
    assert!(
        std::fs::read(&path).unwrap() == toml,
        "kerf.toml was left with the lock open"
    );
    assert!(!state.cfg.read().unwrap().allow_mainnet_live);
    assert_eq!(state.core.read().await.exec_mode, ExecMode::Paper);
    // the old core still answers
    let active = state
        .core
        .read()
        .await
        .request(ApiRequest::ActiveCount)
        .await;
    assert!(active.is_ok(), "{active:?}");
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

/// Every way the confirmation can be wrong leaves the file alone and says why in words.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unlock_that_is_not_confirmed_changes_nothing() {
    let cfg = temp_config("refuse");
    let path = cfg.path.clone();
    let toml = std::fs::read(&path).unwrap();
    let (state, _feed) = desk_with(cfg, spawn_by_the_lock);
    let cases = [
        (
            json!({ "confirm": "live", "expect_network": "mainnet", "expect_account": ACCOUNT, "go_live": true }),
            "type LIVE to confirm",
        ),
        (
            json!({ "expect_network": "mainnet", "expect_account": ACCOUNT, "go_live": true }),
            "type LIVE to confirm",
        ),
        (
            json!({ "confirm": "LIVE", "expect_network": "testnet", "expect_account": ACCOUNT, "go_live": true }),
            "network mismatch:",
        ),
        (
            json!({ "confirm": "LIVE", "expect_account": ACCOUNT, "go_live": true }),
            "network mismatch:",
        ),
        (
            json!({ "confirm": "LIVE", "expect_network": "mainnet", "expect_account": OTHER, "go_live": true }),
            "account mismatch: this page shows",
        ),
        (
            json!({ "confirm": "LIVE", "expect_network": "mainnet", "go_live": true }),
            "account mismatch: the page did not say",
        ),
        (
            json!({ "confirm": "LIVE", "expect_network": "mainnet", "expect_account": "0x12", "go_live": false }),
            "account mismatch: the page did not say",
        ),
    ];
    for (body, begins) in cases {
        let (status, answer) = post(&state, "/api/live/unlock", body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}: {answer}");
        let error = answer["error"].as_str().unwrap_or_default();
        assert!(error.starts_with(begins), "{body}: {error}");
        assert!(
            std::fs::read(&path).unwrap() == toml,
            "{body}: a refused unlock wrote kerf.toml"
        );
        assert!(!state.cfg.read().unwrap().allow_mainnet_live);
    }
    // a mixed-case address is the same account
    let mut body = unlock_body(false);
    body["expect_account"] = json!(ACCOUNT.to_uppercase().replace("0X", "0x"));
    let (status, answer) = post(&state, "/api/live/unlock", body).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

/// The lock belongs to mainnet and to an account: a testnet desk and a desk without an account
/// are told so, and nothing is written.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_lock_is_opened_on_mainnet_for_a_bound_account_only() {
    // no account
    let dir = std::env::temp_dir().join(format!("kerf-lock-none-{}", hl_core::random_hex(4)));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        ..Config::default()
    };
    let (state, _feed) = desk_with(cfg, spawn_by_the_lock);
    let (status, answer) = post(&state, "/api/live/unlock", unlock_body(true)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
    assert!(
        answer["error"]
            .as_str()
            .unwrap_or_default()
            .starts_with("no account is set"),
        "{answer}"
    );
    assert!(!dir.join(crate::config::DEFAULT_CONFIG_FILE).exists());
    let _ = std::fs::remove_dir_all(&dir);

    // testnet
    let cfg = temp_config("testnet");
    let path = cfg.path.clone();
    let (state, _feed) = desk_with(cfg, spawn_by_the_lock);
    let (status, answer) = post(&state, "/api/session", json!({ "network": "testnet" })).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let mut body = unlock_body(true);
    body["expect_network"] = json!("testnet");
    let (status, answer) = post(&state, "/api/live/unlock", body).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
    assert!(
        answer["error"]
            .as_str()
            .unwrap_or_default()
            .starts_with("the mainnet lock is only unlocked on mainnet"),
        "{answer}"
    );
    assert!(!lock_on_file(&path));
    // closing it from testnet is allowed (it is closed already: nothing changes, nothing breaks)
    let (status, answer) = post(&state, "/api/live/lock", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["data"]["network"], "testnet");
    assert!(
        !answer["data"]["live_blockers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b == crate::core::MAINNET_LOCKED),
        "the mainnet lock stands in a testnet desk's way: {answer}"
    );
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

/// Going LIVE replaces the core, and leaving LIVE does too: with a task running both are
/// refused before anything is written. Opening the lock alone does not touch the engines.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn running_engines_refuse_the_switch_and_keep_the_file() {
    let cfg = temp_config("busy");
    let path = cfg.path.clone();
    let (state, _feed) = desk_of(cfg, spawn_by_the_lock, true);
    let toml = std::fs::read(&path).unwrap();
    let chase: ChaseParams =
        serde_json::from_value(json!({ "coin": "xyz:SOAK1", "is_buy": true, "usd": 200 })).unwrap();
    state
        .core
        .read()
        .await
        .request(ApiRequest::ChaseStart(chase))
        .await
        .unwrap();
    let (status, answer) = post(&state, "/api/live/unlock", unlock_body(true)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
    let error = answer["error"].as_str().unwrap_or_default();
    assert!(
        error.starts_with(STOP_ENGINES_FIRST) && error.contains("1 Smart Maker task"),
        "{error}"
    );
    assert!(std::fs::read(&path).unwrap() == toml);
    // the lock alone: allowed, the task keeps running
    let (status, answer) = post(&state, "/api/live/unlock", unlock_body(false)).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let active = state
        .core
        .read()
        .await
        .request(ApiRequest::ActiveCount)
        .await
        .unwrap();
    assert_eq!(active["active"], 1, "{active}");
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

/// (audit of 1.3.0, part 2) A script strategy goes on by itself: the desk does not change its mode or account under
/// one, and the refusal says which one to stop and where.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_running_strategy_refuses_the_switch_and_says_what_to_stop() {
    let cfg = temp_config("strategy");
    let path = cfg.path.clone();
    let (state, _feed) = desk_of(cfg, spawn_by_the_lock, true);
    let toml = std::fs::read(&path).unwrap();
    crate::script_runner::list_running(&state.strategies, "night grid", "xyz:SOAK1").await;
    let account = json!({ "address": format!("0x{}", "ab".repeat(20)) });
    for (route, body) in [
        ("/api/live/unlock", unlock_body(true)),
        ("/api/accounts/select", account),
    ] {
        let (status, answer) = post(&state, route, body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{route}: {answer}");
        let error = answer["error"].as_str().unwrap_or_default();
        for word in [
            STOP_ENGINES_FIRST,
            "strategy 1",
            "night grid",
            "xyz:SOAK1",
            "Stop on the Script page",
        ] {
            assert!(error.contains(word), "{route}: {word} in {error}");
        }
    }
    assert!(std::fs::read(&path).unwrap() == toml);
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

/// A config written by a newer KERF is never written over: the unlock says so and the desk
/// stays as it was.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_newer_config_is_not_written_over() {
    let mut cfg = temp_config("newer");
    let path = cfg.path.clone();
    let toml = std::fs::read(&path).unwrap();
    cfg.newer_schema = Some(crate::schema::CONFIG + 1);
    let (state, _feed) = desk_with(cfg, spawn_by_the_lock);
    let (status, answer) = post(&state, "/api/live/unlock", unlock_body(true)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
    assert!(
        answer["error"]
            .as_str()
            .unwrap_or_default()
            .contains("written by a newer KERF"),
        "{answer}"
    );
    assert!(std::fs::read(&path).unwrap() == toml);
    assert!(!state.cfg.read().unwrap().allow_mainnet_live);
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

/// The lock is the desk's own page's business: the automation API has no such route, and a
/// request without the page's session is turned away before the handler.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_the_desks_own_page_reaches_the_lock() {
    let cfg = temp_config("gate");
    let path = cfg.path.clone();
    let (state, _feed) = desk_with(cfg, spawn_by_the_lock);
    for uri in ["/api/live/unlock", "/api/live/lock"] {
        let request = Request::builder()
            .method("POST")
            .uri(uri)
            .header(HOST, format!("127.0.0.1:{}", state.addr.port()))
            .header(CONTENT_TYPE, "application/json")
            .body(Body::from(unlock_body(true).to_string()))
            .unwrap();
        let response = router(state.clone()).oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{uri}");
    }
    assert!(!lock_on_file(&path));
    // nothing under the automation API's prefix answers to these names
    for uri in ["/api/ext/v1/live/unlock", "/api/ext/v1/live/lock"] {
        let request = Request::builder()
            .method("POST")
            .uri(uri)
            .header(HOST, format!("127.0.0.1:{}", state.addr.port()))
            .header(COOKIE, state.session.cookie_header())
            .header(CONTENT_TYPE, "application/json")
            .body(Body::from(unlock_body(true).to_string()))
            .unwrap();
        let response = router(state.clone()).oneshot(request).await.unwrap();
        assert_ne!(response.status(), StatusCode::OK, "{uri}");
    }
    assert!(!lock_on_file(&path));
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

/// The wallet step asks about an address before saving it; the folder button shows where
/// kerf.toml lives.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_address_is_previewed_and_the_config_folder_opens() {
    let cfg = temp_config("preview");
    let path = cfg.path.clone();
    let (state, _feed) = desk_with(cfg, spawn_by_the_lock);
    for bad in [
        "",
        "0x12",
        "not an address",
        "0xZZ00000000000000000000000000000000000000",
    ] {
        let (status, answer) =
            post(&state, "/api/accounts/preview", json!({ "address": bad })).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}: {answer}");
        assert!(
            answer["error"]
                .as_str()
                .unwrap_or_default()
                .ends_with("is not an account address (0x followed by 40 hex digits)"),
            "{answer}"
        );
    }
    // offline nothing is read: the answer has its shape, the saved name, and no made-up balance
    let (status, answer) = post(
        &state,
        "/api/accounts/preview",
        json!({ "address": format!("  {}  ", ACCOUNT.to_uppercase().replace("0X", "0x")) }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let data = &answer["data"];
    assert_eq!(data["address"], ACCOUNT);
    assert_eq!(data["network"], "mainnet");
    assert_eq!(data["saved"], true);
    assert_eq!(data["name"], "Main");
    assert_eq!(data["active"], true);
    assert_eq!(data["role"]["kind"], "unknown");
    assert_eq!(data["balance"], Value::Null);
    let (_, other) = post(&state, "/api/accounts/preview", json!({ "address": OTHER })).await;
    assert_eq!(other["data"]["saved"], false);
    assert_eq!(other["data"]["name"], Value::Null);
    assert_eq!(other["data"]["active"], false);

    let (status, answer) = post(&state, "/api/config/open-folder", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let shown = answer["data"]["path"].as_str().unwrap().to_string();
    let dir = std::fs::canonicalize(path.parent().unwrap()).unwrap();
    assert_eq!(shown, dir.display().to_string());
    assert!(OPENED
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .iter()
        .any(|opened| opened == &format!("folder:{shown}")));
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

/// A desk started with `C:\WINDOWS\system32` as its working directory and its executable in a
/// program folder, with no config anywhere near: it once failed at the first save with "Access is
/// denied". Now the per-user folder is made and takes the settings. The wallet saved the way the
/// page saves it and the LIVE lock opened and closed again both land there, and nothing is
/// written to the working directory or to the program folder.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_desk_started_in_a_system_folder_keeps_its_files_in_the_user_folder() {
    use crate::places::{choose, prepare, write_probe, Places, Source};
    let base = std::env::temp_dir().join(format!(
        "kerf-system32-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    let (windows, programs) = (base.join("Windows"), base.join("Program Files"));
    let (cwd, exe) = (windows.join("System32"), programs.join("KERF"));
    let user = base.join("AppData").join("Roaming").join("kerf");
    std::fs::create_dir_all(&cwd).unwrap();
    std::fs::create_dir_all(&exe).unwrap();
    let places = Places {
        cwd: Some(cwd.clone()),
        exe_dir: Some(exe.clone()),
        user_dir: Some(user.clone()),
        system_roots: vec![windows, programs],
        ..Places::default()
    };
    let chosen = choose(&places, &write_probe);
    assert_eq!(chosen.source, Source::UserDir);
    assert_eq!(chosen.path, user.join(crate::config::DEFAULT_CONFIG_FILE));
    assert!(
        !user.exists(),
        "the folder is made by the start, not by the choice"
    );
    let lines = prepare(&chosen);
    assert!(lines.is_empty(), "{lines:?}");
    assert!(user.is_dir());

    // what a desk does with that path: load (nothing there yet: the defaults), then the page saves
    let (cfg, note) = Config::load_for_desk(&chosen.path).unwrap();
    assert!(note.is_none());
    let (state, _feed) = desk_with(cfg, spawn_by_the_lock);
    let (status, answer) = post(
        &state,
        "/api/onboarding/account",
        json!({ "address": ACCOUNT }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(
        Config::load(&chosen.path).unwrap().mainnet.account_address,
        ACCOUNT,
        "the wallet is not in the user folder's kerf.toml"
    );
    let (status, answer) = post(&state, "/api/live/unlock", unlock_body(false)).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert!(lock_on_file(&chosen.path));
    let (status, answer) = post(&state, "/api/live/lock", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert!(!lock_on_file(&chosen.path));
    // the other files of the desk are next to it as well
    let (status, answer) = post(
        &state,
        "/api/prefs",
        json!({ "section": "hotkeys", "value": { "v": 1, "buy_market": "Shift+B" } }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert!(user.join(crate::prefs::PREFS_FILE).exists());

    // nothing was written where the desk was started or installed
    for folder in [&cwd, &exe] {
        let left: Vec<_> = std::fs::read_dir(folder).unwrap().collect();
        assert!(left.is_empty(), "{}: {left:?}", folder.display());
    }
    let _ = std::fs::remove_dir_all(&base);
}

/// A second start that finds the port taken asks `/api/health`: it must say whether the desk is
/// quitting, so that the newcomer waits for the port instead of reporting a conflict.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn health_says_whether_the_desk_is_quitting() {
    let cfg = temp_config("health");
    let path = cfg.path.clone();
    let (state, _feed) = desk_with(cfg, spawn_by_the_lock);
    let ask = || async {
        let request = Request::builder()
            .uri("/api/health")
            .header(HOST, format!("127.0.0.1:{}", state.addr.port()))
            .body(Body::empty())
            .unwrap();
        let response = router(state.clone()).oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 16)
            .await
            .unwrap();
        serde_json::from_slice::<Value>(&bytes).unwrap()
    };
    let running = ask().await;
    assert_eq!(running["app"], "kerf");
    assert_eq!(running["stopping"], false, "{running}");
    state
        .stopping
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let quitting = ask().await;
    assert_eq!(quitting["stopping"], true, "{quitting}");
    assert_eq!(
        crate::listen::holder_from_response(&quitting.to_string()),
        crate::listen::Holder::Desk {
            version: Some(env!("CARGO_PKG_VERSION").into()),
            stopping: true
        }
    );
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}
