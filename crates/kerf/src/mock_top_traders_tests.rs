// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Top traders against the mock exchange and a mock of the leaderboard host, both over real
//! sockets: nothing is sent while it is off, the ranking is read once it is on (conditionally from
//! then on), the positions of the best traders are read within the reader's budget and only while
//! the minute of the whole process has room, a leaderboard that breaks says "no data" and changes
//! nothing else, and a trader's change of position becomes an event, an alert and a mark.
//!
//! The reader's own clock (`TopDesk::for_test`) is moved forward where a test would otherwise wait
//! a minute for the next read; reads still go out one at a time at the real pace of the budget.

use super::mock_chaos_tests::{ready, stop};
use super::mock_exchange_tests::{wait_for, LiveDesk};
use super::*;
use crate::mock_exchange::{MockExchange, PERP_COIN};
use hl_core::leaderboard::{self, FetchError, Outcome, ParseError, Source, Validators};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

// ---------------------------------------------------------------------------------------------
// A mock of the leaderboard host: `GET /Mainnet/leaderboard` over a plain socket.

#[derive(Clone, Debug)]
enum Mode {
    /// 200 with the body, an ETag, and 304 for a request that holds it
    Serve,
    Status(u16),
    /// a well-formed answer whose JSON stops half way
    CutShort,
    /// the connection closes half way through a body that promised more
    DropMidway,
    /// it promises 100 MB
    HugeLength,
    Garbage,
}

struct LbState {
    hits: u64,
    not_modified: u64,
    /// bytes of the body written
    sent: u64,
    mode: Mode,
    body: Arc<String>,
    version: u64,
    /// the head of the last request
    last_request: String,
}

pub(super) struct Leaderboard {
    base: String,
    state: Arc<Mutex<LbState>>,
}

impl Leaderboard {
    pub(super) async fn start(body: String) -> Leaderboard {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let state = Arc::new(Mutex::new(LbState {
            hits: 0,
            not_modified: 0,
            sent: 0,
            mode: Mode::Serve,
            body: Arc::new(body),
            version: 1,
            last_request: String::new(),
        }));
        let shared = state.clone();
        tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    return;
                };
                tokio::spawn(serve(socket, shared.clone()));
            }
        });
        Leaderboard { base, state }
    }

    pub(super) fn source(&self) -> Source {
        Source::Loopback(self.base.clone())
    }

    fn hits(&self) -> u64 {
        self.state.lock().unwrap().hits
    }

    fn not_modified(&self) -> u64 {
        self.state.lock().unwrap().not_modified
    }

    fn sent(&self) -> u64 {
        self.state.lock().unwrap().sent
    }

    fn mode(&self, mode: Mode) {
        self.state.lock().unwrap().mode = mode;
    }

    /// The file changes (a new ETag).
    fn set_body(&self, body: String) {
        let mut state = self.state.lock().unwrap();
        state.body = Arc::new(body);
        state.version += 1;
    }

    fn last_request(&self) -> String {
        self.state.lock().unwrap().last_request.clone()
    }
}

async fn serve(mut socket: TcpStream, state: Arc<Mutex<LbState>>) {
    let mut head = Vec::new();
    let mut buf = [0u8; 1024];
    while !head.windows(4).any(|w| w == b"\r\n\r\n") && head.len() < 8_192 {
        match socket.read(&mut buf).await {
            Ok(0) | Err(_) => return,
            Ok(n) => head.extend_from_slice(&buf[..n]),
        }
    }
    let text = String::from_utf8_lossy(&head).to_string();
    let first = text.lines().next().unwrap_or_default().to_string();
    let header = |name: &str| {
        text.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.trim()
                .eq_ignore_ascii_case(name)
                .then(|| value.trim().to_string())
        })
    };
    let (mode, body, etag) = {
        let mut state = state.lock().unwrap();
        state.last_request = text.clone();
        if first.starts_with("GET /Mainnet/leaderboard ") {
            state.hits += 1;
        }
        (
            state.mode.clone(),
            state.body.clone(),
            format!("\"v{}\"", state.version),
        )
    };
    if !first.starts_with("GET /Mainnet/leaderboard ") {
        let _ = socket
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return;
    }
    let bytes = body.as_bytes();
    let reply = |status: &str, extra: &str, length: usize| {
        format!("HTTP/1.1 {status}\r\n{extra}Content-Length: {length}\r\nConnection: close\r\n\r\n")
    };
    match mode {
        Mode::Serve if header("if-none-match").as_deref() == Some(etag.as_str()) => {
            state.lock().unwrap().not_modified += 1;
            let _ = socket
                .write_all(
                    format!(
                        "HTTP/1.1 304 Not Modified\r\nETag: {etag}\r\nConnection: close\r\n\r\n"
                    )
                    .as_bytes(),
                )
                .await;
        }
        Mode::Serve => {
            let head = reply("200 OK", &format!("Content-Type: application/json\r\nETag: {etag}\r\nLast-Modified: Thu, 10 Dec 2026 23:55:13 GMT\r\n"), bytes.len());
            if socket.write_all(head.as_bytes()).await.is_err() {
                return;
            }
            for chunk in bytes.chunks(64 * 1024) {
                if socket.write_all(chunk).await.is_err() {
                    return;
                }
                state.lock().unwrap().sent += chunk.len() as u64;
            }
        }
        Mode::Status(code) => {
            let _ = socket
                .write_all(reply(&format!("{code} Whatever"), "", 4).as_bytes())
                .await;
            let _ = socket.write_all(b"nope").await;
        }
        Mode::CutShort => {
            let cut = &bytes[..bytes.len() / 2];
            let _ = socket
                .write_all(reply("200 OK", "", cut.len()).as_bytes())
                .await;
            let _ = socket.write_all(cut).await;
        }
        Mode::DropMidway => {
            let _ = socket
                .write_all(reply("200 OK", "", bytes.len()).as_bytes())
                .await;
            let _ = socket.write_all(&bytes[..bytes.len() / 2]).await;
        }
        Mode::HugeLength => {
            let _ = socket
                .write_all(reply("200 OK", "", 100 * 1024 * 1024).as_bytes())
                .await;
        }
        Mode::Garbage => {
            let page = "<html><body>503 Service Unavailable</body></html>";
            let _ = socket
                .write_all(reply("200 OK", "", page.len()).as_bytes())
                .await;
            let _ = socket.write_all(page.as_bytes()).await;
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Bodies of the file.

pub(super) fn trader(n: usize) -> String {
    format!("0x{:040x}", 0xa000 + n)
}

/// One row; the week's profit is `pnl`, the account is worth $500,000 and trades.
fn row(address: &str, pnl: f64, name: Option<&str>) -> String {
    let windows = ["day", "week", "month", "allTime"]
        .iter()
        .map(|w| format!(r#"["{w}", {{"pnl": "{pnl}", "roi": "0.2", "vlm": "9000000.5"}}]"#))
        .collect::<Vec<_>>()
        .join(",");
    format!(
        r#"{{"ethAddress": "{address}", "accountValue": "500000.25", "windowPerformances": [{windows}], "prize": 0, "displayName": {}}}"#,
        name.map_or("null".to_string(), |n| format!("\"{n}\""))
    )
}

/// `count` traders `trader(0)..`, the best first.
pub(super) fn board(count: usize) -> String {
    let rows: Vec<String> = (0..count)
        .map(|n| {
            row(
                &trader(n),
                1_000_000.0 - n as f64 * 1_000.0,
                (n == 1).then_some("Oven Knight"),
            )
        })
        .collect();
    format!(r#"{{"leaderboardRows": [{}]}}"#, rows.join(",\n"))
}

// ---------------------------------------------------------------------------------------------
// A desk on the mock exchange with Top traders pointed at the mock of the leaderboard.

struct Top {
    mock: MockExchange,
    desk: LiveDesk,
    lb: Leaderboard,
    /// the switch of this desk (not the process's)
    on: Arc<AtomicBool>,
    /// how far the reader's clock is ahead of the real one (ms)
    skew: Arc<AtomicU64>,
}

impl Top {
    async fn start(rows: usize, on: bool) -> Top {
        Top::start_with(rows, on, |_| {}).await
    }

    /// [`Top::start`] with `prepare` run on the mock before the desk is up.
    async fn start_with(rows: usize, on: bool, prepare: impl FnOnce(&MockExchange)) -> Top {
        let lb = Leaderboard::start(board(rows)).await;
        let on_flag = Arc::new(AtomicBool::new(on));
        let skew = Arc::new(AtomicU64::new(0));
        let user = Wallet::random().address();
        let agent = Wallet::random();
        let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
        prepare(&mock);
        let dir = std::env::temp_dir().join(format!(
            "kerf-top-traders-desk-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let (source, flag, clock) = (lb.source(), on_flag.clone(), skew.clone());
        let desk = LiveDesk::start_tweaked(&mock, user, agent, dir, move |core| {
            core.top.for_test(flag, source, clock);
        });
        ready(&mock, &desk, &[PERP_COIN]).await;
        desk.handle
            .request(ApiRequest::Select {
                coin: PERP_COIN.into(),
            })
            .await
            .unwrap();
        // the scanner of X-Ray would read the same accounts: it is not what is measured here
        let mut config = desk.handle.request(ApiRequest::XrayView).await.unwrap()["config"].clone();
        config["enabled"] = json!(false);
        let config: hl_engines::xray::XrayConfig = serde_json::from_value(config).unwrap();
        desk.handle
            .request(ApiRequest::XrayConfig(config))
            .await
            .unwrap();
        Top {
            mock,
            desk,
            lb,
            on: on_flag,
            skew,
        }
    }

    async fn view(&self) -> Value {
        self.desk
            .handle
            .request(ApiRequest::TopTradersView)
            .await
            .expect("the Top traders view")
    }

    async fn configure(&self, params: TopTradersParams) -> Result<Value, String> {
        self.desk
            .handle
            .request(ApiRequest::TopTradersConfig(params))
            .await
    }

    async fn refresh(&self) {
        self.configure(TopTradersParams {
            refresh: true,
            ..Default::default()
        })
        .await
        .expect("a refresh");
    }

    /// The first view `check` accepts.
    async fn view_where(&self, what: &str, check: impl Fn(&Value) -> bool) -> Value {
        wait_for(what, || async {
            let view = self.view().await;
            check(&view).then_some(view)
        })
        .await
    }

    /// Every trader gets a long of `sz` HYPE.
    fn give_positions(&self, count: usize, sz: &str) {
        for n in 0..count {
            self.mock.quote(PERP_COIN, false, "40.05", "1000");
            self.mock.taker_as(&trader(n), PERP_COIN, true, "40.05", sz);
        }
    }

    fn reads_of(&self, n: usize) -> u64 {
        self.mock.info_about(&trader(n))
    }

    fn reads(&self, count: usize) -> u64 {
        (0..count).map(|n| self.reads_of(n)).sum()
    }

    /// Time of the reader moves on by `ms`.
    fn skip(&self, ms: u64) {
        self.skew.fetch_add(ms, Ordering::SeqCst);
    }

    /// The reader's clock runs thirty times as fast until the guard is dropped: a pass over twenty
    /// traders, three seconds apart for the budget, takes two seconds of the test's. The reads
    /// themselves still go out one at a time, each when the last has been answered.
    fn fast(&self) -> Fast {
        let skew = self.skew.clone();
        Fast(tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(100)).await;
                skew.fetch_add(3_000, Ordering::SeqCst);
            }
        }))
    }

    async fn stop(self) {
        stop(self.desk).await;
    }
}

struct Fast(tokio::task::JoinHandle<()>);

impl Drop for Fast {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn state_of(view: &Value) -> &str {
    view["state"].as_str().unwrap_or_default()
}

fn reason_of(view: &Value) -> String {
    view["reason"].as_str().unwrap_or_default().to_string()
}

// ---------------------------------------------------------------------------------------------
// The tests.

/// Off, nothing goes to the leaderboard host and no trader is read; on, the ranking is fetched
/// once and the positions are read one at a time, three seconds apart, within 40 weight a minute;
/// off again, everything is forgotten and nothing more is sent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn off_sends_nothing_and_on_reads_within_the_budget() {
    let top = Top::start(4, false).await;
    top.give_positions(4, "200");
    tokio::time::sleep(Duration::from_millis(3_500)).await;
    assert_eq!(
        top.lb.hits(),
        0,
        "off: not one request to the leaderboard host"
    );
    assert_eq!(top.reads(4), 0, "off: not one trader read");
    let view = top.view().await;
    assert_eq!((state_of(&view), &view["enabled"]), ("off", &json!(false)));
    assert!(view["traders"].as_array().unwrap().is_empty());
    assert_eq!(view["settings"]["count"], 20);

    top.on.store(true, Ordering::SeqCst);
    let view = top
        .view_where("the four traders read", |v| {
            v["traders"]
                .as_array()
                .is_some_and(|t| t.len() == 4 && t.iter().all(|t| t["read_ms"].is_u64()))
        })
        .await;
    assert_eq!(state_of(&view), "ok");
    assert_eq!(top.lb.hits(), 1, "one request for the ranking");
    assert_eq!(top.reads(4), 4, "each trader once, not more");
    // the request is the file's one address and carries nothing of the desk's
    let request = top.lb.last_request().to_ascii_lowercase();
    assert!(
        request.starts_with("get /mainnet/leaderboard http/1.1"),
        "{request}"
    );
    assert!(request.contains("user-agent: kerf/"), "{request}");
    for header in ["cookie", "authorization", "x-api-key", "referer"] {
        assert!(!request.contains(&format!("\n{header}:")), "{request}");
    }
    // ranked, named, read
    let traders = view["traders"].as_array().unwrap();
    assert_eq!(traders[0]["rank"], 1);
    assert_eq!(traders[0]["address"], trader(0));
    assert_eq!(traders[1]["name"], "Oven Knight");
    assert_eq!(traders[1]["label"], "Oven Knight");
    assert_eq!(traders[0]["pnl"], 1_000_000.0);
    assert_eq!(traders[0]["roi"], 0.2);
    assert_eq!(traders[0]["account_value"], 500_000.25);
    let position = &traders[0]["positions"][0];
    assert_eq!(position["coin"], PERP_COIN);
    assert_eq!(position["side"], "long");
    assert_eq!(position["size"], 200.0);
    assert!(position["entry_px"].as_f64().unwrap() > 0.0);
    // the chart's marks of the selected market, with the names
    let marks = view["marks"].as_array().unwrap();
    assert_eq!(marks.len(), 4);
    assert_eq!(marks[1]["label"], "Oven Knight");
    // the budget: 2 a read, 40 a minute, one read every 3 s
    let status = &view["status"];
    assert_eq!(status["weight_per_read"], 2);
    assert_eq!(status["budget_per_min"], 40);
    assert_eq!(status["spacing_ms"], 3_000);
    assert!(status["used_last_min"].as_u64().unwrap() <= 40, "{status}");
    assert_eq!(status["used_last_min"], 8, "four reads at 2");
    let reads: Vec<u64> = traders
        .iter()
        .map(|t| t["read_ms"].as_u64().unwrap())
        .collect();
    assert!(
        reads.windows(2).all(|w| w[1] >= w[0] + 2_900),
        "reads {reads:?} are not three seconds apart"
    );
    // and the process-wide meter counted them at their real weight
    let meter = hl_core::client::ip_weight::by_kind(&top.mock.api_url, now_ms());
    let clearing = meter
        .iter()
        .find(|(kind, _, _)| kind == "clearinghouseState")
        .unwrap();
    assert!(clearing.1 >= 8, "{meter:?}");

    // off again: forgotten, and quiet
    top.on.store(false, Ordering::SeqCst);
    let view = top.view_where("off again", |v| state_of(v) == "off").await;
    assert!(view["traders"].as_array().unwrap().is_empty());
    let (hits, reads) = (top.lb.hits(), top.reads(4));
    tokio::time::sleep(Duration::from_millis(3_500)).await;
    assert_eq!((top.lb.hits(), top.reads(4)), (hits, reads));
    top.stop().await;
}

/// Fifty traders are each read once in two and a half minutes, on the same 40 weight a minute.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fifty_traders_scale_the_period_not_the_budget() {
    let top = Top::start(60, true).await;
    let view = top
        .view_where("twenty traders listed", |v| state_of(v) == "ok")
        .await;
    assert_eq!(view["status"]["traders"], 20);
    assert_eq!(view["status"]["period_ms"], 60_000);
    top.configure(TopTradersParams {
        count: Some(50),
        window: Some(leaderboard::Window::Month),
        ..Default::default()
    })
    .await
    .unwrap();
    let view = top.view().await;
    assert_eq!(view["status"]["traders"], 50);
    assert_eq!(view["status"]["period_ms"], 150_000);
    assert_eq!(view["status"]["budget_per_min"], 40);
    assert_eq!(view["settings"]["window"], "month");
    // a new list from the board in hand: the file was not asked again
    assert_eq!(top.lb.hits(), 1);
    // more than the board holds, or none: refused
    for count in [0usize, 51] {
        let error = top
            .configure(TopTradersParams {
                count: Some(count),
                ..Default::default()
            })
            .await
            .unwrap_err();
        assert!(error.contains("1 to 50"), "{error}");
    }
    top.stop().await;
}

/// While the minute of the whole process is heavy the reader reads nothing; when it has room
/// again it goes on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_reader_yields_while_the_minute_is_crowded() {
    // The minute of the exchange's host is spent (1,100 of 1,200), by a request made 45 s ago: for
    // fifteen more seconds. It is put in before the desk makes its first request, because the meter
    // drops what is old only from the front.
    let top = Top::start_with(3, false, |mock| {
        hl_core::client::ip_weight::note(&mock.api_url, 1_100, now_ms() - 45_000);
    })
    .await;
    let crowded = || hl_core::client::ip_weight::used(&top.mock.api_url, now_ms()) >= 1_000;
    top.give_positions(3, "100");
    top.on.store(true, Ordering::SeqCst);
    top.view_where("the ranking read", |v| state_of(v) == "ok")
        .await;
    tokio::time::sleep(Duration::from_millis(2_000)).await;
    // (a machine so slow that the weight has aged out by now proves nothing, and fails nothing)
    let (before, reads, after) = (crowded(), top.reads(3), crowded());
    if before && after {
        assert_eq!(reads, 0, "no read while the minute has no room");
    }
    let view = top
        .view_where("a read once the weight has aged out", |v| {
            v["status"]["read"].as_u64().is_some_and(|n| n >= 1)
        })
        .await;
    assert!(top.reads(3) >= 1);
    assert!(view["status"]["used_last_min"].as_u64().unwrap() <= 40);
    top.stop().await;
}

/// A leaderboard that is garbage, answers with an error, stops half way, drops the connection,
/// promises too much or has another shape gives "no data" with the reason; nothing else of the
/// desk is touched; no retry storm; and a good file brings it back.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_leaderboard_that_breaks_says_no_data_and_nothing_else_changes() {
    let top = Top::start(3, false).await;
    top.lb.mode(Mode::Garbage);
    top.on.store(true, Ordering::SeqCst);
    let view = top
        .view_where("no data", |v| state_of(v) == "no_data")
        .await;
    assert!(
        reason_of(&view).contains("format this version does not read"),
        "{view}"
    );
    assert!(view["last_good_ms"].is_null());
    assert!(view["traders"].as_array().unwrap().is_empty());
    assert_eq!(top.reads(3), 0);
    // the rest of the desk answers as before
    let xray = top.desk.handle.request(ApiRequest::XrayView).await.unwrap();
    assert_eq!(xray["t"], "xray");
    top.desk
        .handle
        .request(ApiRequest::Select {
            coin: PERP_COIN.into(),
        })
        .await
        .unwrap();
    // no retry storm: one request, then a wait of minutes
    let wait = view["source"]["next_check_ms"].as_u64().unwrap() - view["at_ms"].as_u64().unwrap();
    assert!(wait >= 100_000, "next check in {wait} ms");
    tokio::time::sleep(Duration::from_millis(2_500)).await;
    assert_eq!(top.lb.hits(), 1);

    let cases: [(Mode, &str); 4] = [
        (Mode::Status(503), "HTTP 503"),
        (Mode::CutShort, "ended before"),
        (Mode::DropMidway, "connection broke"),
        (Mode::HugeLength, "larger than 80 MiB"),
    ];
    for (mode, reason) in cases {
        let hits = top.lb.hits();
        top.lb.mode(mode.clone());
        top.refresh().await;
        let view = top
            .view_where(&format!("{mode:?}"), |v| reason_of(v).contains(reason))
            .await;
        assert_eq!(state_of(&view), "no_data", "{mode:?}: {view}");
        assert_eq!(top.lb.hits(), hits + 1, "one request for {mode:?}");
        assert_eq!(top.reads(3), 0, "no trader is read without a ranking");
    }
    // the shape changed: every field has another name
    top.lb.mode(Mode::Serve);
    top.lb.set_body(board(3).replace("ethAddress", "address"));
    top.refresh().await;
    let view = top
        .view_where("a changed shape", |v| {
            reason_of(v).contains("could not be read")
        })
        .await;
    assert_eq!(state_of(&view), "no_data");

    // a good file brings it back
    top.lb.set_body(board(3));
    top.refresh().await;
    let view = top
        .view_where("a good file", |v| {
            state_of(v) == "ok" && v["traders"].as_array().is_some_and(|t| t.len() == 3)
        })
        .await;
    assert!(view["reason"].is_null());
    let good_at = view["last_good_ms"].as_u64().unwrap();

    // and a file that breaks later leaves the ranking in place, marked stale, with the time of the
    // last good read
    top.lb.mode(Mode::Status(500));
    top.refresh().await;
    let view = top.view_where("stale", |v| state_of(v) == "stale").await;
    assert!(reason_of(&view).contains("HTTP 500"));
    assert_eq!(view["last_good_ms"].as_u64().unwrap(), good_at);
    assert_eq!(view["traders"].as_array().unwrap().len(), 3);
    top.stop().await;
}

/// The ranking is asked for again as a conditional request: while the file is unchanged nothing is
/// downloaded; when it changes, the new ranking replaces the old.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_ranking_is_checked_rarely_and_conditionally() {
    let top = Top::start(3, true).await;
    top.view_where("the ranking", |v| state_of(v) == "ok").await;
    assert_eq!((top.lb.hits(), top.lb.not_modified()), (1, 0));
    let first_bytes = top.lb.sent();
    // nothing is due for twenty minutes
    top.skip(19 * 60_000);
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    assert_eq!(top.lb.hits(), 1);
    // then a check: answered 304, nothing downloaded
    top.skip(2 * 60_000);
    top.view_where("a check", |v| v["source"]["not_modified"] == 1)
        .await;
    assert_eq!((top.lb.hits(), top.lb.not_modified()), (2, 1));
    assert_eq!(top.lb.sent(), first_bytes, "not a byte of body");
    // the file changes (a trader fewer, one new at the top): downloaded in full
    top.lb.set_body(board(4).replace(&trader(0), &trader(9)));
    top.skip(21 * 60_000);
    let view = top
        .view_where("the new ranking", |v| {
            v["traders"]
                .as_array()
                .is_some_and(|t| t.len() == 4 && t[0]["address"] == trader(9))
        })
        .await;
    assert_eq!(view["source"]["downloads"], 2);
    assert!(top.lb.sent() > first_bytes);
    top.stop().await;
}

/// A change of a top trader's position between two reads: found, worded, listed, announced as the
/// desk's ordinary alert, and the chart's marks follow.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_change_of_position_becomes_an_event_an_alert_and_a_mark() {
    let top = Top::start(3, false).await;
    top.give_positions(3, "200");
    top.on.store(true, Ordering::SeqCst);
    top.view_where("all three read", |v| {
        v["traders"].as_array().is_some_and(|t| {
            t.len() == 3
                && t.iter()
                    .all(|t| t["positions"].as_array().is_some_and(|p| !p.is_empty()))
        })
    })
    .await;
    assert!(
        top.view().await["events"].as_array().unwrap().is_empty(),
        "the first read is the baseline"
    );
    // #1 adds 150, #2 sells all 200, #3 sells 500 (200 long becomes 300 short)
    top.mock.quote(PERP_COIN, false, "40.05", "1000");
    top.mock
        .taker_as(&trader(0), PERP_COIN, true, "40.05", "150");
    top.mock.quote(PERP_COIN, true, "39.95", "1000");
    top.mock
        .taker_as(&trader(1), PERP_COIN, false, "39.95", "200");
    top.mock.quote(PERP_COIN, true, "39.95", "1000");
    top.mock
        .taker_as(&trader(2), PERP_COIN, false, "39.95", "500");
    // the next round of reads is due
    top.skip(61_000);
    let view = top
        .view_where("three events", |v| {
            v["events"].as_array().is_some_and(|e| e.len() == 3)
        })
        .await;
    let events = view["events"].as_array().unwrap();
    let by_rank = |rank: u64| events.iter().find(|e| e["rank"] == rank).unwrap();
    assert_eq!(by_rank(1)["change"], "increased");
    assert_eq!(by_rank(1)["side"], "long");
    assert_eq!(by_rank(1)["delta"], 150.0);
    assert_eq!(by_rank(2)["change"], "closed");
    assert_eq!(by_rank(2)["after_szi"], 0.0);
    assert_eq!(by_rank(3)["change"], "flipped");
    assert_eq!(by_rank(3)["side"], "short");
    assert_eq!(by_rank(3)["after_szi"], -300.0);
    for event in events {
        assert!(event["usd"].as_f64().unwrap() >= 1_000.0);
        assert_eq!(event["coin"], PERP_COIN);
    }
    // the same lines are the desk's alerts
    let state = top
        .desk
        .state_where("the alerts", |s| {
            s["alerts"].as_array().is_some_and(|a| {
                a.iter()
                    .filter(|a| a["message"].as_str().is_some_and(|m| m.starts_with('#')))
                    .count()
                    == 3
            })
        })
        .await;
    let alerts: Vec<String> = state["alerts"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|a| a["message"].as_str().map(String::from))
        .collect();
    assert!(
        alerts
            .iter()
            .any(|a| a.contains("#1 ") && a.contains("increased LONG HYPE by 150 to 350")),
        "{alerts:?}"
    );
    assert!(
        alerts
            .iter()
            .any(|a| a.contains("#2 Oven Knight closed LONG HYPE 200")),
        "{alerts:?}"
    );
    assert!(
        alerts
            .iter()
            .any(|a| a.contains("#3 ") && a.contains("flipped HYPE from LONG to SHORT 300")),
        "{alerts:?}"
    );
    // the marks: #2 has no position left, #3 is short now
    let marks = view["marks"].as_array().unwrap();
    assert_eq!(marks.len(), 2);
    assert_eq!(marks[0]["rank"], 1);
    assert_eq!(marks[0]["size"], 350.0);
    assert_eq!(
        (marks[1]["rank"].clone(), marks[1]["side"].clone()),
        (json!(3), json!("short"))
    );
    top.stop().await;
}

/// Twenty traders changing at once do not flood the alerts.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn twenty_changes_at_once_announce_a_few() {
    let top = Top::start(20, false).await;
    top.give_positions(20, "100");
    top.on.store(true, Ordering::SeqCst);
    let fast = top.fast();
    top.view_where("all twenty read", |v| {
        v["status"]["read"].as_u64() == Some(20)
    })
    .await;
    drop(fast);
    for n in 0..20 {
        top.mock.quote(PERP_COIN, false, "40.05", "1000");
        top.mock
            .taker_as(&trader(n), PERP_COIN, true, "40.05", "100");
    }
    top.skip(61_000);
    let _fast = top.fast();
    let view = top
        .view_where("twenty events", |v| {
            v["events"].as_array().is_some_and(|e| e.len() == 20)
        })
        .await;
    assert_eq!(
        view["events"].as_array().unwrap().len(),
        20,
        "every change is listed"
    );
    let state = top.desk.state();
    let announced = state["alerts"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|a| a["message"].as_str().is_some_and(|m| m.starts_with('#')))
        .count();
    assert!(announced <= 6, "{announced} alerts for twenty changes");
    top.stop().await;
}

// ---------------------------------------------------------------------------------------------
// The file itself, over the wire.

fn runtime_fetch(lb: &Leaderboard, have: &Validators) -> Result<Outcome, FetchError> {
    let source = lb.source();
    let have = have.clone();
    // a runtime of its own: the mock listens on the test's
    std::thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(leaderboard::fetch(&source, &have))
    })
    .join()
    .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_file_is_read_in_a_stream_and_asked_for_conditionally() {
    // 6,000 rows (about 5 MB): many chunks, one board of the best fifty
    let rows: Vec<String> = (0..6_000)
        .map(|n| row(&trader(n), 5_000.0 + n as f64, None))
        .collect();
    let lb = Leaderboard::start(format!(r#"{{"leaderboardRows": [{}]}}"#, rows.join(",\n"))).await;
    let Outcome::Fresh(first) = runtime_fetch(&lb, &Validators::default()).unwrap() else {
        panic!("a first request is a download");
    };
    assert_eq!(first.board.scanned, 6_000);
    assert_eq!(first.board.skipped, 0);
    assert_eq!(
        first.board.ranking(leaderboard::Window::Week).len(),
        leaderboard::KEEP
    );
    assert_eq!(
        first.board.ranking(leaderboard::Window::Week)[0]
            .address
            .to_hex(),
        trader(5_999)
    );
    assert_eq!(first.bytes, lb.sent());
    assert_eq!(first.validators.etag.as_deref(), Some("\"v1\""));
    // with what it knows, the next request is answered "not modified"
    assert_eq!(
        runtime_fetch(&lb, &first.validators).unwrap(),
        Outcome::NotModified
    );
    assert_eq!(lb.not_modified(), 1);
    assert_eq!(lb.sent(), first.bytes);
    let request = lb.last_request().to_ascii_lowercase();
    assert!(request.contains("if-none-match: \"v1\""), "{request}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_that_cannot_be_trusted_is_refused_in_words() {
    let lb = Leaderboard::start(board(5)).await;
    let none = Validators::default();
    lb.mode(Mode::HugeLength);
    assert_eq!(runtime_fetch(&lb, &none).unwrap_err(), FetchError::TooLarge);
    lb.mode(Mode::Status(429));
    assert_eq!(
        runtime_fetch(&lb, &none).unwrap_err(),
        FetchError::Status(429)
    );
    lb.mode(Mode::CutShort);
    assert_eq!(
        runtime_fetch(&lb, &none).unwrap_err(),
        FetchError::Parse(ParseError::Truncated)
    );
    lb.mode(Mode::DropMidway);
    assert!(matches!(
        runtime_fetch(&lb, &none).unwrap_err(),
        FetchError::Network(_)
    ));
    lb.mode(Mode::Garbage);
    assert!(matches!(
        runtime_fetch(&lb, &none).unwrap_err(),
        FetchError::Parse(ParseError::Shape(_))
    ));
    // a host that is not there
    let source = Source::Loopback("http://127.0.0.1:1".into());
    let error = std::thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(leaderboard::fetch(&source, &Validators::default()))
    })
    .join()
    .unwrap()
    .unwrap_err();
    assert!(matches!(error, FetchError::Network(_)), "{error:?}");
    assert!(
        !error.to_string().contains("127.0.0.1"),
        "the address is not repeated: {error}"
    );
    // nothing but the one address is asked for
    let outside = Source::Loopback("http://192.0.2.1:9".into());
    let error = leaderboard::fetch(&outside, &none).await.unwrap_err();
    assert!(matches!(error, FetchError::Refused(_)), "{error:?}");
}

/// A body of another shape is dropped as soon as it is clear it is not the leaderboard: the rest
/// of its megabytes is not downloaded.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_changed_shape_ends_the_download_early() {
    let rows: Vec<String> = (0..60_000)
        .map(|n| row(&trader(n), 5_000.0, None).replace("ethAddress", "address"))
        .collect();
    let body = format!(r#"{{"leaderboardRows": [{}]}}"#, rows.join(",\n"));
    let total = body.len() as u64;
    assert!(total > 20_000_000, "{total}");
    let lb = Leaderboard::start(body).await;
    let error = runtime_fetch(&lb, &Validators::default()).unwrap_err();
    assert!(
        matches!(&error, FetchError::Parse(ParseError::Shape(why)) if why.contains("first 200 rows")),
        "{error:?}"
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(lb.sent() < total / 2, "sent {} of {total}", lb.sent());
}
