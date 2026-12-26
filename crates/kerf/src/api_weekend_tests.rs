// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The HIP-3 Guard's weekend schedule through the desk's own HTTP API, on an offline core that
//! ticks on the real clock: what each request answers and refuses, what kerf.toml holds before,
//! during and after the window, and a restart in the middle of it. Every window is laid around
//! the time of the run (a day or two to either side), so the tests hold on any day of the week.

use super::*;
use crate::config::DEFAULT_CONFIG_FILE;
use hl_engines::hip3_guard::{GuardProfile, WeekTime, WeekendMode};
use std::path::{Path, PathBuf};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const DAY: u64 = 86_400_000;

/// The user's own thresholds: no profile has them.
const OWN: &str = "[guard]\noracle_warn_pct = 0.7\noracle_trip_pct = 1.4\ndepth_window_pct = 0.4\nrecover_ms = 15000\n";

struct Desk {
    state: Shared,
    addr: SocketAddr,
    cookie: String,
    dir: PathBuf,
}

impl Desk {
    fn path(&self) -> PathBuf {
        self.dir.join(DEFAULT_CONFIG_FILE)
    }

    fn file(&self) -> String {
        std::fs::read_to_string(self.path()).unwrap()
    }

    /// A raw HTTP/1.1 POST with the session cookie: the status and the parsed answer.
    async fn post(&self, path: &str, body: &str) -> (u16, Value) {
        let mut stream = tokio::net::TcpStream::connect(self.addr).await.unwrap();
        let request = format!(
            "POST {path} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nCookie: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            self.addr,
            self.cookie,
            body.len()
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = Vec::new();
        let _ = tokio::time::timeout(
            crate::test_timing::fuse_secs(10),
            stream.read_to_end(&mut response),
        )
        .await;
        let text = String::from_utf8_lossy(&response).to_string();
        let status = text
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let body = text.split_once("\r\n\r\n").map_or("", |(_, b)| b);
        (status, serde_json::from_str(body).unwrap_or(Value::Null))
    }

    /// The next state frame of the desk that `accept` likes.
    async fn frame(&self, accept: impl Fn(&Value) -> bool) -> Value {
        let mut feed = self.state.ui.subscribe();
        let wait = async {
            loop {
                match feed.recv().await {
                    Ok(text) => {
                        let frame: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                        if frame["t"] == "state" && accept(&frame) {
                            return frame;
                        }
                    }
                    Err(RecvError::Lagged(_)) => {}
                    Err(RecvError::Closed) => panic!("the browser channel closed"),
                }
            }
        };
        tokio::time::timeout(crate::test_timing::fuse_secs(10), wait)
            .await
            .expect("no such state frame within 10 s")
    }

    /// Starts a core on what kerf.toml holds now, in place of the one running (a restart).
    async fn restart(&self) {
        let cfg = Config::load(&self.path()).unwrap();
        *self.state.cfg.write().unwrap() = cfg.clone();
        let fresh = crate::core::spawn_offline_as(
            cfg,
            Network::Mainnet,
            ExecMode::Paper,
            self.state.ui.clone(),
            self.state.ext.link(),
        )
        .unwrap();
        let mut old = std::mem::replace(&mut *self.state.core.write().await, fresh);
        old.shutdown().await;
    }

    async fn close(self) {
        self.state.core.write().await.shutdown().await;
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// A desk on kerf.toml with `text` in it, serving its API on a free port.
async fn desk(name: &str, text: &str) -> Desk {
    let dir = std::env::temp_dir().join(format!(
        "kerf-weekend-{name}-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(DEFAULT_CONFIG_FILE), text).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let cfg = Config::load(&dir.join(DEFAULT_CONFIG_FILE)).unwrap();
    let state = offline_state(cfg, addr);
    let cookie = state.session.cookie_header();
    let desk = Desk {
        state: state.clone(),
        addr,
        cookie,
        dir,
    };
    // offline_state's own core runs on the defaults: this one runs on the file
    desk.restart().await;
    tokio::spawn(async move { axum::serve(listener, router(state)).await });
    desk
}

/// `"Sat 14:30"` for the minute the run is in, moved by `shift_ms`.
fn week_time(shift_ms: i64) -> String {
    WeekTime::at(now_ms().saturating_add_signed(shift_ms)).to_string()
}

/// Weekend lines of the execution log in a state frame, oldest first: `detail -> result`.
fn weekend_rows(frame: &Value) -> Vec<String> {
    let mut rows: Vec<String> = frame["exec_log"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| row["kind"] == "weekend")
        .map(|row| {
            format!(
                "{} -> {}",
                row["detail"].as_str().unwrap_or(""),
                row["result"].as_str().unwrap_or("")
            )
        })
        .collect();
    rows.reverse();
    rows
}

fn guard_in(file: &Path) -> GuardConfig {
    Config::load(file).unwrap().guard
}

/// The weekend request: AUTO with a window around now puts WEEKEND STRICT in force at once and
/// saves the mode and the window next to the user's own thresholds; nonsense, an empty window and
/// an empty request are refused with the reason and change nothing; a window moved away from now
/// gives the user's settings back at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn weekend_request_saves_mode_and_window() {
    let desk = desk("request", OWN).await;
    let (start, end) = (week_time(-2 * DAY as i64), week_time(2 * DAY as i64));
    let (status, answer) = desk
        .post(
            "/api/guard/weekend",
            &format!(r#"{{"mode":"auto","start":"{start}","end":"{end}"}}"#),
        )
        .await;
    assert_eq!(status, 200, "{answer}");
    let data = &answer["data"];
    assert_eq!(
        data["config"]["oracle_trip_pct"], 0.6,
        "WEEKEND STRICT in force"
    );
    assert_eq!(
        data["settings"]["oracle_trip_pct"], 1.4,
        "the user's own kept"
    );
    assert_eq!(data["weekend"]["strict"], true);
    let next = data["weekend"]["next_change_ms"].as_u64().unwrap();
    let later = now_ms() + 2 * DAY;
    assert!(
        next <= later && later - next < 3 * 60_000,
        "{next} against {later}"
    );
    let file = desk.file();
    for line in [
        "weekend_mode = \"auto\"".to_string(),
        format!("weekend_start = \"{start}\""),
        format!("weekend_end = \"{end}\""),
        "oracle_trip_pct = 1.4".to_string(),
    ] {
        assert!(file.contains(&line), "{line} in:\n{file}");
    }
    assert!(!file.contains("oracle_trip_pct = 0.6"), "{file}");
    let frame = desk.frame(|f| !weekend_rows(f).is_empty()).await;
    assert_eq!(
        weekend_rows(&frame),
        [format!(
            "weekend AUTO on: WEEKEND STRICT every week from {start} to {end} UTC -> in force now, until {end} UTC"
        )]
    );
    assert_eq!(frame["guard"]["profile"], "weekend_strict");
    assert_eq!(frame["guard"]["weekend"]["weekday"]["oracle_trip_pct"], 1.4);

    // Refused, and nothing changes: not on the guard, not in the file.
    let empty = format!(r#"{{"end":"{start}"}}"#);
    let refused = [
        (r#"{"start":"Fri 25:00"}"#, "weekend window start: \"Fri 25:00\" is not a weekday and a UTC time: write it like \"Fri 20:45\""),
        (empty.as_str(), "the weekend window is empty"),
        ("{}", "nothing to change: send mode (off, on, auto), start or end"),
    ];
    for (body, reason) in refused {
        let (status, answer) = desk.post("/api/guard/weekend", body).await;
        assert_eq!(status, 400, "{body}: {answer}");
        assert!(
            answer["error"].as_str().unwrap_or("").contains(reason),
            "{body}: {answer}"
        );
        assert_eq!(desk.file(), file, "{body}");
    }
    for body in [
        r#"{"mode":"weekends"}"#,
        r#"{"mode":"off","stat":"Fri 10:00"}"#,
    ] {
        let (status, _) = desk.post("/api/guard/weekend", body).await;
        assert!((400..500).contains(&status), "{body}: {status}");
        assert_eq!(desk.file(), file, "{body}");
    }

    // The window moved away from now: the user's own thresholds at once.
    let (start, end) = (week_time(DAY as i64), week_time(2 * DAY as i64));
    let (status, answer) = desk
        .post(
            "/api/guard/weekend",
            &format!(r#"{{"start":"{start}","end":"{end}"}}"#),
        )
        .await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["data"]["config"]["oracle_trip_pct"], 1.4);
    assert_eq!(answer["data"]["weekend"]["strict"], false);
    let saved = guard_in(&desk.path());
    assert_eq!(saved.weekend_mode, WeekendMode::Auto);
    assert_eq!(saved.weekend_start.to_string(), start);
    // OFF: the calendar is ignored, nothing to count down to.
    let (_, answer) = desk.post("/api/guard/weekend", r#"{"mode":"off"}"#).await;
    assert_eq!(answer["data"]["weekend"]["next_change_ms"], Value::Null);
    assert_eq!(guard_in(&desk.path()).weekend_mode, WeekendMode::Off);
    desk.close().await;
}

/// kerf.toml before, during and after the weekend window: the user's thresholds are what is on
/// file all along, a switch flipped and a profile clicked during the weekend change them as the
/// user meant, and a restart in the middle of the window comes up on them with WEEKEND STRICT
/// over them, says so once, and gives them back when the window ends.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn kerf_toml_through_the_weekend_and_a_restart() {
    let (start, end) = (week_time(-2 * DAY as i64), week_time(2 * DAY as i64));
    let before = format!(
        "{OWN}protective_mode = false\nweekend_mode = \"auto\"\nweekend_start = \"{start}\"\nweekend_end = \"{end}\"\n"
    );
    let desk = desk("restart", &before).await;
    let frame = desk
        .frame(|f| f["guard"]["weekend"]["strict"] == true && !weekend_rows(f).is_empty())
        .await;
    assert_eq!(
        weekend_rows(&frame),
        [format!(
            "WEEKEND STRICT in force: the desk started inside the weekend window ({start} - {end} UTC) -> until {end} UTC"
        )]
    );
    assert_eq!(frame["guard"]["config"]["oracle_trip_pct"], 0.6);
    assert_eq!(desk.file(), before, "a start writes nothing");

    // During: the page flips protective mode, sending the settings in force back with it.
    let mut sent = frame["guard"]["config"].clone();
    sent["protective_mode"] = json!(true);
    let (status, answer) = desk.post("/api/guard/config", &sent.to_string()).await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["data"]["config"]["oracle_trip_pct"], 0.6);
    let during = guard_in(&desk.path());
    assert!(during.protective_mode);
    assert_eq!(
        (
            during.oracle_trip_pct,
            during.oracle_warn_pct,
            during.depth_window_pct,
            during.recover_ms
        ),
        (1.4, 0.7, 0.4, 15_000),
        "the user's thresholds, not WEEKEND STRICT's"
    );
    assert_eq!(during.weekend_mode, WeekendMode::Auto);

    // A restart in the middle of the window.
    desk.restart().await;
    let frame = desk
        .frame(|f| f["guard"]["weekend"]["strict"] == true && !weekend_rows(f).is_empty())
        .await;
    assert_eq!(weekend_rows(&frame).len(), 1, "{:?}", weekend_rows(&frame));
    assert!(weekend_rows(&frame)[0].starts_with("WEEKEND STRICT in force: the desk started inside"));
    assert_eq!(frame["guard"]["config"]["protective_mode"], true);
    assert_eq!(frame["guard"]["weekend"]["weekday"], json!(during));

    // A profile clicked during the weekend is what comes back when it ends.
    let (status, answer) = desk
        .post("/api/guard/profile", r#"{"profile":"scalp"}"#)
        .await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(
        answer["data"]["config"]["oracle_trip_pct"], 0.6,
        "the override stays"
    );
    let clicked = guard_in(&desk.path());
    assert_eq!(GuardProfile::matching(&clicked), Some(GuardProfile::Scalp));
    assert_eq!(clicked.weekend_mode, WeekendMode::Auto);
    assert!(clicked.protective_mode, "the switches are the user's");

    // After: the window ends (edited to lie behind now), SCALP is in force and on file.
    let earlier = week_time(-(DAY as i64));
    let (status, answer) = desk
        .post("/api/guard/weekend", &format!(r#"{{"end":"{earlier}"}}"#))
        .await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["data"]["weekend"]["strict"], false);
    assert_eq!(
        answer["data"]["config"],
        json!(clicked_with_end(&clicked, &earlier))
    );
    let after = guard_in(&desk.path());
    assert_eq!(after, clicked_with_end(&clicked, &earlier));
    let frame = desk
        .frame(|f| f["guard"]["weekend"]["strict"] == false)
        .await;
    assert_eq!(frame["guard"]["profile"], "scalp");
    assert!(weekend_rows(&frame).last().is_some_and(
        |row| row.starts_with("weekend window changed: WEEKEND STRICT every week from")
    ));
    desk.close().await;
}

fn clicked_with_end(clicked: &GuardConfig, end: &str) -> GuardConfig {
    GuardConfig {
        weekend_end: end.parse().unwrap(),
        ..clicked.clone()
    }
}
