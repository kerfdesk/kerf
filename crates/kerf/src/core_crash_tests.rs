// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Crash Mode: the surge detector (enter, hold, leave, no flapping), the override, the slowed
//! pushes, and the proof that a request is handled before a backlog of market data.

use super::*;
use crate::test_timing::{self, fuse_secs};
use hl_core::ws::WsMessage;

const T0: u64 = 1_764_000_000_000;

/// `secs` seconds at `per_sec` events a second from `from`, looked at every 50 ms; the times of
/// the first look at which the mode started and ended.
struct Run {
    started: Option<u64>,
    ended: Option<u64>,
    flips: u32,
}

fn feed(surge: &mut Surge, from: u64, secs: u64, per_sec: u32) -> Run {
    let mut run = Run {
        started: None,
        ended: None,
        flips: 0,
    };
    for step in 0..secs * 20 {
        let t = from + step * 50;
        surge.note(t, per_sec / 20);
        match surge.step(t) {
            Some(true) => {
                run.started.get_or_insert(t);
                run.flips += 1;
            }
            Some(false) => {
                run.ended.get_or_insert(t);
                run.flips += 1;
            }
            None => {}
        }
    }
    run
}

/// A detector that has spent its warm-up at a calm 60 events a second; the next time.
fn calm() -> (Surge, u64) {
    let mut surge = Surge::new(SurgeConfig::default());
    let run = feed(&mut surge, T0, 40, 60);
    assert!(run.started.is_none(), "a calm desk is no storm");
    (surge, T0 + 40_000)
}

#[test]
fn a_storm_enters_fast_and_a_calm_desk_never_does() {
    let (mut surge, t) = calm();
    assert!(
        (surge.baseline() - 60.0).abs() < 8.0,
        "{}",
        surge.baseline()
    );
    assert!(!surge.on());
    let run = feed(&mut surge, t, 5, 1_000);
    let entered = run.started.expect("1,000 events a second is a storm");
    // fast: within a second of the first event, never in the first look or two
    assert!(
        entered - t >= 300,
        "not on the first spike: {} ms",
        entered - t
    );
    assert!(entered - t <= 1_000, "within a second: {} ms", entered - t);
    assert!(surge.on() && surge.since_ms() == Some(entered));
    assert!(surge.rate() >= 900.0, "{}", surge.rate());
}

#[test]
fn a_burst_under_the_threshold_does_not_enter() {
    let (mut surge, t) = calm();
    // 150 events at once on top of 60 a second: 210 in that second, the threshold is 250
    surge.note(t, 150);
    for step in 0..40 {
        assert_eq!(surge.step(t + step * 50), None);
    }
    let after = feed(&mut surge, t + 2_000, 10, 60);
    assert!(after.started.is_none() && !surge.on());
}

#[test]
fn below_the_floor_a_tenfold_rise_is_not_a_storm() {
    // a quiet desk: 20 events a second, then 240 a second (twelve times, and under the floor)
    let mut surge = Surge::new(SurgeConfig::default());
    feed(&mut surge, T0, 40, 20);
    let run = feed(&mut surge, T0 + 40_000, 10, 240);
    assert!(run.started.is_none(), "under 250 a second is never a storm");
}

#[test]
fn the_mode_ends_only_after_the_storm_stayed_away() {
    let (mut surge, t) = calm();
    feed(&mut surge, t, 5, 1_000);
    assert!(surge.on());
    // the storm is over: 60 a second again. The rate falls under the end threshold within a
    // second, and the mode still lasts until the calm has held for the quiet time (8 s)
    let run = feed(&mut surge, t + 5_000, 12, 60);
    let ended = run.ended.expect("it ends");
    let calm_since = t + 5_000 + 1_000;
    assert!(
        ended - calm_since >= 7_500,
        "ended {} ms after the rate fell",
        ended - calm_since
    );
    assert!(ended - calm_since <= 9_500, "{} ms", ended - calm_since);
    assert!(!surge.on());
}

#[test]
fn a_storm_that_comes_and_goes_does_not_flap() {
    let (mut surge, mut t) = calm();
    let mut flips = 0;
    // 2 s of storm, 3 s of calm, for a minute: the 3 s are shorter than the quiet time
    for _ in 0..12 {
        flips += feed(&mut surge, t, 2, 1_000).flips;
        t += 2_000;
        flips += feed(&mut surge, t, 3, 60).flips;
        t += 3_000;
    }
    assert_eq!(flips, 1, "one entry, no exits in between");
    assert!(surge.on());
}

#[test]
fn a_storm_does_not_pull_the_baseline_up() {
    let (mut surge, t) = calm();
    let before = surge.baseline();
    feed(&mut surge, t, 120, 2_000);
    assert!(
        surge.baseline() < before * 3.0,
        "the baseline {} after a two-minute storm (was {before})",
        surge.baseline()
    );
    assert!(surge.on());
}

#[test]
fn a_rate_that_never_goes_away_becomes_the_new_normal() {
    let (mut surge, t) = calm();
    let run = feed(&mut surge, t, 16 * 60, 600);
    assert!(run.started.is_some());
    let ended = run.ended.expect("after the longest the mode lasts it ends");
    assert!(ended - run.started.unwrap() >= MAX_ON_MS);
    assert!(
        !surge.on() && run.flips == 2,
        "and does not come back at the same rate: {} flips",
        run.flips
    );
}

#[test]
fn a_storm_in_the_warm_up_is_not_judged() {
    let mut surge = Surge::new(SurgeConfig::default());
    // the books of every market arrive at once when a session starts
    let run = feed(&mut surge, T0, 10, 2_000);
    assert!(
        run.started.is_none(),
        "the first seconds teach the baseline"
    );
}

#[test]
fn off_never_slows_and_a_choice_made_during_a_storm_takes_effect_at_once() {
    let (mut desk, t) = {
        let (surge, t) = calm();
        let mut desk = CrashDesk::in_memory();
        desk.surge = surge;
        (desk, t)
    };
    for step in 0..100 {
        desk.note(t + step * 50, 50);
        desk.step(t + step * 50);
    }
    assert!(desk.on(), "a storm");
    assert_eq!(desk.gap(200), 800);
    assert_eq!(
        desk.set_override(CrashOverride::Off, t + 5_000),
        Some(false)
    );
    assert!(!desk.on() && desk.gap(200) == 200);
    assert_eq!(desk.view()["override"], "off");
    // it still measures, it never slows
    for step in 100..300 {
        desk.note(t + step * 50, 50);
        assert_eq!(desk.step(t + step * 50), None);
    }
    assert!(!desk.on() && desk.view()["rate"].as_f64().unwrap() > 500.0);
    // back to auto in the middle of a storm: on at once
    assert_eq!(
        desk.set_override(CrashOverride::Auto, t + 15_000),
        Some(true)
    );
    assert!(desk.on());
}

#[test]
fn the_secondary_pushes_are_slowed_four_times_and_nothing_else() {
    let mut desk = CrashDesk::in_memory();
    assert_eq!(
        [200, 250, 1_000, 2_000, 500].map(|ms| desk.gap(ms)),
        [200, 250, 1_000, 2_000, 500]
    );
    assert!((0..8).all(|_| desk.radar_due() && desk.pulse_due()));
    desk.force(true, T0);
    assert_eq!(
        [200, 250, 1_000, 2_000, 500].map(|ms| desk.gap(ms)),
        [800, 1_000, 4_000, 8_000, 2_000]
    );
    let radar: Vec<bool> = (0..8).map(|_| desk.radar_due()).collect();
    assert_eq!(radar.iter().filter(|due| **due).count(), 2, "one in four");
    let pulse: Vec<bool> = (0..8).map(|_| desk.pulse_due()).collect();
    assert_eq!(pulse.iter().filter(|due| **due).count(), 2);
}

#[test]
fn the_choice_is_kept_in_the_prefs_and_read_back() {
    let dir = std::env::temp_dir().join(format!(
        "kerf-crash-{}-{}",
        std::process::id(),
        hl_core::random_hex(4)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    assert_eq!(CrashDesk::open(dir.clone()).view()["override"], "auto");
    crate::prefs::save(&dir, "crash", json!({ "v": 1, "override": "off" })).unwrap();
    assert_eq!(CrashDesk::open(dir.clone()).view()["override"], "off");
    // a damaged section is the default
    crate::prefs::save(&dir, "crash", json!({ "v": 1, "override": 7 })).unwrap();
    assert_eq!(CrashDesk::open(dir.clone()).view()["override"], "auto");
    let _ = std::fs::remove_dir_all(dir);
}

/// The core counts book updates and prints, tells the page when the mode changes, and keeps the
/// state (positions, orders, engines) at its pace while the secondary topics wait.
#[test]
fn the_core_counts_market_data_and_slows_only_the_secondary_pushes() {
    let (mut core, _rx, mut page) = offline_core(3);
    let coin = core.universe.markets[0].coin.clone();
    for step in 0..5 {
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, step)));
    }
    core.on_ws(WsEvent::Trades(vec![
        hl_core::ws::Trade {
            coin: coin.clone(),
            side: "B".into(),
            px: px::from_f64(10.0),
            sz: Decimal::ONE,
            time: now_ms(),
            tid: 1,
            users: None,
        };
        3
    ]));
    // 5 books and 3 prints (a context or a latency note is not market data)
    core.on_ws(WsEvent::Latency { rtt_ms: 3.0 });
    core.crash.step(now_ms());
    assert_eq!(core.crash.surge.rate(), 8.0);
    while page.try_recv().is_ok() {}
    // the mode on: the page is told at once, and the state carries it
    core.crash.force(true, now_ms());
    core.push_crash();
    let said: Value = serde_json::from_str(&page.try_recv().unwrap()).unwrap();
    assert_eq!(said["t"], "crash");
    assert_eq!(said["on"], true);
    core.last_state_ms = 0;
    core.last_mids_ms = now_ms().saturating_sub(1_500);
    core.on_tick();
    let mut heard = Vec::new();
    let mut state_on = None;
    while let Ok(text) = page.try_recv() {
        let message: Value = serde_json::from_str(&text).unwrap();
        if message["t"] == "state" {
            state_on = message["crash_mode"]["on"].as_bool();
        }
        heard.push(message["t"].as_str().unwrap_or_default().to_string());
    }
    assert!(
        heard.iter().any(|t| t == "state"),
        "the state keeps its pace: {heard:?}"
    );
    assert_eq!(state_on, Some(true));
    assert!(
        !heard.iter().any(|t| t == "mids"),
        "mids wait 4 s, not 1: {heard:?}"
    );
    // the same moment with the mode off: mids go out
    core.crash.force(false, now_ms());
    core.last_mids_ms = now_ms().saturating_sub(1_500);
    core.on_tick();
    let mut heard = Vec::new();
    while let Ok(text) = page.try_recv() {
        let message: Value = serde_json::from_str(&text).unwrap();
        heard.push(message["t"].as_str().unwrap_or_default().to_string());
    }
    assert!(heard.iter().any(|t| t == "mids"), "{heard:?}");
}

/// `POST /api/crash-mode` changes the choice, tells the page and keeps the section.
#[test]
fn the_override_reaches_the_core_and_the_page() {
    let (mut core, _rx, mut page) = offline_core(2);
    let view = core.on_api(ApiRequest::CrashMode(None)).unwrap();
    assert_eq!(view["override"], "auto");
    while page.try_recv().is_ok() {}
    let view = core
        .on_api(ApiRequest::CrashMode(Some(CrashOverride::Off)))
        .unwrap();
    assert_eq!(view["override"], "off");
    let said: Value = serde_json::from_str(&page.try_recv().unwrap()).unwrap();
    assert_eq!(
        (said["t"].as_str(), said["override"].as_str()),
        (Some("crash"), Some("off"))
    );
    // the same choice again says nothing
    core.on_api(ApiRequest::CrashMode(Some(CrashOverride::Off)))
        .unwrap();
    assert!(page.try_recv().is_err());
}

// ---- the inbox ----

fn book_message(coin: &str) -> CoreMsg {
    CoreMsg::Ws(WsMessage {
        event: WsEvent::Book(synthetic_book(coin, 10.0, 1)),
        recv_at: Instant::now(),
    })
}

fn request() -> (CoreMsg, oneshot::Receiver<Result<Value, String>>) {
    let (reply, answer) = oneshot::channel();
    (CoreMsg::Api(ApiRequest::CancelAll, reply), answer)
}

#[test]
fn market_data_is_told_from_everything_else() {
    let (api, _answer) = request();
    assert!(!is_bulk(&api));
    assert!(is_bulk(&book_message("BTC")));
    // the account's own streams keep their place among the answers
    for event in [
        WsEvent::OrderUpdates(Vec::new()),
        WsEvent::UserFills {
            is_snapshot: false,
            fills: Vec::new(),
        },
        WsEvent::UserFundings {
            is_snapshot: false,
            fundings: Vec::new(),
        },
    ] {
        let message = CoreMsg::Ws(WsMessage {
            event,
            recv_at: Instant::now(),
        });
        assert!(!is_bulk(&message));
    }
    for event in [
        WsEvent::Trades(Vec::new()),
        WsEvent::Connected,
        WsEvent::Latency { rtt_ms: 1.0 },
    ] {
        assert!(is_bulk(&CoreMsg::Ws(WsMessage {
            event,
            recv_at: Instant::now(),
        })));
    }
    assert!(!is_bulk(&CoreMsg::ApiPing(1.0)));
    assert!(!is_bulk(&CoreMsg::Shutdown));
    assert!(is_bulk(&CoreMsg::WsRadar(WsMessage {
        event: WsEvent::Mids {
            dex: None,
            mids: HashMap::new()
        },
        recv_at: Instant::now(),
    })));
}

#[test]
fn a_request_comes_out_before_the_market_data_queued_ahead_of_it() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    for _ in 0..5_000 {
        tx.send(book_message("BTC")).unwrap();
    }
    let (first, _a) = request();
    tx.send(first).unwrap();
    tx.send(CoreMsg::ApiPing(2.0)).unwrap();
    let (second, _b) = request();
    tx.send(second).unwrap();
    let mut inbox = Inbox::default();
    // control first, in the order it arrived; then the books, in theirs
    let mut order = Vec::new();
    while let Some(message) = inbox.next(&mut rx) {
        order.push(match message {
            CoreMsg::Api(..) => 'A',
            CoreMsg::ApiPing(_) => 'P',
            CoreMsg::Ws(_) => 'W',
            _ => '?',
        });
    }
    assert_eq!(&order[..3], &['A', 'P', 'A']);
    // 5 000 snapshots of one book: while more than `COALESCE_FROM` wait, a snapshot with a newer
    // one behind it is passed over; the rest come out in their order, the newest last
    assert!(order[3..].iter().all(|c| *c == 'W'));
    assert_eq!(order.len(), 3 + COALESCE_FROM - 1);
    assert_eq!(inbox.take_skipped() as usize, 5_000 - (COALESCE_FROM - 1));
    assert!(inbox.is_empty());
}

#[test]
fn a_message_that_arrives_while_a_backlog_is_worked_off_still_goes_first() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    for _ in 0..100 {
        tx.send(book_message("BTC")).unwrap();
    }
    let mut inbox = Inbox::default();
    for _ in 0..10 {
        assert!(matches!(inbox.next(&mut rx), Some(CoreMsg::Ws(_))));
    }
    assert_eq!(inbox.backlog(), 90);
    let (late, _answer) = request();
    tx.send(late).unwrap();
    assert!(matches!(inbox.next(&mut rx), Some(CoreMsg::Api(..))));
    assert!(matches!(inbox.next(&mut rx), Some(CoreMsg::Ws(_))));
}

/// What one run of the flood proof saw.
struct Flood {
    /// from the core being started to the answer of CANCEL ALL
    took: Duration,
    /// the market data messages the core had handled (or passed over) when it answered the
    /// request queued right behind CANCEL ALL, that is before it took any market data at all
    handled: u64,
    /// from the same start until the whole flood was handled
    worked_off: Duration,
    /// the state pushes the page got on the way: the clock kept running
    states: u32,
}

/// A core with `flood` book updates queued, CANCEL ALL and a count of what the core has handled
/// queued behind them, and then started: the worst case, a backlog it has to work off and no head
/// start on it. The answer is timed, and the core is then watched until the backlog is gone.
async fn cancel_all_behind(flood: u64) -> Flood {
    let (core, rx, mut page) = offline_core(4);
    let coin = core.universe.markets[0].coin.clone();
    let tx = core.tx.clone();
    let book = synthetic_book(&coin, 10.0, 1);
    for step in 0..flood {
        let mut next = book.clone();
        next.time_ms = step;
        tx.send(CoreMsg::Ws(WsMessage {
            event: WsEvent::Book(next),
            recv_at: Instant::now(),
        }))
        .unwrap();
    }
    let ask = |request: ApiRequest| {
        let (reply, answer) = oneshot::channel();
        tx.send(CoreMsg::Api(request, reply)).unwrap();
        answer
    };
    let answer = ask(ApiRequest::CancelAll);
    let tally = ask(ApiRequest::CrashMode(None));
    let sent = Instant::now();
    let task = tokio::spawn(core.run(rx));
    let result = tokio::time::timeout(fuse_secs(5), answer)
        .await
        .expect("answered")
        .expect("not dropped");
    let took = sent.elapsed();
    assert!(result.is_ok(), "{result:?}");
    // the mode's own counter says how much market data was handled when the second request was
    let events = |view: &Value| view["events"].as_u64().unwrap();
    let view = tokio::time::timeout(fuse_secs(5), tally)
        .await
        .expect("answered")
        .expect("not dropped")
        .unwrap();
    let handled = events(&view);
    // the backlog is worked off, and the clock kept running: the state keeps coming
    let mut states = 0;
    let deadline = Instant::now() + fuse_secs(120);
    let worked_off = loop {
        let view = ask(ApiRequest::CrashMode(None)).await.unwrap().unwrap();
        if events(&view) >= flood {
            break sent.elapsed();
        }
        assert!(
            Instant::now() < deadline,
            "the backlog was never worked off"
        );
        tokio::time::sleep(Duration::from_millis(2)).await;
    };
    // (a backlog can be worked off inside one tick of the clock, 50 ms: the next tick is waited for)
    let tick_deadline = Instant::now() + fuse_secs(5);
    loop {
        while let Ok(text) = page.try_recv() {
            if text.contains(r#""t":"state""#) {
                states += 1;
            }
        }
        if states > 0 || Instant::now() > tick_deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let _ = tx.send(CoreMsg::Shutdown);
    let _ = tokio::time::timeout(fuse_secs(5), task).await;
    Flood {
        took,
        handled,
        worked_off,
        states,
    }
}

/// The proof on the running core: a flood of book updates is queued, CANCEL ALL is sent behind
/// it, and it is answered at once - well under 50 ms - while the flood is still being worked off.
/// The clock keeps ticking through the backlog (the state goes on being pushed).
///
/// Two things are said, and only one of them depends on the machine. That the request was
/// handled before the market data queued ahead of it is counted, not timed: the request queued
/// right behind CANCEL ALL finds the mode's counter of handled market data at zero, and a core
/// that took the flood in order would find it at 40,000 (or at the 2,000 snapshots it keeps under
/// a deep backlog). That it was quick is the published 50 ms, which is enforced as it stands where
/// the timing can be trusted, on the gate machine (`KERF_TIMED_TESTS=1`); anywhere else the same
/// 50 ms is multiplied by how much slower than the gate machine a fixed probe says this one is.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_all_is_handled_before_a_flood_of_book_updates() {
    const FLOOD: u64 = 40_000;
    let machine = test_timing::Calibration::begin();
    let run = cancel_all_behind(FLOOD).await;
    println!(
        "CANCEL ALL answered in {:?} with {} of {FLOOD} book updates handled \
         (the flood was worked off {:?} after the press; {} state pushes on the way)",
        run.took, run.handled, run.worked_off, run.states
    );
    assert!(
        run.handled == 0,
        "{} of {FLOOD} book updates were handled before the requests queued behind them",
        run.handled
    );
    assert!(
        run.states >= 1,
        "the clock stopped while the backlog was worked off: {} states",
        run.states
    );
    machine.within(
        "CANCEL ALL behind 40,000 book updates",
        run.took,
        Duration::from_millis(50),
    );
}

fn book_at(coin: &str, bid: f64) -> CoreMsg {
    CoreMsg::Ws(WsMessage {
        event: WsEvent::Book(synthetic_book(coin, bid, 1)),
        recv_at: Instant::now(),
    })
}

fn bid_of(message: &CoreMsg) -> Option<(String, f64)> {
    match message {
        CoreMsg::Ws(WsMessage {
            event: WsEvent::Book(book),
            ..
        }) => Some((book.coin.clone(), to_f64(book.bids.first()?.px))),
        _ => None,
    }
}

/// Drop-oldest for book snapshots, only under a deep backlog. Below the mark every frame is
/// handled, in order. Above it a snapshot is passed over when a newer one of the same market
/// waits behind it: the engine sees the book as it is now. The newest snapshot of every market
/// always comes out, a market with a single snapshot is never touched, and nothing but book
/// snapshots is ever dropped - prints and contexts keep every message.
#[test]
fn under_a_deep_backlog_only_the_newest_snapshot_of_a_book_is_handled() {
    // a shallow backlog: nothing is skipped
    let (tx, mut rx) = mpsc::unbounded_channel();
    for i in 0..(COALESCE_FROM - 1) {
        tx.send(book_at("BTC", 100.0 + i as f64)).unwrap();
    }
    let mut inbox = Inbox::default();
    let mut seen = 0;
    while inbox.next(&mut rx).is_some() {
        seen += 1;
    }
    assert_eq!((seen, inbox.take_skipped()), (COALESCE_FROM - 1, 0));

    // a deep one: 6 000 snapshots of BTC with other things between them
    let (tx, mut rx) = mpsc::unbounded_channel();
    tx.send(book_at("SOL", 7.0)).unwrap();
    for i in 0..6_000 {
        tx.send(book_at("BTC", 100.0 + i as f64)).unwrap();
        if i % 1_000 == 0 {
            tx.send(CoreMsg::Ws(WsMessage {
                event: WsEvent::Trades(Vec::new()),
                recv_at: Instant::now(),
            }))
            .unwrap();
        }
        if i == 3_000 {
            tx.send(book_at("ETH", 55.0)).unwrap();
        }
    }
    let mut inbox = Inbox::default();
    let (mut btc, mut trades, mut others) = (Vec::new(), 0, Vec::new());
    while let Some(message) = inbox.next(&mut rx) {
        match bid_of(&message) {
            Some((coin, bid)) if coin == "BTC" => btc.push(bid),
            Some((coin, bid)) => others.push((coin, bid)),
            None => trades += 1,
        }
    }
    assert_eq!(trades, 6, "no print is ever dropped");
    assert_eq!(
        others,
        vec![
            bid_of(&book_at("SOL", 7.0)).unwrap(),
            bid_of(&book_at("ETH", 55.0)).unwrap()
        ],
        "a market with one snapshot keeps it"
    );
    assert_eq!(
        btc.last().copied(),
        bid_of(&book_at("BTC", 100.0 + 5_999.0)).map(|(_, bid)| bid),
        "the newest book comes out"
    );
    assert!(
        btc.windows(2).all(|w| w[0] < w[1]),
        "what comes out is in order"
    );
    assert!(
        btc.len() <= COALESCE_FROM + 1 && !btc.is_empty(),
        "{} of 6 000 snapshots handled",
        btc.len()
    );
    assert_eq!(inbox.take_skipped() as usize, 6_000 - btc.len());
    assert!(inbox.is_empty());
}
