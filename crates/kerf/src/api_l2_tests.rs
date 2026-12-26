// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use crate::l2testdata::{make, scratch};
use tower::ServiceExt;

static OPENED: Mutex<Vec<std::path::PathBuf>> = Mutex::new(Vec::new());
/// The replays of the tests share the desk's limit on running ones: the tests take turns.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn desk(dir: &std::path::Path, port: u16) -> Shared {
    let cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        ..Config::default()
    };
    let ext = crate::ext_api::ExtRuntime::new(&cfg);
    let core = crate::core::spawn_offline(ext.link());
    let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
    let mut state = AppState::new(
        cfg,
        core,
        ui,
        ext,
        format!("127.0.0.1:{port}").parse().unwrap(),
    );
    state.folder_opener = |dir| {
        OPENED.lock().unwrap().push(dir.to_path_buf());
        Ok(())
    };
    Arc::new(state)
}

async fn call(state: &Shared, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .header(HOST, state.addr.to_string())
        .header(COOKIE, state.session.cookie_header())
        .header(CONTENT_TYPE, "application/json")
        .body(Body::from(body.map(|b| b.to_string()).unwrap_or_default()))
        .unwrap();
    let response = router(state.clone()).oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 16 << 20)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

/// A replay finished: polled until it is done (or the time is up).
async fn finished(state: &Shared, id: u64) -> Value {
    for _ in 0..600 {
        let (status, view) = call(state, "GET", &format!("/api/l2/replay?id={id}"), None).await;
        assert_eq!(status, StatusCode::OK, "{view}");
        if view["data"]["state"] != "running" {
            return view["data"].clone();
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the replay did not finish");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_folder_the_recordings_and_the_refusals_of_an_offline_desk() {
    let _turn = SERIAL.lock().await;
    let dir = scratch("api-folder");
    let state = desk(&dir, 8821);
    let (status, answer) = call(&state, "GET", "/api/l2/status", None).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["data"]["on"], false);
    assert_eq!(answer["data"]["dropped"], 0);

    // an empty folder: its caps are said
    let (_, answer) = call(&state, "GET", "/api/l2/recordings", None).await;
    let data = &answer["data"];
    assert_eq!(data["recordings"].as_array().unwrap().len(), 0);
    assert!(
        data["dir"].as_str().unwrap().ends_with("recordings"),
        "{data}"
    );
    assert_eq!(data["max_minutes"], 240);
    assert_eq!(data["default_minutes"], 30);
    assert_eq!(data["folder_cap_bytes"], l2rec::MAX_FOLDER_BYTES);
    assert_eq!(data["max_recording_bytes"], l2rec::MAX_RECORDING_BYTES);
    assert_eq!(data["status"]["on"], false);

    // a desk with no market data cannot record, and says so
    let (status, refused) = call(
        &state,
        "POST",
        "/api/l2/record/start",
        Some(json!({ "coin": "BTC", "minutes": 5 })),
    )
    .await;
    assert_ne!(status, StatusCode::OK, "{refused}");
    assert!(
        refused["error"]
            .as_str()
            .unwrap()
            .contains("no market data"),
        "{refused}"
    );
    // stopping what does not run is harmless
    let (status, answer) = call(&state, "POST", "/api/l2/record/stop", Some(json!({}))).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["data"]["on"], false);

    // a recording in the folder is listed with what it holds
    let folder = dir.join(l2rec::SUBDIR);
    std::fs::create_dir_all(&folder).unwrap();
    let file = folder.join("BTC-mainnet-20231114-221320.kl2");
    make(&file, 1, 60, true);
    std::fs::write(folder.join("junk.kl2"), b"not a recording").unwrap();
    let (_, answer) = call(&state, "GET", "/api/l2/recordings", None).await;
    let listed = answer["data"]["recordings"].as_array().unwrap();
    assert_eq!(listed.len(), 2);
    let good = listed.iter().find(|r| r["market"] == "BTC").unwrap();
    assert_eq!(good["complete"], true);
    assert_eq!(good["active"], false);
    assert!(
        good["books"].as_u64().unwrap() > 100 && good["duration_ms"].as_u64().unwrap() >= 55_000
    );
    let junk = listed.iter().find(|r| r["name"] == "junk.kl2").unwrap();
    assert_eq!(junk["complete"], false);
    assert!(junk["problem"]
        .as_str()
        .unwrap()
        .contains("not a KERF L2 recording"));
    assert!(answer["data"]["folder_bytes"].as_u64().unwrap() > 0);

    // the folder opens in the file manager
    let (status, opened) = call(&state, "POST", "/api/l2/open-folder", Some(json!({}))).await;
    assert_eq!(status, StatusCode::OK, "{opened}");
    assert!(opened["data"]["path"]
        .as_str()
        .unwrap()
        .ends_with("recordings"));
    assert!(!OPENED.lock().unwrap().is_empty());

    // delete: by a name of the folder only
    for bad in ["../x.kl2", "nothing.kl2", "BTC.txt"] {
        let (status, refused) = call(
            &state,
            "POST",
            "/api/l2/recordings/delete",
            Some(json!({ "name": bad })),
        )
        .await;
        assert_ne!(status, StatusCode::OK, "{bad}: {refused}");
    }
    let (status, after) = call(
        &state,
        "POST",
        "/api/l2/recordings/delete",
        Some(json!({ "name": "junk.kl2" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{after}");
    assert_eq!(after["data"]["recordings"].as_array().unwrap().len(), 1);
    assert!(file.exists() && !folder.join("junk.kl2").exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_replay_runs_reports_its_progress_and_hands_over_its_results() {
    let _turn = SERIAL.lock().await;
    let dir = scratch("api-replay");
    let state = desk(&dir, 8822);
    let folder = dir.join(l2rec::SUBDIR);
    std::fs::create_dir_all(&folder).unwrap();
    make(&folder.join("a.kl2"), 3, 300, true);

    // what cannot run is refused before it starts
    for (body, expect) in [
        (json!({ "name": "nothing.kl2" }), "no recording"),
        (json!({ "name": "../a.kl2" }), "not the name of a recording"),
        (
            json!({ "name": "a.kl2", "params": { "size_usd": 1 } }),
            "$10",
        ),
        (
            json!({ "name": "a.kl2", "params": { "strategy": "magic" } }),
            "not a replay request",
        ),
        (json!({}), "not a replay request"),
    ] {
        let (status, refused) =
            call(&state, "POST", "/api/l2/replay/start", Some(body.clone())).await;
        assert_ne!(status, StatusCode::OK, "{body}: {refused}");
        assert!(
            refused["error"].as_str().unwrap().contains(expect),
            "{body}: {refused}"
        );
    }
    let (status, missing) = call(&state, "GET", "/api/l2/replay?id=99999", None).await;
    assert_ne!(status, StatusCode::OK);
    assert!(missing["error"].as_str().unwrap().contains("no replay"));

    // one run with the settings of the form
    let (status, started) = call(
        &state,
        "POST",
        "/api/l2/replay/start",
        Some(json!({ "name": "a.kl2", "params": {
            "strategy": "smart_maker", "side": "both", "size_usd": 200, "offset_ticks": 0,
            "anti_snipe": true, "latency_ms": 50, "cancel_model": "proportional", "tier": "standard"
        }})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{started}");
    let id = started["data"]["id"].as_u64().unwrap();
    let done = finished(&state, id).await;
    assert_eq!(done["state"], "done", "{done}");
    assert_eq!(done["progress"], 1.0);
    let results = done["results"].as_array().unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0]["source"]["market"], "BTC");
    assert_eq!(results[0]["report"]["params"]["latency_ms"], 50);
    assert!(
        results[0]["report"]["fills_total"].as_u64().unwrap() > 0,
        "{}",
        results[0]["report"]["orders"]
    );
    assert!(results[0]["report"]["curve"].as_array().unwrap().len() >= 2);

    // the same tape at 0, 50 and 200 ms
    let (_, started) = call(
        &state,
        "POST",
        "/api/l2/replay/start",
        Some(json!({ "name": "a.kl2", "compare_latency": true, "params": { "side": "both", "size_usd": 200 } })),
    )
    .await;
    let compared = finished(&state, started["data"]["id"].as_u64().unwrap()).await;
    let latencies: Vec<u64> = compared["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["report"]["params"]["latency_ms"].as_u64().unwrap())
        .collect();
    assert_eq!(latencies, [0, 50, 200]);
    assert_eq!(compared["latencies"], json!([0, 50, 200]));

    // a replay can be cancelled while it runs
    make(&folder.join("long.kl2"), 5, 1_800, true);
    let (_, started) = call(
        &state,
        "POST",
        "/api/l2/replay/start",
        Some(json!({ "name": "long.kl2", "params": { "side": "both" } })),
    )
    .await;
    let id = started["data"]["id"].as_u64().unwrap();
    let (status, view) = call(
        &state,
        "POST",
        "/api/l2/replay/cancel",
        Some(json!({ "id": id })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{view}");
    let ended = finished(&state, id).await;
    assert_eq!(ended["state"], "cancelled", "{ended}");
    assert_eq!(ended["results"].as_array().unwrap().len(), 0);
    let (status, _) = call(
        &state,
        "POST",
        "/api/l2/replay/cancel",
        Some(json!({ "id": 99999 })),
    )
    .await;
    assert_ne!(status, StatusCode::OK);
    let _ = std::fs::remove_dir_all(&dir);
}

/// More replays than the desk runs at once are refused in words, and finish without harm.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_a_few_replays_run_at_once() {
    let _turn = SERIAL.lock().await;
    let dir = scratch("api-many");
    let state = desk(&dir, 8823);
    let folder = dir.join(l2rec::SUBDIR);
    std::fs::create_dir_all(&folder).unwrap();
    make(&folder.join("long.kl2"), 6, 1_800, true);
    let mut ids = Vec::new();
    let mut refused = 0;
    for _ in 0..4 {
        let (status, answer) = call(
            &state,
            "POST",
            "/api/l2/replay/start",
            Some(json!({ "name": "long.kl2", "params": { "side": "both" } })),
        )
        .await;
        if status == StatusCode::OK {
            ids.push(answer["data"]["id"].as_u64().unwrap());
        } else {
            refused += 1;
            assert!(
                answer["error"]
                    .as_str()
                    .unwrap()
                    .contains("replays are running"),
                "{answer}"
            );
        }
    }
    assert!(refused >= 1 && !ids.is_empty());
    for id in ids {
        call(
            &state,
            "POST",
            "/api/l2/replay/cancel",
            Some(json!({ "id": id })),
        )
        .await;
        let ended = finished(&state, id).await;
        assert!(
            ended["state"] == "cancelled" || ended["state"] == "done",
            "{ended}"
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
}
