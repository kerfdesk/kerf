// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The doors for programs (`/api/ext/v1` signals, tasks and intents, and the webhook) while something happens between
//! the moment a request is let in and the moment its order would leave: a door waits up to 5 s for a market's price,
//! and whatever a person does meanwhile (CANCEL ALL, another desk, another token, a smaller limit) counts.
//!
//! The wait is made of a tap on the desk's own channel (`Tap`): while it holds, the desk says it has no fresh price, so
//! a test decides what happens inside the wait and when it ends, whatever the machine's speed.

use super::*;
use crate::api;
use crate::config::{ExecMode, DEFAULT_CONFIG_FILE};
use crate::core::{CoreHandle, CoreMsg};
use hl_core::Network;
use std::sync::atomic::AtomicBool;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OTHER: &str = "aaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbccccccccccccccccdddddddddddddddd";
const SECRET: &str = "4f3c2b1a00112233445566778899aabbccddeeff00112233445566778899aabb";
/// The market the offline desk has selected, so its book is always followed (mid 17.30).
const COIN: &str = "xyz:SOAK1";

/// What stands between a desk's handle and its core: on hold it answers for the core that no price is fresh yet.
struct Tap {
    held: AtomicBool,
    asked: AtomicUsize,
}

impl Tap {
    fn on(handle: &mut CoreHandle) -> Arc<Tap> {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let core = std::mem::replace(&mut handle.tx, tx);
        let tap = Arc::new(Tap {
            held: AtomicBool::new(false),
            asked: AtomicUsize::new(0),
        });
        let own = tap.clone();
        tokio::spawn(async move {
            while let Some(message) = rx.recv().await {
                match message {
                    CoreMsg::Api(ApiRequest::Warm { coins }, reply)
                        if own.held.load(Ordering::SeqCst) =>
                    {
                        own.asked.fetch_add(1, Ordering::SeqCst);
                        let _ = reply
                            .send(Ok(json!({ "fresh": false, "book": false, "coins": coins })));
                    }
                    other => {
                        if core.send(other).is_err() {
                            return;
                        }
                    }
                }
            }
        });
        tap
    }

    fn hold(&self, on: bool) {
        self.held.store(on, Ordering::SeqCst);
    }

    /// Waits until a door has asked for a price `times` times since the start.
    async fn asked(&self, times: usize) {
        until("a door that waits for its price", || async {
            (self.asked.load(Ordering::SeqCst) >= times).then_some(())
        })
        .await
    }
}

async fn until<T, F, W>(what: &str, look: F) -> T
where
    F: Fn() -> W,
    W: std::future::Future<Output = Option<T>>,
{
    let fuse = Instant::now() + crate::test_timing::fuse_secs(20);
    loop {
        if let Some(found) = look().await {
            return found;
        }
        assert!(Instant::now() < fuse, "{what}: not in time");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

struct Desk {
    state: Shared,
    addr: std::net::SocketAddr,
    dir: std::path::PathBuf,
    tap: Arc<Tap>,
}

impl Drop for Desk {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Desk {
    async fn open(max_order_usd: f64) -> Desk {
        let dir = std::env::temp_dir().join(format!(
            "kerf-ext-doors-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cfg = Config {
            path: dir.join(DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        cfg.extensions.enabled = true;
        cfg.extensions.webhook = true;
        cfg.extensions.max_order_usd = max_order_usd;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let state = api::offline_state_in(cfg, addr);
        *state.ext.token.write().unwrap() = Some(TOKEN.to_string());
        *state.ext.hook.secret.write().unwrap() = Some(SECRET.to_string());
        *state.ext.buckets.lock().unwrap() = [
            Bucket::new((10_000.0, 10_000.0)),
            Bucket::new((10_000.0, 10_000.0)),
        ];
        let tap = {
            let mut core = state.core.write().await;
            let tap = Tap::on(&mut core);
            state.board.tapped(&core);
            tap
        };
        let router = api::router(state.clone());
        tokio::spawn(async move { axum::serve(listener, router).await });
        Desk {
            state,
            addr,
            dir,
            tap,
        }
    }

    async fn ask(&self, request: ApiRequest) -> Result<Value, String> {
        self.state.core.read().await.request(request).await
    }

    /// The person's switch to another desk: the old core stops, a new one takes its place.
    async fn switch(&self, network: Network, mode: ExecMode) {
        let fresh = self.other(network, mode);
        self.put(fresh).await.shutdown().await;
    }

    fn other(&self, network: Network, mode: ExecMode) -> CoreHandle {
        let mut fresh = crate::core::spawn_offline_as(
            self.state.cfg.read().unwrap().clone(),
            network,
            ExecMode::Paper,
            self.state.ui.clone(),
            self.state.ext.link(),
        )
        .unwrap();
        // an offline desk trades on paper only: LIVE is what its handle says of itself
        fresh.exec_mode = mode;
        fresh
    }

    /// Opens this desk and gives back the one that was open, still at work.
    async fn put(&self, desk: CoreHandle) -> CoreHandle {
        let mut core = self.state.core.write().await;
        self.state.board.put(&mut core, desk)
    }

    /// The tasks programs have started on the desk that is open now, the ended ones too.
    async fn tasks(&self) -> Vec<Value> {
        self.ask(ApiRequest::ExtTasks {
            intents_only: false,
        })
        .await
        .unwrap()["intents"]
            .as_array()
            .cloned()
            .unwrap()
    }

    async fn held(&self) -> f64 {
        self.ask(ApiRequest::ExtPosition { coin: COIN.into() })
            .await
            .unwrap()["size"]
            .as_f64()
            .unwrap()
    }

    /// The person trades at the market by hand, and it is filled.
    async fn trade(&self, is_buy: bool, size: f64) {
        let before = self.held().await;
        self.ask(ApiRequest::MarketOrder(
            serde_json::from_value(json!({ "coin": COIN, "is_buy": is_buy, "size": size }))
                .unwrap(),
        ))
        .await
        .unwrap();
        let want = if is_buy { before + size } else { before - size };
        until("the fill of a market order", || async {
            ((self.held().await - want).abs() < 1e-6).then_some(())
        })
        .await
    }

    async fn post(&self, path: &str, body: Value) -> (u16, String) {
        http(
            self.addr,
            "POST",
            path,
            &[("Authorization", &format!("Bearer {TOKEN}"))],
            Some(&body.to_string()),
        )
        .await
    }

    async fn intent(&self, body: Value) -> (u16, String) {
        self.post("/api/ext/v1/intents", body).await
    }
}

async fn http(
    addr: std::net::SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
) -> (u16, String) {
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let mut request = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n");
    for (name, value) in headers {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    if let Some(body) = body {
        request.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        ));
    }
    request.push_str("\r\n");
    request.push_str(body.unwrap_or_default());
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut response = Vec::new();
    let _ = tokio::time::timeout(
        crate::test_timing::fuse_secs(20),
        stream.read_to_end(&mut response),
    )
    .await;
    let text = String::from_utf8_lossy(&response).to_string();
    let status = text
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let body = text
        .split_once("\r\n\r\n")
        .map(|(_, b)| b.to_string())
        .unwrap_or_default();
    (status, body)
}

fn code_of(body: &str) -> String {
    serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v["error"]["code"].as_str().map(String::from))
        .unwrap_or_default()
}

fn data_of(body: &str) -> Value {
    serde_json::from_str::<Value>(body)
        .map(|v| v["data"].clone())
        .unwrap_or(Value::Null)
}

/// Every way a program starts something that waits for a price first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Door {
    SignalMaker,
    SignalTwap,
    SignalLadder,
    SignalPair,
    HookMaker,
    TaskMaker,
    TaskTwap,
    TaskLadder,
    TaskPair,
    IntentMaker,
    IntentTwap,
    IntentLadder,
    IntentExit,
}

const DOORS: [Door; 13] = [
    Door::SignalMaker,
    Door::SignalTwap,
    Door::SignalLadder,
    Door::SignalPair,
    Door::HookMaker,
    Door::TaskMaker,
    Door::TaskTwap,
    Door::TaskLadder,
    Door::TaskPair,
    Door::IntentMaker,
    Door::IntentTwap,
    Door::IntentLadder,
    Door::IntentExit,
];

impl Door {
    fn body(self, id: &str) -> Value {
        match self {
            Door::SignalMaker | Door::HookMaker => {
                json!({ "signal_id": id, "action": "maker_buy", "coin": COIN, "size_usd": 50 })
            }
            Door::SignalTwap => {
                json!({ "signal_id": id, "action": "passive_twap", "coin": COIN, "side": "buy", "size_usd": 600, "duration_min": 5 })
            }
            Door::SignalLadder => {
                json!({ "signal_id": id, "action": "ladder", "coin": COIN, "side": "buy", "size_usd": 90, "orders": 3, "start_bps": 20, "end_bps": 200 })
            }
            Door::SignalPair => {
                json!({ "signal_id": id, "action": "pair_open", "coin": COIN, "leg_b": "xyz:SOAK3", "direction": "long", "size_usd": 150 })
            }
            Door::TaskMaker => json!({ "coin": COIN, "side": "buy", "usd": 50 }),
            Door::TaskTwap => {
                json!({ "coin": COIN, "side": "buy", "usd": 600, "duration_min": 5 })
            }
            Door::TaskLadder => {
                json!({ "coin": COIN, "is_buy": true, "total_usd": 90, "orders": 3, "start_bps": 20, "end_bps": 200, "profile": "flat" })
            }
            Door::TaskPair => {
                json!({ "leg_a": COIN, "leg_b": "xyz:SOAK3", "long_spread": true, "usd_per_leg": 150 })
            }
            Door::IntentMaker => {
                json!({ "intent": "smart_maker", "client_id": id, "coin": COIN, "side": "buy", "size_usd": 50, "anti_snipe": false })
            }
            Door::IntentTwap => {
                json!({ "intent": "twap", "client_id": id, "coin": COIN, "side": "buy", "size_usd": 600, "duration_min": 5, "slices": 10 })
            }
            Door::IntentLadder => {
                json!({ "intent": "scaled_ladder", "client_id": id, "coin": COIN, "side": "buy", "size_usd": 90, "levels": 3, "range": { "start_bps": 20, "end_bps": 200 } })
            }
            Door::IntentExit => {
                json!({ "intent": "chase_exit", "client_id": id, "coin": COIN, "side": "sell" })
            }
        }
    }

    fn path(self) -> &'static str {
        match self {
            Door::SignalMaker | Door::SignalTwap | Door::SignalLadder | Door::SignalPair => {
                "/api/ext/v1/signals"
            }
            Door::HookMaker => "/api/hook/v1/signals",
            Door::TaskMaker => "/api/ext/v1/tasks/maker",
            Door::TaskTwap => "/api/ext/v1/tasks/twap",
            Door::TaskLadder => "/api/ext/v1/tasks/ladder",
            Door::TaskPair => "/api/ext/v1/tasks/pair",
            _ => "/api/ext/v1/intents",
        }
    }

    /// Knocks: the request is sent, its answer comes whenever the desk gives it.
    fn knock(self, desk: &Desk, id: &str) -> tokio::task::JoinHandle<(u16, String)> {
        let (addr, path, body) = (desk.addr, self.path(), self.body(id).to_string());
        tokio::spawn(async move {
            if self == Door::HookMaker {
                let t_ms = now_ms();
                let signature = hook::signature(SECRET, t_ms, body.as_bytes());
                let headers = [
                    ("X-Kerf-Timestamp", t_ms.to_string()),
                    ("X-Kerf-Signature", signature),
                ];
                let headers: Vec<(&str, &str)> =
                    headers.iter().map(|(n, v)| (*n, v.as_str())).collect();
                http(addr, "POST", path, &headers, Some(&body)).await
            } else {
                let bearer = format!("Bearer {TOKEN}");
                http(
                    addr,
                    "POST",
                    path,
                    &[("Authorization", &bearer)],
                    Some(&body),
                )
                .await
            }
        })
    }
}

/// What happens while a door waits for its price.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Event {
    /// CANCEL ALL, and the person lets the bots go on at once (RESUME BOTS): what was decided before it stays off
    CancelAll,
    FlattenAll,
    PauseBots,
    /// the same mode on the other network
    Network,
    /// LIVE from PAPER
    Live,
    /// another trade token and another webhook secret
    Key,
    /// the automation API switched off
    Off,
    /// the market taken off Allowed Markets
    Market,
    /// the largest order lowered under what waits
    Cap,
}

const EVENTS: [Event; 9] = [
    Event::CancelAll,
    Event::FlattenAll,
    Event::PauseBots,
    Event::Network,
    Event::Live,
    Event::Key,
    Event::Off,
    Event::Market,
    Event::Cap,
];

impl Event {
    async fn happens(self, desk: &Desk) {
        match self {
            Event::CancelAll => {
                desk.ask(ApiRequest::CancelAll).await.unwrap();
                desk.ask(ApiRequest::ExtPause { paused: false })
                    .await
                    .unwrap();
            }
            Event::FlattenAll => {
                desk.ask(ApiRequest::FlattenAll { sell_spot: None })
                    .await
                    .unwrap();
            }
            Event::PauseBots => {
                desk.ask(ApiRequest::ExtPause { paused: true })
                    .await
                    .unwrap();
            }
            Event::Network => desk.switch(Network::Mainnet, ExecMode::Paper).await,
            Event::Live => desk.switch(Network::Testnet, ExecMode::Live).await,
            Event::Key => {
                *desk.state.ext.token.write().unwrap() = Some(OTHER.into());
                *desk.state.ext.hook.secret.write().unwrap() = Some(OTHER.into());
            }
            Event::Off => desk.state.cfg.write().unwrap().extensions.enabled = false,
            Event::Market => {
                desk.state.cfg.write().unwrap().extensions.allowed_coins = vec!["xyz:SOAK2".into()]
            }
            Event::Cap => desk.state.cfg.write().unwrap().extensions.max_order_usd = 10.0,
        }
    }

    /// Whether an exit may still start after it: CANCEL ALL lets the bots go on, so it ends the pauses before it.
    fn lets_out(self, all: &[Event]) -> bool {
        match self {
            Event::CancelAll | Event::Cap => true,
            Event::FlattenAll | Event::PauseBots => {
                let last = |wanted: Event| all.iter().rposition(|e| *e == wanted);
                last(Event::CancelAll) > last(self)
            }
            _ => false,
        }
    }

    /// The refusals a door may give after it (`FLATTEN ALL` holds the bots as well as it closes).
    fn refusals(self) -> &'static [(u16, &'static str)] {
        match self {
            Event::CancelAll => &[(409, "panic_barrier")],
            Event::FlattenAll => &[(409, "panic_barrier"), (409, "bots_paused")],
            Event::PauseBots => &[(409, "bots_paused")],
            Event::Network | Event::Live => &[(409, "desk_changed")],
            Event::Key => &[(401, "unauthorized"), (401, "bad_signature")],
            Event::Off => &[(404, "disabled")],
            Event::Market => &[(403, "coin_not_allowed")],
            Event::Cap => &[(403, "extension_cap")],
        }
    }
}

/// One door and what happens inside its wait, once the door has asked for its price `asks` times.
#[derive(Clone, Debug)]
struct Case {
    door: Door,
    events: Vec<Event>,
    asks: usize,
}

/// What is wrong with how a case ended, in words.
async fn meanwhile(case: Case) -> Option<String> {
    let desk = Desk::open(5_000.0).await;
    if case.door == Door::IntentExit {
        desk.trade(true, 4.0).await;
    }
    desk.tap.hold(true);
    let mut answer = case.door.knock(&desk, "d-1");
    // a door that answers before its wait has nothing to walk through: its words say why
    tokio::select! {
        () = desk.tap.asked(case.asks) => {}
        early = &mut answer => return Some(format!("{case:?}: no wait: {early:?}")),
    }
    for event in &case.events {
        event.happens(&desk).await;
    }
    desk.tap.hold(false);
    let (status, body) = answer.await.unwrap();
    let started = desk.tasks().await.len();
    // hundreds of cases in one run: a desk that is done with does not go on working beside them
    desk.state.core.write().await.shutdown().await;
    let code = code_of(&body);
    let refused = case
        .events
        .iter()
        .flat_map(|event| event.refusals())
        .any(|(s, c)| *s == status && *c == code);
    // a way out is no new order for CANCEL ALL and no dollars for the limit; with the position gone it has nothing to do
    let way_out = case.door == Door::IntentExit
        && if status == 200 {
            started == 1 && case.events.iter().all(|e| e.lets_out(&case.events))
        } else {
            started == 0 && code == "refused" && case.events.contains(&Event::FlattenAll)
        };
    (!way_out && (!refused || started != 0))
        .then(|| format!("{case:?}: {status} {code:?}, {started} task(s) on the open desk"))
}

/// Runs the cases a few at a time (each on a desk of its own) and names every one that went wrong.
async fn all_of(cases: Vec<Case>) {
    let mut wrong = Vec::new();
    for chunk in cases.chunks(8) {
        let running: Vec<_> = chunk
            .iter()
            .map(|case| tokio::spawn(meanwhile(case.clone())))
            .collect();
        for case in running {
            wrong.extend(case.await.unwrap());
        }
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}

fn with(events: &[Event]) -> Vec<Case> {
    let case = |door: Door, event: Event| Case {
        door,
        events: vec![event],
        asks: 1,
    };
    DOORS
        .iter()
        .flat_map(|door| events.iter().map(move |event| case(*door, *event)))
        .collect()
}

/// xorshift64*: the same walk every time.
struct Rng(u64);

impl Rng {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        (self.0.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 33) as usize % n
    }
}

/// The one law of all the doors, walked at random: any door, one thing or two that a person does inside its wait, at
/// any moment of it. Nothing starts, and the answer names the reason.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn whatever_a_person_does_inside_the_wait_counts_for_what_waits() {
    let mut rng = Rng(0x0146_5EED);
    let mut cases = Vec::new();
    for _ in 0..120 {
        let mut event = || EVENTS[rng.below(EVENTS.len())];
        let mut events = vec![event(), event()];
        events.truncate(1 + rng.below(2));
        cases.push(Case {
            door: DOORS[rng.below(DOORS.len())],
            events,
            asks: 1 + rng.below(4),
        });
    }
    all_of(cases).await;
}

/// The same request twice at once (a bot that gave up on the first answer and asked again): one task, one name for it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_same_request_twice_inside_the_wait_starts_one_task() {
    for door in DOORS {
        if door.path().contains("/tasks/") {
            continue; // these carry no id of the program's own
        }
        let desk = Desk::open(5_000.0).await;
        if door == Door::IntentExit {
            desk.trade(true, 4.0).await;
        }
        desk.tap.hold(true);
        let lost = door.knock(&desk, "d-1");
        desk.tap.asked(1).await;
        // the first caller hangs up, two more ask the same
        lost.abort();
        let again = [door.knock(&desk, "d-1"), door.knock(&desk, "d-1")];
        desk.tap.asked(4).await;
        desk.tap.hold(false);
        for answer in again {
            let (status, body) = answer.await.unwrap();
            assert!(status == 200 || status == 409, "{door:?}: {status} {body}");
        }
        // a signal answers "in progress" until the first of them is through
        let (status, last) = until("the answer of the first", || async {
            desk.state.ext.hook.refill();
            let (status, last) = door.knock(&desk, "d-1").await.unwrap();
            (!last.contains("signal_in_progress")).then_some((status, last))
        })
        .await;
        assert_eq!(status, 200, "{door:?}: {last}");
        assert_eq!(data_of(&last)["deduplicated"], true, "{door:?}: {last}");
        assert_eq!(desk.tasks().await.len(), 1, "{door:?}");
    }
}

/// The harness itself: with nothing in the way each door starts its one task when the price comes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn every_door_starts_one_task_when_nothing_happens() {
    for door in DOORS {
        let desk = Desk::open(5_000.0).await;
        if door == Door::IntentExit {
            desk.trade(true, 4.0).await;
        }
        desk.tap.hold(true);
        let answer = door.knock(&desk, "d-1");
        desk.tap.asked(1).await;
        desk.tap.hold(false);
        let (status, body) = answer.await.unwrap();
        assert_eq!(status, 200, "{door:?}: {body}");
        assert_eq!(desk.tasks().await.len(), 1, "{door:?}");
    }
}

/// What a program asked before CANCEL ALL does not start after it, by any door, even when RESUME BOTS follows at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_let_in_before_a_panic_starts_after_it() {
    all_of(with(&[
        Event::CancelAll,
        Event::FlattenAll,
        Event::PauseBots,
    ]))
    .await;
}

/// What was let in at one desk is never carried out at another, whatever door it came by: an order meant for PAPER
/// does not go LIVE, one meant for the testnet does not reach the mainnet.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_let_in_at_one_desk_starts_at_another() {
    all_of(with(&[Event::Network, Event::Live])).await;
}

/// A request that comes while the desk is locked waits for the lock. When that was a switch, it was meant for the desk
/// before, and only what cancels goes on. When nothing was switched (an account was saved), it is served as ever.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_request_that_comes_during_a_switch_is_not_for_the_desk_after_it() {
    for switched in [true, false] {
        let desk = Desk::open(5_000.0).await;
        let door = Door::SignalMaker;
        let (status, body) = desk.post(door.path(), door.body("a-0")).await;
        assert_eq!(status, 200, "{body}");
        let mut locked = desk.state.core.write().await;
        let mut late = Vec::new();
        for _ in 0..2 {
            let mut one = Box::pin(admit(&desk.state, Key::Token(TOKEN.into())));
            tokio::select! {
                biased;
                _ = &mut one => panic!("let in at a locked desk"),
                () = std::future::ready(()) => {}
            }
            late.push(one);
        }
        if switched {
            let other = desk.other(Network::Mainnet, ExecMode::Paper);
            let mut left = desk.state.board.put(&mut locked, other);
            left.shutdown().await;
        }
        drop(locked);
        for (n, one) in late.into_iter().enumerate() {
            let admitted = one.await;
            let asked = |body: Value| {
                let (state, admitted) = (desk.state.clone(), admitted.clone());
                async move {
                    ADMITTED
                        .scope(admitted, run_signal(&state, body))
                        .await
                        .status()
                }
            };
            let opens = asked(door.body(&format!("a-1{n}"))).await;
            assert_eq!(opens, if switched { 409 } else { 200 }, "{switched}, {n}");
            let cancels = json!({ "signal_id": format!("c-{n}"), "action": "cancel_all" });
            assert_eq!(asked(cancels).await, 200, "{switched}, {n}");
            desk.ask(ApiRequest::ExtPause { paused: false })
                .await
                .unwrap();
        }
    }
}

/// A token taken back, the API switched off, a market taken off the list, a smaller limit: they count for what waits.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_the_person_took_back_counts_for_what_waits() {
    all_of(with(&[Event::Key, Event::Off, Event::Market, Event::Cap])).await;
}

/// The size a bot named is the size its exit closes, whatever the position became while the price was awaited.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_exit_closes_the_size_it_named_of_what_is_held_when_it_goes() {
    let desk = Desk::open(5_000.0).await;
    desk.trade(true, 4.0).await;
    desk.tap.hold(true);
    let body = json!({ "intent": "chase_exit", "client_id": "x-1", "coin": COIN, "size": 2 });
    let ((status, body), ()) = tokio::join!(desk.intent(body), async {
        desk.tap.asked(1).await;
        desk.trade(true, 4.0).await;
        desk.tap.hold(false);
    });
    assert_eq!(status, 200, "{body}");
    let data = data_of(&body);
    assert_eq!(data["size"], "2", "asked for 2: {data}");
}

/// A position that turned while the exit waited is another position: the exit is refused, with a side named or without.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_exit_is_refused_when_the_position_turned_meanwhile() {
    for (id, extra) in [
        ("side and size", json!({ "side": "sell", "size": 2 })),
        ("side", json!({ "side": "sell" })),
        ("size", json!({ "size": 2 })),
        ("neither", json!({})),
    ] {
        let desk = Desk::open(5_000.0).await;
        desk.trade(true, 4.0).await;
        desk.tap.hold(true);
        let mut body = json!({ "intent": "chase_exit", "client_id": "x-1", "coin": COIN });
        for (key, value) in extra.as_object().unwrap() {
            body[key] = value.clone();
        }
        let ((status, body), ()) = tokio::join!(desk.intent(body), async {
            desk.tap.asked(1).await;
            desk.trade(false, 8.0).await;
            desk.tap.hold(false);
        });
        assert_eq!(
            (status, code_of(&body)),
            (409, "refused".into()),
            "{id}: {body}"
        );
        assert!(body.contains("is short"), "{id}: {body}");
        assert!(desk.tasks().await.is_empty(), "{id}");
    }
}

/// The answer to an exit was lost and the bot asks again with the same `client_id`: it hears what its exit did, though
/// the position it closed is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_exit_asked_again_after_it_closed_everything_is_answered_as_before() {
    let desk = Desk::open(5_000.0).await;
    desk.trade(true, 4.0).await;
    let body = json!({ "intent": "chase_exit", "client_id": "x-1", "coin": COIN, "side": "sell", "size": 4 });
    let (status, first) = desk.intent(body.clone()).await;
    assert_eq!(status, 200, "{first}");
    let id = data_of(&first)["intent_id"].clone();
    desk.ask(ApiRequest::ExtCancel {
        target: crate::core::ExtRef::Intent("x-1".into()),
    })
    .await
    .unwrap();
    desk.trade(false, 4.0).await;
    let (status, again) = desk.intent(body).await;
    assert_eq!(status, 200, "{again}");
    let data = data_of(&again);
    assert_eq!(
        (&data["deduplicated"], &data["intent_id"]),
        (&json!(true), &id)
    );
}

/// The same repeat when the person has since taken the market off the list or lowered the limit: still the first answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_intent_asked_again_is_answered_before_anything_else_is_looked_at() {
    for event in [Event::Market, Event::Cap, Event::PauseBots] {
        let desk = Desk::open(5_000.0).await;
        let body = Door::IntentMaker.body("r-1");
        let (status, first) = desk.intent(body.clone()).await;
        assert_eq!(status, 200, "{first}");
        event.happens(&desk).await;
        let (status, again) = desk.intent(body).await;
        assert_eq!(status, 200, "{event:?}: {again}");
        assert_eq!(data_of(&again)["deduplicated"], true, "{event:?}: {again}");
        assert_eq!(desk.tasks().await.len(), 1, "{event:?}");
    }
}

/// A `client_id` that started its task at one desk starts nothing at the next one: the bot that lost the answer hears
/// that the desk changed.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_client_id_does_not_trade_again_at_another_desk() {
    let desk = Desk::open(5_000.0).await;
    let body = Door::IntentMaker.body("r-1");
    let (status, first) = desk.intent(body.clone()).await;
    assert_eq!(status, 200, "{first}");
    desk.switch(Network::Mainnet, ExecMode::Paper).await;
    let (status, again) = desk.intent(body).await;
    assert_eq!(
        (status, code_of(&again)),
        (409, "desk_changed".into()),
        "{again}"
    );
    assert!(desk.tasks().await.is_empty());
    // a new intent of the bot starts as ever
    let (status, fresh) = desk.intent(Door::IntentMaker.body("r-2")).await;
    assert_eq!(status, 200, "{fresh}");
}

/// The account on screen is changed and changed back, and the intent works on at its desk in the background: however
/// long that took, its `client_id` still means that task.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_client_id_means_its_task_while_that_works_in_the_background() {
    let desk = Desk::open(5_000.0).await;
    let body = Door::IntentMaker.body("r-1");
    let (status, first) = desk.intent(body.clone()).await;
    assert_eq!(status, 200, "{first}");
    let other = desk.other(Network::Testnet, ExecMode::Paper);
    let parked = desk.put(other).await;
    let (status, again) = desk.intent(body.clone()).await;
    assert_eq!(
        (status, code_of(&again)),
        (409, "desk_changed".into()),
        "{again}"
    );
    // hours later another bot asks for something
    let tag = IntentTag {
        intent: "smart_maker",
        client_id: "r-2".into(),
        fingerprint: 0,
        exit: None,
    };
    for hours in [0, 1, 2] {
        let at = now_ms() + hours * 3_600_000;
        assert!(desk.state.ext.flags.started_by(&tag, at).unwrap().is_none());
    }
    desk.put(parked).await.shutdown().await;
    let (status, again) = desk.intent(body).await;
    assert_eq!(status, 200, "{again}");
    assert_eq!(data_of(&again)["deduplicated"], true, "{again}");
    assert_eq!(
        data_of(&again)["intent_id"],
        data_of(&first)["intent_id"],
        "{again}"
    );
    assert_eq!(desk.tasks().await.len(), 1);
}

/// Hundreds of ended intents after it (a busy ten minutes of many bots), and a `client_id` still trades once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_client_id_is_remembered_through_a_busy_ten_minutes() {
    let desk = Desk::open(5_000.0).await;
    let first = Door::IntentMaker.body("busy-0");
    let mut id = Value::Null;
    for n in 0..300 {
        let name = format!("busy-{n}");
        let (status, body) = desk.intent(Door::IntentMaker.body(&name)).await;
        assert_eq!(status, 200, "{name}: {body}");
        if n == 0 {
            id = data_of(&body)["intent_id"].clone();
        }
        desk.ask(ApiRequest::ExtCancel {
            target: crate::core::ExtRef::Intent(name),
        })
        .await
        .unwrap();
        // now and then PAPER fills it before the cancel comes: that is an end too
        until("the end of a cancelled intent", || async {
            let tasks = desk.tasks().await;
            ["canceled", "done"]
                .contains(&tasks[0]["state"].as_str()?)
                .then_some(())
        })
        .await;
    }
    let (status, again) = desk.intent(first).await;
    assert_eq!(status, 200, "{again}");
    let data = data_of(&again);
    assert_eq!(
        (&data["deduplicated"], &data["intent_id"]),
        (&json!(true), &id),
        "{data}"
    );
    // the same name for something else is refused as ever
    let mut other = Door::IntentMaker.body("busy-0");
    other["size_usd"] = json!(60);
    let (status, body) = desk.intent(other).await;
    assert_eq!((status, code_of(&body)), (409, "client_id_conflict".into()));
}

/// A take-profit without a stop has nothing to stand on: refused before anything is sent, never left out in silence.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_signal_with_a_take_profit_and_no_stop_is_refused() {
    for door in [Door::SignalMaker, Door::SignalTwap] {
        let desk = Desk::open(5_000.0).await;
        let mut body = door.body("tp-1");
        body["tp_pct"] = json!(2);
        let (status, answer) = desk.post(door.path(), body.clone()).await;
        assert_eq!(
            (status, code_of(&answer)),
            (400, "bad_request".into()),
            "{door:?}: {answer}"
        );
        assert!(answer.contains("sl_pct"), "{door:?}: {answer}");
        assert!(desk.tasks().await.is_empty(), "{door:?}");
        // with its stop it stands
        body["sl_pct"] = json!(1);
        let (status, answer) = desk.post(door.path(), body).await;
        assert_eq!(status, 200, "{door:?}: {answer}");
    }
}

/// A size that is no number of dollars is above every limit, and it is refused at the door, not after the wait.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_size_beyond_numbers_is_refused_at_the_door() {
    for cap in [f64::INFINITY, 5_000.0] {
        let desk = Desk::open(cap).await;
        desk.tap.hold(true);
        let mut pair = Door::TaskPair.body("");
        pair["usd_per_leg"] = json!(1e308);
        let mut signal = Door::SignalPair.body("inf-1");
        signal["size_usd"] = json!(1e308);
        for (path, body) in [
            (Door::TaskPair.path(), pair),
            (Door::SignalPair.path(), signal),
        ] {
            let (status, answer) = desk.post(path, body).await;
            assert_eq!(
                (status, code_of(&answer)),
                (403, "extension_cap".into()),
                "{path}, the limit {cap}: {answer}"
            );
        }
        assert_eq!(
            desk.tap.asked.load(Ordering::SeqCst),
            0,
            "no wait for a price, the limit {cap}"
        );
    }
}

/// Refused signals do not push an executed one out of the book: its retry gets the first answer, however many of
/// others were refused between.
#[test]
fn refused_signals_do_not_push_an_executed_one_out_of_the_book() {
    let mut book = SignalBook::default();
    assert!(matches!(book.begin("mine", 1, 1_000), Begin::Fresh));
    book.finish("mine", Some(json!({ "task_id": 7 })));
    for n in 0..4_200u64 {
        let id = format!("other-{n}");
        assert!(matches!(book.begin(&id, 2, 1_000 + n), Begin::Fresh));
        book.finish(&id, None);
    }
    assert!(
        matches!(book.begin("mine", 1, 20_000), Begin::Replay { ref answer, .. } if answer["task_id"] == 7)
    );
}

/// As many executed signals as the desk's own rate limits let through in ten minutes are all remembered.
#[test]
fn ten_minutes_of_signals_at_the_full_rate_are_all_remembered() {
    let mut book = SignalBook::default();
    // 5 a second and a burst of 10 by the token, 2 a second and a burst of 5 by the webhook
    let most = (5 + 2) * SIGNAL_TTL_MS / 1000 + 15;
    for n in 0..most {
        let id = format!("s-{n}");
        assert!(matches!(
            book.begin(&id, 1, 1_000 + n * SIGNAL_TTL_MS / most),
            Begin::Fresh
        ));
        book.finish(&id, Some(json!({ "task_id": n })));
    }
    let forgotten = (0..most)
        .filter(|n| {
            !matches!(
                book.begin(&format!("s-{n}"), 1, 1_000 + SIGNAL_TTL_MS),
                Begin::Replay { .. }
            )
        })
        .count();
    assert_eq!(forgotten, 0, "of {most}");
}

#[path = "ext_doors_review_tests.rs"]
mod review;
