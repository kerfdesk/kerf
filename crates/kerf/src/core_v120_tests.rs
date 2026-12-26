// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! v1.2.0 tests of the core on its own (paper, no exchange): the Anti-Snipe Shield's one status,
//! the figures the page prints instead of working out its own (`positions[].be`, `rtt`), the
//! execution log of 1000 rows, and a close that a stall of the market data cut short. The desk in
//! LIVE mode against the mock exchange is in `mock_v120_tests.rs`.

use super::core_v114_tests::{carry_by_hand, carry_core, dec, finish_flatten, ioc, sells_of};
use super::flatten_desk::FlattenConfig;
use super::reference_desk::LeaderEvent;
use super::regression_tests::critical;
use super::v120::{
    band_refusal, rtt_view, BandRefusal, ACCOUNT_FULL_EVERY_MS, BAND_REF_FRESH_MS, BAND_RESENDS,
    ONBOARDING_SETTLED_EVERY_MS, ORDERS_KNOWN_MS, RATE_READ_EVERY_MS, RESYNC_FULL_EVERY_MS,
    STUCK_AFTER_MS,
};
use super::*;
use hl_core::reference::FeedStatus;
use hl_core::ws::Trade;
use hl_engines::maker_chase::ChaseOutcome;
use hl_engines::pairs_engine::CloseMode;
use hl_engines::ref_move::{MoveDirection, RefVenue};
use hl_engines::rules::{Action as RuleAction, MakerScope, Match, Rule, Trigger, DRY_PAPER};

/// Delivers what the core sent itself.
fn run(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) {
    while let Ok(message) = rx.try_recv() {
        core.handle(message);
    }
}

/// A desk with a book on its first market (the leader, SOAK0, about 10) and on SOAK2 (about 24.6).
fn desk() -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
    String,
    String,
) {
    let (mut core, rx, ui) = offline_core(4);
    let (leader, alt) = (
        core.universe.markets[0].coin.clone(),
        core.universe.markets[2].coin.clone(),
    );
    core.on_ws(WsEvent::Book(synthetic_book(&leader, 10.0, 3)));
    core.on_ws(WsEvent::Book(synthetic_book(&alt, 24.6, 3)));
    (core, rx, ui, leader, alt)
}

/// A preset of the Shield: the leader on Binance moves, the makers are pulled and held.
fn preset(coin: &str, leader: &str, venue: RefVenue, live: bool) -> Rule {
    Rule {
        id: String::new(),
        name: format!("{leader} shock"),
        enabled: true,
        coin: coin.into(),
        match_: Match::All,
        triggers: vec![Trigger::ReferenceMove {
            venue,
            coin: leader.into(),
            bps: 15.0,
            window_ms: 2_000,
            direction: MoveDirection::Either,
        }],
        actions: vec![
            RuleAction::CancelMakers {
                scope: MakerScope::All,
            },
            RuleAction::PauseSmartMaker { seconds: 10 },
        ],
        cooldown_s: 10,
        max_fires_per_hour: 20,
        max_notional_usd: None,
        live,
    }
}

/// The leader's feed says it is connected to `host` and sends a quote (with the venue's event time
/// on the futures stream, without one on the spot stream).
fn leader_live(core: &mut Core, venue: RefVenue, coin: &str, host: &str, fallback: Option<&str>) {
    // followed once: a feed that moves to another stream is the same feed
    let followed = core
        .leaders
        .shield_leaders(now_ms())
        .iter()
        .any(|l| l.venue == venue && l.coin == coin);
    if !followed {
        core.leaders.follow_for_test(venue, coin);
    }
    core.on_leader(LeaderEvent::Status {
        venue,
        coin: coin.into(),
        status: FeedStatus::Connected {
            host: host.into(),
            fallback: fallback.map(String::from),
        },
    });
    core.on_leader(LeaderEvent::Quote {
        venue,
        coin: coin.into(),
        bid: 60_000.0,
        ask: 60_001.0,
        event_ms: (host == "fstream.binance.com").then(now_ms),
    });
}

/// Every message of kind `t` the page was sent since the last call, oldest first.
fn pushed(page: &mut broadcast::Receiver<Arc<str>>, t: &str) -> Vec<Value> {
    let mut out = Vec::new();
    while let Ok(text) = page.try_recv() {
        let value: Value = serde_json::from_str(&text).unwrap();
        if value["t"] == t {
            out.push(value);
        }
    }
    out
}

fn shield(core: &Core) -> Value {
    serde_json::to_value(core.shield_view(now_ms())).unwrap()
}

/// The defect of the live session: after CANCEL ALL and FLATTEN ALL the rule book is paused and
/// nothing fires, and the chip kept saying `Shield ON`. The core's own status says PAUSED in the
/// very push that follows the press, names who paused, and says ON again the moment the rules are
/// resumed - in the rules view and in the state alike.
#[test]
fn the_shield_is_paused_by_cancel_all_and_flatten_all_and_on_again_after_resume() {
    let (mut core, mut rx, mut page, leader, alt) = desk();
    core.leaders_sync_as(true);
    core.rules_save(preset(&alt, &leader, RefVenue::Binance, true))
        .unwrap();
    leader_live(
        &mut core,
        RefVenue::Binance,
        &leader,
        "fstream.binance.com",
        None,
    );
    run(&mut core, &mut rx);
    let on = shield(&core);
    assert_eq!(on["state"], "on", "{on}");
    assert_eq!(on["label"], "Shield ON");
    assert_eq!(
        (&on["rules_on"], &on["rules_armed"]),
        (&json!(1), &json!(1))
    );
    assert_eq!(
        on["leaders"][0]["line"],
        format!("Leader {leader}: fstream.binance.com · event time E · live")
    );
    assert_eq!(on["leaders"][0]["time"], "event");
    assert_eq!(on["leaders"][0]["venue"], "Binance");

    for (request, who) in [
        (ApiRequest::CancelAll, "CANCEL ALL"),
        (ApiRequest::FlattenAll { sell_spot: None }, "FLATTEN ALL"),
    ] {
        pushed(&mut page, "rules");
        core.on_api(request).unwrap();
        // the rules view the press itself pushed, before any tick
        let views = pushed(&mut page, "rules");
        let view = views.last().expect("the press pushed the rules view");
        assert_eq!(view["paused"], true, "{who}");
        assert_eq!(
            view["shield"]["state"], "paused",
            "{who}: {}",
            view["shield"]
        );
        assert_eq!(view["shield"]["label"], "Shield PAUSED");
        assert_eq!(view["shield"]["paused_by"], who);
        assert_eq!(
            view["shield"]["reason"],
            format!("Anti-Snipe Shield: PAUSED by {who} - the rules do not fire. Click to resume.")
        );
        // the preset's own row never says ARMED while the chip says PAUSED
        assert_eq!(view["rules"][0]["state"]["status"], "paused");
        // and the state the chip reads four times a second says the same
        core.push_state(now_ms());
        let states = pushed(&mut page, "state");
        let state = states.last().expect("a state");
        assert_eq!(state["shield"]["label"], "Shield PAUSED", "{who}");
        assert_eq!(state["shield"]["paused_by"], who);

        // RESUME RULES: one request, and the shield is ON in the push that answers it
        let answer = core
            .on_api(ApiRequest::RulesPause { paused: false })
            .unwrap();
        assert_eq!(answer["shield"]["label"], "Shield ON", "{who}");
        let views = pushed(&mut page, "rules");
        assert_eq!(
            views.last().expect("the resume pushed the rules view")["shield"]["state"],
            "on"
        );
        assert_eq!(
            views.last().unwrap()["rules"][0]["state"]["status"],
            "armed"
        );
        run(&mut core, &mut rx);
    }
}

/// `fstream.binance.com` refused the address (HTTP 451) and the feed reads the spot pair: the
/// shield is DEGRADED, with the host it is really connected to, the clock it judges by, and the
/// reason - in the status, in the leaders' list of the Rules view, and pushed the moment the feed
/// says so. A leader that dropped is `feed down` at once, not after its last quote has aged.
#[test]
fn a_leader_on_the_fallback_stream_or_down_degrades_the_shield_and_says_why() {
    let (mut core, mut rx, mut page, leader, alt) = desk();
    core.leaders_sync_as(true);
    core.rules_save(preset(&alt, &leader, RefVenue::Binance, true))
        .unwrap();
    leader_live(
        &mut core,
        RefVenue::Binance,
        &leader,
        "fstream.binance.com",
        None,
    );
    run(&mut core, &mut rx);
    assert_eq!(shield(&core)["label"], "Shield ON");
    pushed(&mut page, "rules");

    // the feed moved to the spot twin
    leader_live(
        &mut core,
        RefVenue::Binance,
        &leader,
        "stream.binance.com",
        Some("fstream.binance.com answered HTTP 451"),
    );
    let view = shield(&core);
    assert_eq!(view["state"], "degraded", "{view}");
    assert_eq!(view["label"], "Shield DEGRADED (fallback)");
    assert_eq!(view["degraded"], "fallback");
    let line = view["leaders"][0]["line"].as_str().unwrap();
    assert_eq!(
        line,
        format!("Leader {leader} fallback: stream.binance.com · local time · live")
    );
    assert_eq!(view["leaders"][0]["time"], "local");
    assert_eq!(view["leaders"][0]["fallback"], true);
    assert_eq!(
        view["leaders"][0]["reason"],
        "fstream.binance.com answered HTTP 451: reading stream.binance.com (spot) by local arrival time, 250 ms stutter guard"
    );
    let reason = view["reason"].as_str().unwrap();
    assert!(
        reason.contains("HTTP 451") && reason.contains("250 ms stutter guard"),
        "{reason}"
    );
    // the status event itself pushed the rules view: no rule changed, and the page still heard
    let views = pushed(&mut page, "rules");
    let last = views
        .last()
        .expect("the feed's status pushed the rules view");
    assert_eq!(last["shield"]["label"], "Shield DEGRADED (fallback)");
    let feed = &last["leaders"]["feeds"][0];
    assert_eq!(feed["venue"], "Binance");
    assert_eq!(feed["host"], "stream.binance.com");
    assert_eq!(feed["time"], "local");
    assert_eq!(feed["fallback"], true);
    assert_eq!(feed["line"], line);
    assert!(feed["age_ms"].is_number(), "{feed}");

    // the connection dropped: not live on the strength of the quote it sent a moment ago
    core.on_leader(LeaderEvent::Status {
        venue: RefVenue::Binance,
        coin: leader.clone(),
        status: FeedStatus::Down {
            reason: "Connection reset".into(),
            retry_s: 4,
        },
    });
    let view = shield(&core);
    assert_eq!(view["label"], "Shield DEGRADED (feed down)", "{view}");
    assert_eq!(view["degraded"], "feed_down");
    assert_eq!(
        view["leaders"][0]["line"],
        format!("Leader {leader}: Binance · down - Connection reset - retrying in 4 s")
    );
    assert_eq!(view["leaders"][0]["host"], Value::Null);

    // back on the stream that was asked for: ON
    leader_live(
        &mut core,
        RefVenue::Binance,
        &leader,
        "fstream.binance.com",
        None,
    );
    assert_eq!(shield(&core)["label"], "Shield ON");
    run(&mut core, &mut rx);
}

/// A change of the Shield's word that no rule and no feed event announces (the leader simply went
/// quiet) is noticed by the tick and pushed.
#[test]
fn a_leader_that_goes_quiet_is_pushed_by_the_tick() {
    let (mut core, mut rx, mut page, leader, alt) = desk();
    core.leaders_sync_as(true);
    core.rules_save(preset(&alt, &leader, RefVenue::Binance, true))
        .unwrap();
    leader_live(
        &mut core,
        RefVenue::Binance,
        &leader,
        "fstream.binance.com",
        None,
    );
    let now = now_ms();
    core.rules_tick(now);
    run(&mut core, &mut rx);
    pushed(&mut page, "rules");
    // nothing changed: nothing more is pushed for the shield's sake
    core.rules_tick(now + 600);
    assert!(pushed(&mut page, "rules")
        .iter()
        .all(|v| v["shield"]["label"] == "Shield ON"));
    // eleven seconds without a quote: the leader is waiting, the shield degraded
    core.rules_tick(now + 11_000);
    let views = pushed(&mut page, "rules");
    let last = views.last().expect("the tick pushed the change");
    assert_eq!(
        last["shield"]["label"], "Shield DEGRADED (feed down)",
        "{last}"
    );
    assert_eq!(last["shield"]["leaders"][0]["state"], "waiting");
}

/// The other states, on the core: NO FEEDS with the switch off, OFF without a preset, DRY while
/// no preset is armed for a live desk - and the preset's own row then says `dry` with the words
/// of a paper desk, never `armed`.
#[test]
fn no_feeds_off_and_dry_and_the_preset_row_agrees_with_the_chip() {
    let (mut core, mut rx, _page, leader, alt) = desk();
    // the feeds are off
    core.leaders_sync_as(false);
    assert_eq!(shield(&core)["label"], "Shield BOOK ONLY");
    core.leaders_sync_as(true);
    assert_eq!(shield(&core)["label"], "Shield OFF");
    let saved = core
        .rules_save(preset(&alt, &leader, RefVenue::Binance, false))
        .unwrap();
    leader_live(
        &mut core,
        RefVenue::Binance,
        &leader,
        "fstream.binance.com",
        None,
    );
    run(&mut core, &mut rx);
    let view = core.rules_view(now_ms());
    assert_eq!(
        view["shield"]["label"], "Shield DRY (alerts only)",
        "{}",
        view["shield"]
    );
    assert_eq!(view["shield"]["rules_armed"], 0);
    assert_eq!(
        view["rules"][0]["state"]["status"], "dry",
        "{}",
        view["rules"][0]
    );
    assert_eq!(view["rules"][0]["state"]["detail"], DRY_PAPER);
    // armed for a live desk: ON, and the row says armed
    let id = saved["rules"][0]["id"].as_str().unwrap().to_string();
    let mut armed = preset(&alt, &leader, RefVenue::Binance, true);
    armed.id = id;
    core.rules_save(armed).unwrap();
    let view = core.rules_view(now_ms());
    assert_eq!(view["shield"]["label"], "Shield ON");
    assert_eq!(view["rules"][0]["state"]["status"], "armed");
    // the feeds go off: NO FEEDS, the row needs feeds, no leader is listed
    core.leaders_sync_as(false);
    let view = core.rules_view(now_ms());
    assert_eq!(view["shield"]["label"], "Shield BOOK ONLY");
    assert_eq!(view["shield"]["leaders"], json!([]));
    assert_eq!(view["rules"][0]["state"]["status"], "needs_feeds");
}

#[test]
fn rtt_is_high_from_600_ms_on_a_slow_median_ack_or_five_slow_pings_and_says_the_owners_sentence() {
    // too few measurements: nothing is claimed
    let none = rtt_view(&[900.0, 950.0], &[], &[250.0; 4]);
    assert_eq!(none["high"], false, "{none}");
    assert_eq!(none["ack_p50_ms"], Value::Null);
    assert_eq!(none["ws_p50_ms"], Value::Null);
    assert_eq!(none["text"], Value::Null);
    // the median acknowledgement from 600 ms
    let slow = rtt_view(
        &[980.0, 1_020.0, 310.0, 990.0, 975.0],
        &[40.0; 6],
        &[90.0; 6],
    );
    assert_eq!(slow["high"], true, "{slow}");
    assert_eq!(slow["ack_p50_ms"], 980.0);
    assert_eq!(slow["ack_samples"], 5);
    assert_eq!(slow["ack_source"], "ack");
    assert_eq!(slow["shown_ms"], 980.0);
    assert_eq!(
        slow["text"],
        "High RTT (~980 ms): Anti-Snipe & Smart Maker need a low-latency VPS (< 50 ms) to beat CEX impulses"
    );
    // 250-400 ms is a normal link outside Asia: neutral. 599 is not high, 600 is; 999 says
    // "High RTT", 1000 says "Slow"; one slow ack among fast ones is not a median
    assert_eq!(rtt_view(&[301.0; 5], &[], &[])["high"], false);
    assert_eq!(rtt_view(&[599.0; 5], &[], &[])["high"], false);
    assert_eq!(rtt_view(&[599.0; 5], &[], &[])["text"], Value::Null);
    let at_600 = rtt_view(&[600.0; 5], &[], &[]);
    assert_eq!(at_600["high"], true, "{at_600}");
    assert!(at_600["text"]
        .as_str()
        .unwrap()
        .starts_with("High RTT (~600 ms)"));
    let at_999 = rtt_view(&[999.0; 5], &[], &[]);
    assert!(at_999["text"]
        .as_str()
        .unwrap()
        .starts_with("High RTT (~999 ms)"));
    let at_1000 = rtt_view(&[1_000.0; 5], &[], &[]);
    assert_eq!(at_1000["high"], true);
    assert!(at_1000["text"]
        .as_str()
        .unwrap()
        .starts_with("Slow (~1000 ms)"));
    assert_eq!(
        rtt_view(&[20.0, 25.0, 2_000.0, 30.0], &[], &[])["high"],
        false
    );
    // before the desk sent any order: the plain reads of the API stand in
    let reads = rtt_view(&[], &[610.0, 620.0, 600.0], &[]);
    assert_eq!(
        (&reads["high"], &reads["ack_source"]),
        (&json!(true), &json!("api"))
    );
    assert_eq!(reads["shown_ms"], 610.0);
    // five pings in a row from 600 ms, whatever the acks say
    let pings = rtt_view(&[40.0; 5], &[], &[50.0, 630.0, 660.0, 640.0, 650.0, 635.0]);
    assert_eq!(pings["high"], true, "{pings}");
    assert_eq!(pings["shown_ms"], 640.0);
    assert!(pings["text"]
        .as_str()
        .unwrap()
        .starts_with("High RTT (~640 ms)"));
    // five pings in a row below it, however far above the old 200 ms: nothing
    assert_eq!(
        rtt_view(&[40.0; 5], &[], &[230.0, 260.0, 240.0, 250.0, 599.0])["high"],
        false
    );
    // four slow and one fast among the last five: not a run
    let broken = rtt_view(&[40.0; 5], &[], &[630.0, 660.0, 640.0, 150.0, 635.0]);
    assert_eq!(broken["high"], false, "{broken}");
    assert_eq!(broken["shown_ms"], 40.0);
}

/// The desk feeds the pools from the acknowledgements of a LIVE desk, the pings of the trading
/// socket and the plain reads; a measurement older than ten minutes says nothing about now.
#[test]
fn the_state_carries_the_round_trip_and_old_measurements_expire() {
    let (mut core, _rx, mut page, _leader, _alt) = desk();
    let now = now_ms();
    for _ in 0..5 {
        core.on_ws(WsEvent::Latency { rtt_ms: 640.0 });
    }
    core.handle(CoreMsg::ApiPing(45.0));
    core.push_state(now);
    let state = pushed(&mut page, "state").pop().unwrap();
    assert_eq!(state["rtt"]["high"], true, "{}", state["rtt"]);
    assert_eq!(state["rtt"]["ws_samples"], 5);
    assert_eq!(
        state["rtt"]["text"],
        "High RTT (~640 ms): Anti-Snipe & Smart Maker need a low-latency VPS (< 50 ms) to beat CEX impulses"
    );
    // eleven minutes later the same pings are history
    let later = core.rtt.view(now + 11 * 60_000);
    assert_eq!(later["high"], false, "{later}");
    assert_eq!(later["ws_samples"], 0);
    // acknowledgements: kept, the newest twenty
    for k in 0..30 {
        core.rtt.note_ack(now, 100.0 + k as f64);
    }
    let acks = core.rtt.view(now);
    assert_eq!(acks["ack_samples"], 20);
    assert_eq!(acks["ack_source"], "ack");
}

/// EXECUTION LOG: the desk keeps 1000 rows, every row has its own number that never changes, the
/// state carries the newest 120 and says how many there are, and `GET /api/exec-log` answers the
/// rest, newest first.
#[test]
fn the_execution_log_keeps_a_thousand_numbered_rows() {
    let (mut core, _rx, mut page, _leader, alt) = desk();
    for k in 0..1_250u32 {
        core.log_exec(
            "manual",
            "note",
            &alt,
            format!("row {k}"),
            "ok".into(),
            true,
            Timing::default(),
        );
    }
    assert_eq!(core.exec_log.len(), 1_000);
    let seqs: Vec<u64> = core.exec_log.iter().map(|e| e.seq).collect();
    assert_eq!((seqs[0], seqs[999]), (251, 1_250));
    assert!(seqs.windows(2).all(|w| w[1] == w[0] + 1));
    core.push_state(now_ms());
    let state = pushed(&mut page, "state").pop().unwrap();
    let rows = state["exec_log"].as_array().unwrap();
    assert_eq!(rows.len(), 120);
    assert_eq!(rows[0]["seq"], 1_250, "newest first");
    assert_eq!(rows[119]["seq"], 1_131);
    assert_eq!(state["exec_log_total"], 1_000);
    let all = core.on_api(ApiRequest::ExecLog { limit: 1_000 }).unwrap();
    assert_eq!(all["total"], 1_000);
    let rows = all["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 1_000);
    assert_eq!(
        (&rows[0]["seq"], &rows[999]["seq"]),
        (&json!(1_250), &json!(251))
    );
    assert_eq!(rows[0]["detail"], "row 1249");
    // a smaller ask, and one beyond what is kept
    let few = core.on_api(ApiRequest::ExecLog { limit: 3 }).unwrap();
    assert_eq!(few["rows"].as_array().unwrap().len(), 3);
    let many = core.on_api(ApiRequest::ExecLog { limit: 50_000 }).unwrap();
    assert_eq!(many["rows"].as_array().unwrap().len(), 1_000);
}

/// `positions[].be` is the stop BE sets: the level in the state before the click is the trigger
/// of the exchange stop after it, for a long and for a short, and while the position is not far
/// enough in profit it says so in the words the button refuses with.
#[test]
fn the_be_level_in_the_state_is_the_stop_the_click_sets() {
    for long in [true, false] {
        let (mut core, mut rx, mut page, _leader, alt) = desk();
        core.send_ioc(Owner::Manual, &alt, long, Decimal::from(10), false)
            .unwrap();
        run(&mut core, &mut rx);
        let entry = core.entry_of(&alt).expect("a position");
        core.push_state(now_ms());
        let state = pushed(&mut page, "state").pop().unwrap();
        let be = state["positions"][0]["be"].clone();
        assert_eq!(state["positions"][0]["coin"], alt);
        assert_eq!(be["ok"], false, "{be}");
        let problem = be["problem"].as_str().expect("why not yet");
        let refused = core
            .on_api(ApiRequest::BreakevenStop { coin: alt.clone() })
            .unwrap_err();
        assert_eq!(
            problem, refused,
            "the tooltip's reason is the button's refusal"
        );
        let level = be["stop_px"]
            .as_f64()
            .expect("the level is known all the same");
        let buffer = be["buffer_bps"].as_f64().unwrap();
        assert!(buffer > 0.0 && buffer < 30.0, "{be}");
        // beyond the entry by the buffer, on the side of the profit
        let away = (level / entry - 1.0) * 10_000.0 * if long { 1.0 } else { -1.0 };
        assert!(
            (away - buffer).abs() < 0.6,
            "level {level}, entry {entry}, {be}"
        );

        // the market moves 2 % the position's way
        let mid = if long { 24.6 * 1.02 } else { 24.6 * 0.98 };
        core.on_ws(WsEvent::Book(synthetic_book(&alt, mid, 3)));
        run(&mut core, &mut rx);
        core.push_state(now_ms());
        let state = pushed(&mut page, "state").pop().unwrap();
        let be = state["positions"][0]["be"].clone();
        assert_eq!(be["ok"], true, "{be}");
        assert_eq!(be["problem"], Value::Null);
        assert_eq!(
            be["stop_px"].as_f64(),
            Some(level),
            "the level does not move with the mark"
        );
        let moved = core
            .on_api(ApiRequest::BreakevenStop { coin: alt.clone() })
            .unwrap();
        run(&mut core, &mut rx);
        assert_eq!(moved["stop_px"].as_f64(), Some(level), "{moved}");
        let stops: Vec<f64> = core
            .orders_view()
            .into_iter()
            .filter(|o| o.coin == alt && o.tpsl.as_deref() == Some("sl"))
            .filter_map(|o| o.trigger_px.and_then(|p| p.parse::<f64>().ok()))
            .collect();
        assert_eq!(
            stops,
            vec![level],
            "the exchange stop's trigger is the level shown"
        );
    }
}

fn close_params(coin: &str) -> closes::ChaseCloseParams {
    closes::ChaseCloseParams {
        coin: coin.to_string(),
        fraction: 1.0,
        escalate_bps: Some(30.0),
    }
}

/// A long of 20 on SOAK2 with a Chase + IOC working on it; answers the chase's id.
fn long_with_chase_close(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    coin: &str,
) -> u32 {
    core.send_ioc(Owner::Manual, coin, true, Decimal::from(20), false)
        .unwrap();
    run(core, rx);
    let started = core
        .on_api(ApiRequest::ChaseClose(close_params(coin)))
        .unwrap();
    run(core, rx);
    started["id"].as_u64().unwrap() as u32
}

/// The market data of `coin` stops: no book for 20 s, the stale guard pauses the engines.
fn go_dark(core: &mut Core, coin: &str, now: u64) {
    core.book_rx.insert(coin.to_string(), now - 20_000);
    core.ctx_rx.remove(coin);
    core.refresh_stale(now);
}

fn come_back(core: &mut Core, coin: &str, mid: f64) {
    core.book_rx.insert(coin.to_string(), now_ms());
    core.ctx_rx.insert(coin.to_string(), now_ms());
    core.on_ws(WsEvent::Book(synthetic_book(coin, mid, 4)));
    core.refresh_stale(now_ms());
}

/// A Chase + IOC is working when the market data stalls. The desk does not leave the person in
/// silence: after a second and a half in the dark the close is in `state.stuck_exits` with a
/// critical alert that names the two ways out, and it says the desk will finish it by itself.
/// When the feed is back with the market where it was, the engine goes on and the banner goes.
#[test]
fn a_chase_close_in_the_dark_is_said_at_once_and_goes_on_when_the_feed_is_back() {
    let (mut core, mut rx, mut page, _leader, alt) = desk();
    let id = long_with_chase_close(&mut core, &mut rx, &alt);
    let now = now_ms();
    core.stuck_tick(now);
    assert!(core.stuck.exits().is_empty(), "nothing is wrong yet");
    go_dark(&mut core, &alt, now);
    assert!(
        core.chases[&id].is_paused(),
        "the stale guard holds the engine"
    );
    // not on the first instant of a blip
    core.stuck_tick(now);
    core.stuck_tick(now + STUCK_AFTER_MS - 1);
    assert!(core.stuck.exits().is_empty());
    assert!(critical(&core, "cut short").is_empty());
    core.stuck_tick(now + STUCK_AFTER_MS);
    let exits = core.stuck.exits();
    assert_eq!(exits.len(), 1, "{exits:?}");
    assert_eq!((exits[0].what, exits[0].auto), ("Chase + IOC", true));
    assert_eq!(exits[0].id, Some(id));
    assert_eq!(exits[0].since_ms, now);
    let alerts = critical(&core, "cut short");
    assert_eq!(alerts.len(), 1, "said once: {alerts:?}");
    assert!(
        alerts[0].contains("Chase + IOC was cut short")
            && alerts[0].contains("with 20 still open - close it at market or FLATTEN ALL"),
        "{}",
        alerts[0]
    );
    // said once, however long it lasts
    core.stuck_tick(now + 9_000);
    assert_eq!(critical(&core, "cut short").len(), 1);
    // the page: one row, with the sentence of the banner and what to press
    core.push_state(now_ms());
    let state = pushed(&mut page, "state").pop().unwrap();
    let row = &state["stuck_exits"][0];
    assert_eq!(state["stuck_exits"].as_array().unwrap().len(), 1);
    assert_eq!(row["coin"], alt);
    assert_eq!(row["what"], "Chase + IOC");
    assert_eq!(row["auto"], true);
    assert_eq!(row["szi"], "20");
    assert_eq!(row["id"], id);
    assert_eq!(row["text"], alerts[0]);

    // the feed is back, the market where it was: the engine works again, the banner goes
    come_back(&mut core, &alt, 24.6);
    core.stuck_tick(now_ms());
    run(&mut core, &mut rx);
    assert!(core.stuck.exits().is_empty());
    assert!(!core.chases[&id].is_paused() && !core.chases[&id].is_terminal());
    assert!(
        core.alerts
            .iter()
            .any(|a| a.message.contains("Chase + IOC is working again after")),
        "{:?}",
        core.alerts
    );
    core.push_state(now_ms());
    let state = pushed(&mut page, "state").pop().unwrap();
    assert_eq!(state["stuck_exits"], json!([]));
}

/// While the desk was blind the market ran through the escalation distance. The moment the feed
/// is back the distance is judged on the book as it stands - not on the next frame, not after a
/// back-off - and the rest closes by the reduce-only IOC: the position is flat, nothing hangs.
#[test]
fn a_chase_close_that_ran_past_its_distance_in_the_dark_is_finished_when_the_feed_is_back() {
    let (mut core, mut rx, _page, _leader, alt) = desk();
    let id = long_with_chase_close(&mut core, &mut rx, &alt);
    let now = now_ms();
    go_dark(&mut core, &alt, now);
    core.stuck_tick(now);
    core.stuck_tick(now + STUCK_AFTER_MS);
    assert_eq!(core.stuck.exits().len(), 1);
    // the market fell 1 % in the dark: far past 30 bps against the long's close
    core.book_rx.insert(alt.clone(), now_ms());
    core.ctx_rx.insert(alt.clone(), now_ms());
    core.books
        .insert(alt.clone(), synthetic_book(&alt, 24.6 * 0.99, 4));
    core.paper.on_book(
        &synthetic_book(&alt, 24.6 * 0.99, 4),
        core.paper_fees(&alt),
        now_ms(),
    );
    core.refresh_stale(now_ms());
    core.stuck_tick(now_ms());
    run(&mut core, &mut rx);
    // the chase was stopped for the IOC; its settle window passes, the IOC goes
    for _ in 0..12 {
        std::thread::sleep(Duration::from_millis(60));
        core.on_tick();
        run(&mut core, &mut rx);
        if core.position_of(&alt).is_zero() {
            break;
        }
    }
    assert!(core.chases[&id].is_terminal(), "the passive order is off");
    assert_eq!(
        core.position_of(&alt),
        Decimal::ZERO,
        "the rest closed at market"
    );
    core.stuck_tick(now_ms());
    assert!(core.stuck.exits().is_empty());
    assert!(
        core.exec_log
            .iter()
            .any(|e| e.detail.contains("the rest") && e.detail.contains("reduce-only IOC")),
        "the log says how it ended"
    );
}

/// CHASE EXIT never goes to market, so the desk does not finish it by itself: the banner offers
/// the two buttons. `Escalate to IOC` is the row's own 100 % close; it takes the passive order
/// off first, so the two do not fight, and the position is flat.
#[test]
fn a_chase_exit_in_the_dark_waits_for_the_person_and_escalate_closes_it_cleanly() {
    let (mut core, mut rx, _page, _leader, alt) = desk();
    core.send_ioc(Owner::Manual, &alt, true, Decimal::from(20), false)
        .unwrap();
    run(&mut core, &mut rx);
    let started = core
        .on_api(ApiRequest::ChaseExit(closes::ChaseExitParams {
            coin: alt.clone(),
            fraction: 1.0,
            max_chase_bps: None,
        }))
        .unwrap();
    run(&mut core, &mut rx);
    let id = started["id"].as_u64().unwrap() as u32;
    let now = now_ms();
    go_dark(&mut core, &alt, now);
    core.stuck_tick(now);
    core.stuck_tick(now + STUCK_AFTER_MS);
    let exits = core.stuck.exits();
    assert_eq!((exits[0].what, exits[0].auto), ("Chase Exit", false));
    // Escalate to IOC
    core.on_api(ApiRequest::ClosePosition {
        coin: alt.clone(),
        fraction: 1.0,
        maker: false,
    })
    .unwrap();
    run(&mut core, &mut rx);
    assert_eq!(core.position_of(&alt), Decimal::ZERO);
    assert!(
        core.chases[&id].is_terminal(),
        "the passive exit was taken off, not left to be refused"
    );
    core.stuck_tick(now_ms());
    assert!(core.stuck.exits().is_empty(), "flat: the banner goes");
    assert_eq!(
        core.paper.orders().filter(|o| o.coin == alt).count(),
        0,
        "nothing of the exit rests"
    );
}

/// The passive exit `id` of the long of 20 on `coin` (about 24.6) is filled by prints at its
/// price until 0.4 is left (about $9.84: under the $10 a resting order needs), then the touch
/// moves away. The engine cannot price the rest again - Hyperliquid would refuse that order - so
/// it takes the order off and ends as done: 19.6 of 20, the 0.4 still open.
fn fill_all_but_a_tail(
    core: &mut Core,
    rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    coin: &str,
    id: u32,
) {
    let resting = |core: &Core| {
        core.paper
            .orders()
            .find(|o| o.coin == coin && !o.is_buy && o.reduce_only)
            .map(|o| (o.px, o.sz))
    };
    let print = |core: &mut Core, px: Decimal, sz: Decimal, tid: u64| {
        core.on_ws(WsEvent::Trades(vec![Trade {
            coin: coin.to_string(),
            side: "B".into(),
            px,
            sz,
            time: now_ms(),
            tid,
            users: None,
        }]));
    };
    let (px, _) = resting(core).expect("the exit rests at the ask");
    let tail = dec("0.4");
    // buyers lift the ask: first the queue ahead of the order, then the order itself
    for tid in 1..=400 {
        let Some((_, left)) = resting(core) else {
            break;
        };
        if left <= tail {
            break;
        }
        let sz = if left < Decimal::from(20) {
            left - tail
        } else {
            dec("0.1")
        };
        print(core, px, sz, tid);
        run(core, rx);
    }
    assert_eq!(core.position_of(coin), tail, "0.4 of the 20 is left");
    assert!(!core.chases[&id].is_terminal(), "the rest still rests");
    // the touch moves: the rest would have to be priced again
    // (two ticks: less than the 30 bps at which a Chase + IOC goes to market)
    for _ in 0..40 {
        core.on_ws(WsEvent::Book(synthetic_book(coin, 24.58, 3)));
        std::thread::sleep(Duration::from_millis(60));
        core.on_tick();
        run(core, rx);
        if core.chases[&id].is_terminal() {
            break;
        }
    }
    let chase = &core.chases[&id];
    assert_eq!(
        chase.outcome(),
        Some(ChaseOutcome::Done),
        "{}",
        chase.reason()
    );
    assert!(
        chase.reason().contains("below the exchange's $10 minimum"),
        "{}",
        chase.reason()
    );
    assert_eq!(
        (chase.filled(), core.position_of(coin)),
        (dec("19.6"), tail)
    );
}

/// CHASE EXIT 100 % is filled all but 0.4 and cannot rest the rest (under $10): the task says
/// done, and the position is still open. It used to be left at that - a "DONE" exit over an open
/// position, no alert (mainnet, v1.2.0 live run: 0.18 of 0.19 HYPE). Now the rest is said at
/// once: `state.stuck_exits` and a critical alert with what happened and the two ways out.
/// CHASE EXIT never goes to market, so nothing is sent; `Escalate to IOC` (the row's 100 %, which
/// Hyperliquid takes under $10 because it closes the whole position) ends it, and the banner goes.
#[test]
fn a_chase_exit_that_leaves_a_tail_under_the_minimum_says_so_at_once() {
    let (mut core, mut rx, mut page, _leader, alt) = desk();
    core.send_ioc(Owner::Manual, &alt, true, Decimal::from(20), false)
        .unwrap();
    run(&mut core, &mut rx);
    let started = core
        .on_api(ApiRequest::ChaseExit(closes::ChaseExitParams {
            coin: alt.clone(),
            fraction: 1.0,
            max_chase_bps: None,
        }))
        .unwrap();
    run(&mut core, &mut rx);
    let id = started["id"].as_u64().unwrap() as u32;
    core.stuck_tick(now_ms());
    fill_all_but_a_tail(&mut core, &mut rx, &alt, id);
    core.stuck_tick(now_ms());
    run(&mut core, &mut rx);
    let exits = core.stuck.exits();
    assert_eq!(exits.len(), 1, "{exits:?}");
    assert_eq!((exits[0].what, exits[0].auto), ("Chase Exit", false));
    let alerts = critical(&core, "ended without closing");
    assert_eq!(alerts.len(), 1, "said once: {alerts:?}");
    assert!(
        alerts[0].contains("Chase Exit ended without closing (finished: the remaining 0.4")
            && alerts[0].contains("below the exchange's $10 minimum")
            && alerts[0].contains("with 0.4 still open - close it at market or FLATTEN ALL"),
        "{}",
        alerts[0]
    );
    assert_eq!(
        core.position_of(&alt),
        dec("0.4"),
        "a CHASE EXIT never goes to market by itself"
    );
    core.stuck_tick(now_ms() + 9_000);
    assert_eq!(critical(&core, "ended without closing").len(), 1);
    core.push_state(now_ms());
    let state = pushed(&mut page, "state").pop().unwrap();
    let row = &state["stuck_exits"][0];
    assert_eq!(
        (&row["coin"], &row["what"], &row["auto"], &row["szi"]),
        (
            &json!(alt),
            &json!("Chase Exit"),
            &json!(false),
            &json!("0.4")
        )
    );
    assert_eq!(row["text"], alerts[0]);
    // Escalate to IOC: the whole position at market, taken under $10 because it closes it all
    core.on_api(ApiRequest::ClosePosition {
        coin: alt.clone(),
        fraction: 1.0,
        maker: false,
    })
    .unwrap();
    run(&mut core, &mut rx);
    assert_eq!(core.position_of(&alt), Decimal::ZERO);
    core.stuck_tick(now_ms());
    assert!(core.stuck.exits().is_empty(), "flat: the banner goes");
}

/// A Chase + IOC allowed the market for what the passive order does not close. Left with 0.4 it
/// cannot rest, it does not hang either: the rest closes by its reduce-only IOC at once, the
/// position is flat, the log says how it ended, and no banner is raised.
#[test]
fn a_chase_close_that_leaves_a_tail_under_the_minimum_closes_it_by_its_ioc() {
    let (mut core, mut rx, _page, _leader, alt) = desk();
    let id = long_with_chase_close(&mut core, &mut rx, &alt);
    core.stuck_tick(now_ms());
    fill_all_but_a_tail(&mut core, &mut rx, &alt, id);
    core.stuck_tick(now_ms());
    run(&mut core, &mut rx);
    assert_eq!(
        core.position_of(&alt),
        Decimal::ZERO,
        "the rest closed at market"
    );
    assert!(core.stuck.exits().is_empty(), "nothing hangs");
    assert!(
        critical(&core, "ended without closing").is_empty(),
        "{:?}",
        core.alerts
    );
    assert!(
        core.exec_log.iter().any(
            |e| e.detail.contains("Chase + IOC left 0.4 that cannot rest")
                && e.detail.contains("the rest closes by a reduce-only IOC")
        ),
        "the log says how it ended"
    );
}

/// The exit was of a share: half of the long, filled all but a tail under $10. The other half is
/// the person's to keep - more is open than the engine left, so nothing hangs and nothing is
/// said or sent.
#[test]
fn a_tail_of_a_share_closed_passively_is_not_a_stuck_exit() {
    let (mut core, mut rx, _page, _leader, alt) = desk();
    core.send_ioc(Owner::Manual, &alt, true, Decimal::from(40), false)
        .unwrap();
    run(&mut core, &mut rx);
    let started = core
        .on_api(ApiRequest::ChaseExit(closes::ChaseExitParams {
            coin: alt.clone(),
            fraction: 0.5,
            max_chase_bps: None,
        }))
        .unwrap();
    run(&mut core, &mut rx);
    let id = started["id"].as_u64().unwrap() as u32;
    core.stuck_tick(now_ms());
    // 19.6 of the 20 asked: 20.4 of the 40 is open
    let (px, _) = core
        .paper
        .orders()
        .find(|o| o.coin == alt && !o.is_buy && o.reduce_only)
        .map(|o| (o.px, o.sz))
        .unwrap();
    for tid in 1..=400 {
        let Some(left) = core
            .paper
            .orders()
            .find(|o| o.coin == alt && !o.is_buy && o.reduce_only)
            .map(|o| o.sz)
        else {
            break;
        };
        if left <= dec("0.4") {
            break;
        }
        let sz = if left < Decimal::from(20) {
            left - dec("0.4")
        } else {
            dec("0.1")
        };
        core.on_ws(WsEvent::Trades(vec![Trade {
            coin: alt.clone(),
            side: "B".into(),
            px,
            sz,
            time: now_ms(),
            tid,
            users: None,
        }]));
        run(&mut core, &mut rx);
    }
    for _ in 0..40 {
        core.on_ws(WsEvent::Book(synthetic_book(&alt, 24.58, 3)));
        std::thread::sleep(Duration::from_millis(60));
        core.on_tick();
        run(&mut core, &mut rx);
        if core.chases[&id].is_terminal() {
            break;
        }
    }
    assert_eq!(core.chases[&id].outcome(), Some(ChaseOutcome::Done));
    assert_eq!(core.position_of(&alt), dec("20.4"));
    let now = now_ms();
    core.stuck_tick(now);
    core.stuck_tick(now + super::v120::TAIL_WAIT_MS);
    core.stuck_tick(now + super::v120::TAIL_WAIT_MS + 1_000);
    run(&mut core, &mut rx);
    assert!(core.stuck.exits().is_empty());
    assert!(critical(&core, "ended without closing").is_empty());
    assert_eq!(core.position_of(&alt), dec("20.4"), "nothing was sent");
}

// ---- 1.2: FLATTEN ALL and spot ----

/// The rule of v1.2.0: spot that is not the leg of a Cash & Carry pair opened in KERF is never
/// sold by FLATTEN ALL - not even while a perp short of the same asset is open and the spot
/// looks exactly like its hedge (an investment held beside a scalped short does). Whatever the
/// request and the saved switch say, the short is closed and not one token is sold; the plan
/// said beforehand that this spot would be left unhedged, the answer counts it, the alert names
/// it, and FORCE FLATTEN has nothing of it to sell either.
#[test]
fn flatten_all_never_sells_spot_held_outside_a_pair() {
    for (sell_spot, short, hedged) in [
        (Some(true), "15", "15"),
        (None, "15", "15"),
        (Some(false), "15", "15"),
        // a short larger than the spot: all of the spot was its hedge, and all of it stays
        (Some(true), "30", "19.98"),
    ] {
        let (mut core, mut rx) = carry_by_hand(short);
        // before the press: the line the dialog prints
        let plan = core.flatten_view(now_ms())["spot_plan"].clone();
        assert_eq!(plan["carry_legs"], json!([]), "{plan}");
        assert_eq!(plan["unhedged"].as_array().unwrap().len(), 1, "{plan}");
        let row = &plan["unhedged"][0];
        assert_eq!(row["coin"], "SOAK0/USDC");
        assert_eq!(row["sz"], hedged);
        assert_eq!(row["pair_id"], Value::Null);
        assert_eq!(row["perp"], "SOAK0");
        assert!(row["usd"].as_f64().unwrap() > 100.0, "{row}");

        let summary = core.on_api(ApiRequest::FlattenAll { sell_spot }).unwrap();
        assert_eq!(summary["spot_unwinding"], 0, "{summary}");
        assert_eq!(summary["spot_unhedged"], 1, "{summary}");
        assert_eq!(summary["spot_kept"], 0, "{summary}");
        assert!(summary.get("spot_naked").is_none(), "{summary}");
        finish_flatten(&mut core, &mut rx);
        assert!(
            core.paper.position("SOAK0").is_zero(),
            "the short is closed"
        );
        assert_eq!(
            core.paper.spot_token("@1").total,
            dec("19.986"),
            "not one token is sold ({sell_spot:?}, short {short})"
        );
        assert!(sells_of(&core, "@1").is_empty(), "no sell was even sent");
        let said = critical(&core, "Spot not in a KERF pair is never sold");
        assert_eq!(said.len(), 1, "{:?}", core.alerts);
        assert!(
            said[0].contains(&format!(
                "SOAK0/USDC {hedged} stays; closing its perp short leaves it unhedged"
            )),
            "{}",
            said[0]
        );
        assert!(
            critical(&core, "ACTIVE SPOT / CARRY").is_empty(),
            "that sentence belongs to a kept carry pair"
        );
        assert_eq!(core.flat.last.clone().unwrap()["state"], "flat");
        assert!(critical(&core, "RESIDUAL").is_empty(), "{:?}", core.alerts);
        // nothing is hedged any more, and FORCE FLATTEN finds nothing to sell
        let plan = core.flatten_view(now_ms())["spot_plan"].clone();
        assert_eq!(plan["unhedged"], json!([]), "{plan}");
        assert!(core.flatten_force(now_ms()).is_err());
        assert_eq!(core.paper.spot_token("@1").total, dec("19.986"));
    }
}

/// `Unwind spot carry legs` is still a saved choice, and it is about the legs of pairs: with it
/// off (saved, nothing said in the request) spot outside a pair stays exactly as with it on.
#[test]
fn the_saved_unwind_choice_is_kept_and_is_about_pairs_only() {
    let (mut core, mut rx) = carry_by_hand("15");
    assert_eq!(core.flatten_view(now_ms())["unwind_spot"], true);
    let view = core
        .flatten_api(Some(FlattenConfig {
            mode: None,
            slippage_cap_pct: None,
            unwind_spot: Some(false),
        }))
        .unwrap();
    assert_eq!(view["unwind_spot"], false);
    assert_eq!(view["slippage_cap_pct"], 3.0, "the cap is untouched");
    assert_eq!(view["spot_plan"]["unhedged"][0]["sz"], "15");
    let summary = core
        .on_api(ApiRequest::FlattenAll { sell_spot: None })
        .unwrap();
    assert_eq!(summary["spot_unhedged"], 1, "{summary}");
    assert_eq!(summary["spot_kept"], 0, "{summary}");
    finish_flatten(&mut core, &mut rx);
    assert!(core.paper.position("SOAK0").is_zero());
    assert_eq!(core.paper.spot_token("@1").total, dec("19.986"));
}

/// Spot with no short behind it is neither a leg nor a hedge: not listed, not sold. A long perp
/// beside it is no hedge either.
#[test]
fn spot_without_a_short_is_neither_a_leg_nor_unhedged() {
    let (mut core, mut rx) = carry_core();
    ioc(&mut core, "@1", true, "10.2", "20");
    run(&mut core, &mut rx);
    assert_eq!(
        core.flatten_view(now_ms())["spot_plan"],
        json!({ "carry_legs": [], "unhedged": [] })
    );
    let summary = core
        .on_api(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .unwrap();
    assert_eq!(summary["spot_unwinding"], 0, "{summary}");
    assert_eq!(summary["spot_unhedged"], 0, "{summary}");
    finish_flatten(&mut core, &mut rx);
    assert_eq!(core.paper.spot_token("@1").total, dec("19.986"));
    assert!(sells_of(&core, "@1").is_empty());
    ioc(&mut core, "SOAK0", true, "10.2", "5");
    run(&mut core, &mut rx);
    assert!(core.carry_spot_outside_pairs().is_empty());
}

/// A paper Cash & Carry pair opened in KERF on `@1` / `SOAK0` (about $100 a leg), open and
/// hedged; answers its id.
fn tracked_carry(core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) -> u32 {
    let turn = |core: &mut Core, rx: &mut mpsc::UnboundedReceiver<CoreMsg>, rounds: usize| {
        for _ in 0..rounds {
            run(core, rx);
            for coin in ["@1", "SOAK0"] {
                core.book_rx.insert(coin.to_string(), now_ms());
            }
            core.on_tick();
        }
        run(core, rx);
    };
    let params = PairParams {
        entry: hl_engines::pairs_engine::PairEntry::Passive,
        hedge: hl_engines::pair_stats::PairHedge::Beta,
        leg_a: "@1".into(),
        leg_b: "SOAK0".into(),
        long_spread: true,
        usd_per_leg: 100.0,
        beta: 1.0,
        tp_pct: None,
        sl_pct: None,
        hedge_slippage_bps: 30.0,
        offset_ticks: 0,
        max_chase_bps: 500.0,
        slice_usd: None,
        close_mode: Some(CloseMode::Taker),
        shield_enabled: Some(false),
        funding_guard: None,
        kind: PairKind::Carry,
    };
    let id = core.on_api(ApiRequest::PairStart(params)).unwrap()["id"]
        .as_u64()
        .unwrap() as u32;
    turn(core, rx, 1);
    let bid = core
        .paper
        .orders()
        .find(|o| o.coin == "@1")
        .map(|o| o.px)
        .expect("the entry rests");
    core.on_ws(WsEvent::Trades(vec![Trade {
        coin: "@1".into(),
        side: "A".into(),
        px: bid - Decimal::new(5, 2),
        sz: Decimal::from(50),
        time: now_ms(),
        tid: 7,
        users: None,
    }]));
    turn(core, rx, 5);
    assert_eq!(core.pairs[&id].state(), PairState::Open);
    id
}

/// The spot of a carry sold by hand, a part and then all, and the token bought again: the pair's own close buys its short
/// back and leaves the person's tokens. Tokens held beside the pair are sold first.
#[test]
fn the_spot_of_a_carry_sold_by_hand_is_not_sold_again_out_of_the_persons() {
    let (mut core, mut rx) = carry_core();
    ioc(&mut core, "@1", true, "10.2", "7");
    run(&mut core, &mut rx);
    let own = core.paper.spot_token("@1").total;
    let id = tracked_carry(&mut core, &mut rx);
    let leg = core.pairs[&id].position_on("@1");
    let mut sell = |core: &mut Core, sz: Decimal| {
        ioc(core, "@1", false, "9.8", &px::wire(sz));
        run(core, &mut rx);
        core.pairs[&id].position_on("@1")
    };
    // the wallet had tokens before the pair: selling some of them takes nothing from it
    assert_eq!(sell(&mut core, dec("5")), leg);
    let there = core.paper.spot_token("@1").total;
    assert_eq!(there, own + leg - dec("5"));
    let sold = px::round_sz(there, 2) - dec("4");
    let left = sell(&mut core, sold);
    assert!(
        (left - (there - sold)).abs() < dec("0.02"),
        "{left} of {there}"
    );
    sell(&mut core, dec("4"));
    ioc(&mut core, "@1", true, "10.2", "6");
    run(&mut core, &mut rx);
    let theirs = core.paper.spot_token("@1").total;
    let _ = core.on_api(ApiRequest::PairClose {
        id,
        mode: Some(CloseMode::Taker),
    });
    for _ in 0..12 {
        run(&mut core, &mut rx);
        for coin in ["@1", "SOAK0"] {
            core.book_rx.insert(coin.to_string(), now_ms());
        }
        core.on_tick();
    }
    let pair = core.pairs[&id].snapshot();
    assert_eq!(pair.state, PairState::Closed, "{}", pair.reason);
    assert_eq!(core.paper.spot_token("@1").total, theirs, "the person's");
    assert_eq!(core.paper.position("SOAK0"), Decimal::ZERO);
}

/// The one spot FLATTEN ALL sells: the leg of a Cash & Carry pair opened in KERF, by that pair's
/// own close. Spot of the same token bought by hand beside the pair is not the pair's and stays,
/// although a manual short happens to hedge it - it is listed as unhedged instead.
#[test]
fn only_the_spot_leg_of_a_pair_opened_in_kerf_is_unwound() {
    let (mut core, mut rx) = carry_core();
    let id = tracked_carry(&mut core, &mut rx);
    let leg = core.pairs[&id].position_on("@1");
    assert!(leg > Decimal::ZERO);
    // by hand, beside the pair: 7 tokens of spot and a short of 5 on the perp
    ioc(&mut core, "@1", true, "10.2", "7");
    ioc(&mut core, "SOAK0", false, "9.8", "5");
    run(&mut core, &mut rx);
    let plan = core.flatten_view(now_ms())["spot_plan"].clone();
    assert_eq!(plan["carry_legs"].as_array().unwrap().len(), 1, "{plan}");
    assert_eq!(plan["carry_legs"][0]["pair_id"], id);
    assert_eq!(plan["carry_legs"][0]["coin"], "SOAK0/USDC");
    assert_eq!(plan["carry_legs"][0]["sz"], px::wire(leg));
    assert_eq!(plan["carry_legs"][0]["perp"], "SOAK0");
    assert_eq!(plan["unhedged"].as_array().unwrap().len(), 1, "{plan}");
    assert_eq!(plan["unhedged"][0]["sz"], "5", "{plan}");
    let before = core.paper.spot_token("@1").total;
    let summary = core
        .on_api(ApiRequest::FlattenAll {
            sell_spot: Some(true),
        })
        .unwrap();
    assert_eq!(summary["spot_unwinding"], 1, "{summary}");
    assert_eq!(summary["spot_unhedged"], 1, "{summary}");
    assert_eq!(summary["spot_kept"], 0, "{summary}");
    assert_eq!(summary["pairs_closing"], 1, "{summary}");
    finish_flatten(&mut core, &mut rx);
    assert!(core.paper.position("SOAK0").is_zero(), "both shorts closed");
    let sold = before - core.paper.spot_token("@1").total;
    assert!(
        sold <= leg && sold > leg - dec("0.01"),
        "the pair's leg and nothing else: sold {sold} of a leg of {leg}"
    );
    assert_eq!(
        sells_of(&core, "@1").len(),
        1,
        "one spot sell: the pair's own close of its leg"
    );
    assert!(
        core.paper.spot_token("@1").total >= dec("6.99"),
        "the spot bought by hand stays"
    );
    assert_eq!(core.pairs[&id].state(), PairState::Closed);
    assert_eq!(
        critical(&core, "Spot not in a KERF pair is never sold").len(),
        1
    );

    // the switch off: the pair keeps its spot, closes its short, and the alert says so
    let (mut core, mut rx) = carry_core();
    let id = tracked_carry(&mut core, &mut rx);
    let before = core.paper.spot_token("@1").total;
    let summary = core
        .on_api(ApiRequest::FlattenAll {
            sell_spot: Some(false),
        })
        .unwrap();
    assert_eq!(summary["spot_unwinding"], 0, "{summary}");
    assert_eq!(summary["spot_kept"], 1, "{summary}");
    assert_eq!(summary["spot_unhedged"], 0, "{summary}");
    finish_flatten(&mut core, &mut rx);
    assert!(core.paper.position("SOAK0").is_zero());
    assert_eq!(core.paper.spot_token("@1").total, before, "the leg is kept");
    let said = critical(&core, "ACTIVE SPOT / CARRY");
    assert_eq!(said.len(), 1, "{:?}", core.alerts);
    assert!(said[0].contains("(1 carry pair)"), "{}", said[0]);
    assert!(core.pairs[&id].is_terminal());
}

/// The exchange's "Insufficient spot balance" on a spot sell the desk counted as covered. The
/// first three in a row on a market are answered to the engine as "not sent, try again shortly"
/// (so no attempt is used up and nothing is widened); the fourth is passed on as it came. An
/// order of that market that was taken starts the count again. A perp, another refusal and a
/// paper desk are left alone.
#[test]
fn a_refusal_for_the_spot_balance_is_a_wait_three_times_then_the_refusal_itself() {
    let (mut core, _rx) = carry_core();
    core.exec_mode = ExecMode::Live;
    let done = |coin: &str, result: ExecResult| ExecDone {
        owner: Owner::Manual,
        req_id: 1,
        result,
        timing: Timing::default(),
        kind: "ioc",
        coin: coin.into(),
        detail: String::new(),
    };
    let short = || ExecResult::rejected("Insufficient spot balance asset=10001");
    let waits = |core: &mut Core| {
        let out = core.spot_balance_race(done("@1", short()), now_ms());
        match out.result {
            ExecResult::Rejected {
                kind: RejectKind::Blocked,
                message,
            } => {
                assert!(
                    message.starts_with(super::spot_desk::SPOT_BALANCE_RACE)
                        && message.ends_with("(Insufficient spot balance asset=10001)"),
                    "{message}"
                );
                true
            }
            ExecResult::Rejected { message, .. } => {
                assert_eq!(message, "Insufficient spot balance asset=10001");
                false
            }
            other => panic!("{other:?}"),
        }
    };
    assert!(core.resync_due_ms.is_none());
    for round in 1..=3 {
        assert!(waits(&mut core), "refusal {round} is a wait");
    }
    assert!(
        core.resync_due_ms.is_some(),
        "the open orders are read again"
    );
    assert!(!waits(&mut core), "the fourth in a row is the refusal");
    assert!(!waits(&mut core), "and so is the fifth");
    // an order of the market that was taken: the count starts again
    let taken = ExecResult::Filled {
        oid: 7,
        total_sz: dec("1"),
        avg_px: dec("10"),
    };
    assert!(matches!(
        core.spot_balance_race(done("@1", taken), now_ms()).result,
        ExecResult::Filled { .. }
    ));
    assert!(waits(&mut core));
    // a local refusal in between neither counts nor resets
    let local = core.spot_balance_race(done("@1", ExecResult::blocked("held")), now_ms());
    assert!(matches!(
        local.result,
        ExecResult::Rejected { kind: RejectKind::Blocked, ref message } if message == "held"
    ));
    assert!(waits(&mut core));
    assert!(waits(&mut core));
    assert!(!waits(&mut core));
    // a perp has no spot balance: its refusal is its own
    let perp = core.spot_balance_race(done("SOAK0", short()), now_ms());
    assert!(matches!(
        perp.result,
        ExecResult::Rejected { kind, .. } if kind != RejectKind::Blocked
    ));
    // another refusal on the spot market is passed on (and does not reset the count)
    let small = ExecResult::rejected("Order must have minimum value of $10.");
    let other = core.spot_balance_race(done("@1", small), now_ms());
    assert!(matches!(
        other.result,
        ExecResult::Rejected {
            kind: RejectKind::MinNotional,
            ..
        }
    ));
    // on paper nothing is turned into a wait
    let (mut paper, _rx) = carry_core();
    let out = paper.spot_balance_race(done("@1", short()), now_ms());
    assert!(matches!(
        out.result,
        ExecResult::Rejected { kind, .. } if kind != RejectKind::Blocked
    ));
}

// ---- 1.3: the exchange's price corridor ----

/// The mark and the oracle the desk has read for `coin`.
fn refs(core: &mut Core, coin: &str, mark: f64, oracle: f64) {
    let mut ctx = core.universe.get(coin).unwrap().ctx.unwrap();
    ctx.mark_px = mark;
    ctx.oracle_px = oracle;
    core.ctxs.insert(coin.into(), ctx);
    // as the stream delivers it: a context that just arrived
    core.ctx_rx.insert(coin.into(), now_ms());
}

fn place(core: &Core, coin: &str, req_id: u64, is_buy: bool, px: &str, tif: Tif) -> ExecCmd {
    ExecCmd::Place {
        req_id,
        coin: coin.into(),
        asset: core.universe.get(coin).unwrap().asset_id,
        is_buy,
        px: dec(px),
        sz: dec("1"),
        tif,
        reduce_only: true,
        cloid: make_cloid(0, ONE_CLICK_LEG, req_id),
    }
}

fn price_of(cmd: &ExecCmd) -> Decimal {
    match cmd {
        ExecCmd::Place { px, .. } => *px,
        other => panic!("{other:?}"),
    }
}

#[test]
fn corridor_refusals_are_read_by_their_words() {
    assert_eq!(
        band_refusal("Order price cannot be more than 80% away from the reference price"),
        Some(BandRefusal::Away(Some(80.0)))
    );
    assert_eq!(
        band_refusal(
            "Order price cannot be more than 12.5% away from the reference price. asset=3"
        ),
        Some(BandRefusal::Away(Some(12.5)))
    );
    assert_eq!(
        band_refusal("Order price cannot be more than this away from the reference price"),
        Some(BandRefusal::Away(None)),
        "the sentence without a number that reads"
    );
    assert_eq!(
        band_refusal("Order price too far from oracle"),
        Some(BandRefusal::FarFromOracle)
    );
    assert_eq!(
        band_refusal(
            "Order rejected due to price more aggressive than oracle while at open interest cap"
        ),
        Some(BandRefusal::PastOracle)
    );
    for other in [
        "Order must have minimum value of $10.",
        "Insufficient margin to place order. asset=1",
        "Order could not immediately match against any resting orders. asset=1",
        "Price must be divisible by tick size. asset=4",
        "Post only order would have immediately matched, bbo was 100@101",
        "Invalid TP/SL price. asset=2",
        "Order would increase open interest while open interest is capped",
        "Insufficient spot balance asset=10107",
    ] {
        assert_eq!(band_refusal(other), None, "{other}");
    }
}

/// 80 % around the reference, the reference taken 1 % against the order; with the mark and the
/// oracle apart, inside both. No reference, no corridor.
#[test]
fn the_corridor_is_inside_both_the_mark_and_the_oracle() {
    let (mut core, _rx, _ui, coin, _alt) = desk();
    let now = now_ms();
    let is = |edge: Option<f64>, want: f64| edge.is_some_and(|edge| (edge - want).abs() < 1e-9);
    refs(&mut core, &coin, 10.0, 10.0);
    assert!(is(core.band_edge(&coin, false, true, now), 2.02));
    assert!(is(core.band_edge(&coin, true, true, now), 17.82));
    refs(&mut core, &coin, 8.0, 10.0);
    assert!(
        is(core.band_edge(&coin, false, true, now), 2.02),
        "a sell: the higher reference binds"
    );
    assert!(
        is(core.band_edge(&coin, true, true, now), 14.256),
        "a buy: the lower one"
    );
    // a price that is not read yet is no reference
    refs(&mut core, &coin, 0.0, 10.0);
    assert!(is(core.band_edge(&coin, true, true, now), 17.82));
    refs(&mut core, &coin, f64::NAN, 0.0);
    assert!(core.band_edge(&coin, true, true, now).is_none());
    let (cmd, asked) = core.band_gate(place(&core, &coin, 1, false, "0.0001", Tif::Ioc));
    assert!(asked.is_none(), "nothing to measure from: sent as asked");
    assert_eq!(price_of(&cmd), dec("0.0001"));
}

/// The gate moves an order only by a reference it knows to be live: a context the stream
/// delivered within the last minute. A price of unknown age (the market list's, read at the
/// start) or one that stopped arriving must not pull a close away from the book - inside a
/// corridor that is no longer there it would reach nothing, and the exchange would not say why.
/// Such an order goes as it was priced; if the exchange refuses it for the corridor, the answer
/// is priced from whatever reference the desk has.
#[test]
fn the_gate_prices_from_a_live_reference_only() {
    let (mut core, _rx, _ui, coin, _alt) = desk();
    let now = now_ms();
    assert_eq!(BAND_REF_FRESH_MS, 60_000);
    // the market list's context alone (its mark is about 10): the age is not known
    assert!(core.universe.get(&coin).unwrap().ctx.is_some());
    core.ctxs.remove(&coin);
    core.ctx_rx.remove(&coin);
    assert!(core.band_edge(&coin, false, true, now).is_none());
    let (cmd, asked) = core.band_gate(place(&core, &coin, 1, false, "0.5", Tif::Ioc));
    assert_eq!((price_of(&cmd), asked), (dec("0.5"), None), "sent as asked");
    // ... but the answer to a refusal is measured from it
    assert!(core.band_edge(&coin, false, false, now).is_some());

    // a context of the stream: live for a minute
    refs(&mut core, &coin, 10.0, 10.0);
    let arrived = core.ctx_rx[&coin];
    assert!(core
        .band_edge(&coin, false, true, arrived + 60_000)
        .is_some());
    assert!(core
        .band_edge(&coin, false, true, arrived + 60_001)
        .is_none());
    assert!(core
        .band_edge(&coin, false, false, arrived + 60_001)
        .is_some());
    let (cmd, asked) = core.band_gate(place(&core, &coin, 2, false, "0.5", Tif::Ioc));
    assert_eq!((price_of(&cmd), asked), (dec("2.02"), Some(dec("0.5"))));
    // the stream stopped delivering it two minutes ago
    core.ctx_rx.insert(coin.clone(), now_ms() - 120_000);
    let (cmd, asked) = core.band_gate(place(&core, &coin, 3, false, "0.5", Tif::Ioc));
    assert_eq!((price_of(&cmd), asked), (dec("0.5"), None), "sent as asked");
    // refused for the corridor: narrowed by the reference the desk has, and sent again
    core.exec_mode = ExecMode::Live;
    core.band_note_sent(
        Owner::Manual,
        &place(&core, &coin, 3, false, "0.5", Tif::Ioc),
    );
    let done = ExecDone {
        owner: Owner::Manual,
        req_id: 3,
        result: ExecResult::rejected(
            "Order price cannot be more than 80% away from the reference price",
        ),
        timing: Timing::default(),
        kind: "ioc",
        coin: coin.clone(),
        detail: String::new(),
    };
    assert!(core.band_resend(&done, now_ms()), "sent again");
    // the 80 % the desk knew was refused: it stays 3 % of the distance further inside
    assert_eq!(core.band_sent_px(3), Some(dec("2.2624")));
}

/// The gate of every IOC: outside the corridor it goes out at the edge, rounded into the
/// corridor - the same order otherwise. Inside it, and for a resting order (the trader's own
/// price), nothing moves. The log says what was asked.
#[test]
fn an_ioc_outside_the_corridor_goes_out_at_its_edge() {
    let (mut core, mut rx, mut page, coin, _alt) = desk();
    refs(&mut core, &coin, 10.0, 10.0);
    let (cmd, asked) = core.band_gate(place(&core, &coin, 1, false, "9.7", Tif::Ioc));
    assert!(asked.is_none());
    assert_eq!(price_of(&cmd), dec("9.7"));
    // a sell 81 % under the oracle
    let sell = place(&core, &coin, 2, false, "1.9", Tif::Ioc);
    let (cmd, asked) = core.band_gate(sell.clone());
    assert_eq!(asked, Some(dec("1.9")));
    assert_eq!(price_of(&cmd), dec("2.02"));
    let same = |a: &ExecCmd, b: &ExecCmd| match (a, b) {
        (
            ExecCmd::Place {
                req_id: r1,
                sz: s1,
                tif: t1,
                reduce_only: ro1,
                cloid: c1,
                is_buy: b1,
                ..
            },
            ExecCmd::Place {
                req_id: r2,
                sz: s2,
                tif: t2,
                reduce_only: ro2,
                cloid: c2,
                is_buy: b2,
                ..
            },
        ) => r1 == r2 && s1 == s2 && t1 == t2 && ro1 == ro2 && c1 == c2 && b1 == b2,
        _ => false,
    };
    assert!(same(&cmd, &sell), "only the price moved");
    // a buy 85 % over it
    let (cmd, asked) = core.band_gate(place(&core, &coin, 3, true, "18.5", Tif::Ioc));
    assert_eq!(asked, Some(dec("18.5")));
    assert_eq!(price_of(&cmd), dec("17.82"));
    // a resting order is the trader's own price
    for tif in [Tif::Gtc, Tif::Alo] {
        let (cmd, asked) = core.band_gate(place(&core, &coin, 4, false, "1.9", tif));
        assert!(asked.is_none());
        assert_eq!(price_of(&cmd), dec("1.9"));
    }
    let view = core.band_view(now_ms());
    assert_eq!(view["band_pct"], 80.0);
    assert_eq!(view["drift_pct"], 1.0);
    assert_eq!(view["clamped"], 2);
    assert_eq!(view["resent"], 0);
    let said: Vec<String> = core
        .alerts
        .iter()
        .filter(|a| a.message.contains("outside Hyperliquid's price corridor"))
        .map(|a| a.message.clone())
        .collect();
    assert_eq!(said.len(), 1, "said once in a while: {:?}", core.alerts);
    assert!(
        said[0].contains("price 1.9 is outside")
            && said[0].contains("80 % around mark 10 and oracle 10")
            && said[0].contains("sent at 2.02"),
        "{}",
        said[0]
    );
    // through the desk: the order is sent at the edge and the log says what was asked
    ioc(&mut core, &coin, false, "1.9", "6");
    run(&mut core, &mut rx);
    let row = core
        .exec_log
        .iter()
        .rev()
        .find(|e| e.kind == "ioc")
        .unwrap();
    assert!(
        row.detail.starts_with("SELL 6 @ 2.02")
            && row
                .detail
                .ends_with("(asked 1.9: outside the exchange's price corridor)"),
        "{}",
        row.detail
    );
    assert!(row.ok, "{}", row.result);
    core.push_state(now_ms());
    let state = pushed(&mut page, "state").pop().unwrap();
    assert_eq!(
        state["price_corridor"]["clamped"], 3,
        "{}",
        state["price_corridor"]
    );
}

/// An IOC the exchange refuses for its price goes again, narrower - three times, then the
/// refusal is its owner's and the desk says the position may still be open. Any other answer
/// ends the watch of that order.
#[test]
fn a_refused_ioc_goes_again_three_times_at_most() {
    let (mut core, _rx, _ui, coin, _alt) = desk();
    core.exec_mode = ExecMode::Live;
    refs(&mut core, &coin, 10.0, 10.0);
    let answered = |core: &mut Core, req_id: u64, result: ExecResult| {
        let done = ExecDone {
            owner: Owner::Manual,
            req_id,
            result,
            timing: Timing::default(),
            kind: "ioc",
            coin: coin.clone(),
            detail: String::new(),
        };
        core.band_resend(&done, now_ms())
    };
    let far = || ExecResult::rejected("Order price too far from oracle");
    let cmd = place(&core, &coin, 77, false, "9.7", Tif::Ioc);
    core.band_note_sent(Owner::Manual, &cmd);
    let mut last = dec("9.7");
    for round in 1..=BAND_RESENDS {
        assert!(answered(&mut core, 77, far()), "resend {round}");
        let now_at = core.band_view(now_ms())["narrowed"]
            .as_array()
            .unwrap()
            .len();
        assert_eq!(now_at, 1, "the market's corridor is narrower now");
        let sent = core.band_sent_px(77).expect("remembered until its answer");
        assert!(
            sent > last && sent < dec("10"),
            "nearer to the reference each time: {last} -> {sent}"
        );
        last = sent;
    }
    assert_eq!(core.band_view(now_ms())["resent"], u64::from(BAND_RESENDS));
    assert!(
        !answered(&mut core, 77, far()),
        "the fourth refusal is the owner's"
    );
    let said = critical(&core, "still refuses the IOC's price");
    assert_eq!(said.len(), 1, "{:?}", core.alerts);
    assert!(
        said[0].contains("after 3 narrower tries") && said[0].contains("STILL OPEN"),
        "{}",
        said[0]
    );
    assert!(core.band_sent_px(77).is_none(), "forgotten");
    assert!(!answered(&mut core, 77, far()), "nothing to send again");

    // another refusal is not the corridor's; a fill ends the watch
    core.band_note_sent(
        Owner::Manual,
        &place(&core, &coin, 78, false, "9.7", Tif::Ioc),
    );
    assert!(!answered(
        &mut core,
        78,
        ExecResult::rejected("Insufficient margin to place order. asset=1")
    ));
    assert!(core.band_sent_px(78).is_none());
    core.band_note_sent(
        Owner::Manual,
        &place(&core, &coin, 79, false, "9.7", Tif::Ioc),
    );
    let filled = ExecResult::Filled {
        oid: 5,
        total_sz: dec("1"),
        avg_px: dec("9.9"),
    };
    assert!(!answered(&mut core, 79, filled));
    assert!(!answered(&mut core, 79, far()), "its watch is over");
    // a resting order is never remembered
    core.band_note_sent(
        Owner::Manual,
        &place(&core, &coin, 80, false, "9.7", Tif::Gtc),
    );
    assert!(core.band_sent_px(80).is_none());
}

/// The exchange's own number is a fact: kept, priced inside at once. Its sentence about the open
/// interest cap makes the oracle itself the edge for a minute, on both sides.
#[test]
fn the_exchange_s_own_limit_is_kept_and_the_oracle_caps_at_an_open_interest_cap() {
    let (mut core, _rx, _ui, coin, _alt) = desk();
    core.exec_mode = ExecMode::Live;
    refs(&mut core, &coin, 10.0, 10.0);
    let now = now_ms();
    let is = |edge: Option<f64>, want: f64| edge.is_some_and(|edge| (edge - want).abs() < 1e-9);
    let answered = |core: &mut Core, req_id: u64, text: &str| {
        let done = ExecDone {
            owner: Owner::Manual,
            req_id,
            result: ExecResult::rejected(text),
            timing: Timing::default(),
            kind: "ioc",
            coin: coin.clone(),
            detail: String::new(),
        };
        core.band_resend(&done, now_ms())
    };
    core.band_note_sent(
        Owner::Manual,
        &place(&core, &coin, 1, false, "4.5", Tif::Ioc),
    );
    assert!(answered(
        &mut core,
        1,
        "Order price cannot be more than 50% away from the reference price"
    ));
    assert_eq!(core.band_sent_px(1), Some(dec("5.05")));
    assert!(is(core.band_edge(&coin, false, true, now), 5.05));
    assert!(is(core.band_edge(&coin, true, true, now), 14.85));
    let view = core.band_view(now);
    assert_eq!(
        view["narrowed"],
        json!([{ "coin": coin, "band_pct": 50.0, "at_oracle": false }])
    );
    // a looser number than the desk knows teaches nothing
    core.band_note_sent(Owner::Manual, &place(&core, &coin, 2, false, "9", Tif::Ioc));
    answered(
        &mut core,
        2,
        "Order price cannot be more than 95% away from the reference price",
    );
    assert!(is(core.band_edge(&coin, false, true, now), 5.05));

    core.band_note_sent(
        Owner::Manual,
        &place(&core, &coin, 3, false, "9.9", Tif::Ioc),
    );
    assert!(answered(
        &mut core,
        3,
        "Order rejected due to price more aggressive than oracle while at open interest cap"
    ));
    assert_eq!(core.band_sent_px(3), Some(dec("10")), "at the oracle");
    assert!(is(core.band_edge(&coin, false, true, now_ms()), 10.0));
    assert!(is(core.band_edge(&coin, true, true, now_ms()), 10.0));
    assert_eq!(core.band_view(now_ms())["narrowed"][0]["at_oracle"], true);
    // a minute later the number stays, the cap is gone
    let later = now_ms() + 61_000;
    assert!(is(core.band_edge(&coin, false, false, later), 5.05));
    assert_eq!(core.band_view(later)["narrowed"][0]["at_oracle"], false);
}

// ---- 1.4: what the desk asks the exchange over REST, and how often ----

/// Mainnet as the live session met it: the validator dex and ten HIP-3 dexes, each with a market.
fn eleven_dexes(core: &mut Core) -> Vec<String> {
    let mut markets = core.universe.markets.clone();
    let template = markets[1].clone();
    assert_eq!(template.dex, "xyz");
    let mut names = vec![String::new(), "xyz".to_string()];
    for k in 2..11u32 {
        let dex = format!("dex{k}");
        let mut market = template.clone();
        market.coin = format!("{dex}:COIN");
        market.name = market.coin.clone();
        market.dex = dex.clone();
        market.dex_index = k;
        market.asset_id = 100_000 + 10_000 * k;
        markets.push(market);
        names.push(dex);
    }
    core.universe = Universe::from_markets(markets);
    core.universe.dexs = names
        .iter()
        .enumerate()
        .map(|(index, name)| hip3::DexInfo {
            name: name.clone(),
            full_name: name.clone(),
            deployer: None,
            index: index as u32,
            loaded: true,
        })
        .collect();
    assert_eq!(core.account_dexs(), names);
    names
}

fn position_on(coin: &str) -> PositionView {
    PositionView {
        coin: coin.into(),
        szi: "1".into(),
        entry_px: 10.0,
        mark_px: None,
        notional: None,
        upnl: None,
        realized: None,
        realized_open: None,
        margin_used: None,
        liquidation_px: None,
        leverage: None,
        cross: None,
        adl_index: None,
        adl_rank: None,
    }
}

fn order_on(coin: &str, oid: u64, t_ms: u64) -> OrderView {
    OrderView {
        oid,
        coin: coin.into(),
        is_buy: true,
        px: "1".into(),
        sz: "1".into(),
        orig_sz: "1".into(),
        owner: "manual".into(),
        reduce_only: false,
        t_ms,
        trigger_px: None,
        tpsl: None,
        cloid: None,
    }
}

/// One account snapshot asked at `at` and answered: (the dexes it asked, whether it read the whole
/// account, what it weighs - 2 a dex, 2 for the spot wallet, 20 when the address budget is asked
/// too). `failed`: dexes whose read got no answer.
fn snapshot(core: &mut Core, full: bool, at: u64, failed: &[&str]) -> (Vec<String>, bool, u32) {
    let (asked, cold, whole, _) = core.account_scope(full, at);
    let rate = core.rate_read_due(at);
    assert_eq!(
        asked.len() + cold.len(),
        core.account_dexs().len(),
        "every dex is read or remembered"
    );
    core.account_seq += 1;
    let read: Vec<String> = asked
        .iter()
        .filter(|dex| !failed.contains(&dex.as_str()))
        .cloned()
        .collect();
    let mut update = AccountUpdate {
        seq: core.account_seq,
        requested_ms: at,
        positions: Vec::new(),
        complete: read.len() == asked.len(),
        full: whole,
        rate_asked: rate,
        states: read
            .iter()
            .map(|dex| (dex.clone(), json!({ "dex": dex })))
            .collect(),
        read_dexs: read,
        account_value: None,
        withdrawable: None,
        rate_used: None,
        rate_cap: None,
        rate_cum_vlm: None,
        balance: None,
        state_ms: HashMap::new(),
    };
    core.account_read_noted(&mut update);
    let weight = 2 * asked.len() as u32 + 2 + if rate { 20 } else { 0 };
    (asked, whole, weight)
}

/// The account of the live session: eleven dexes, everything it has on the validator dex. Read
/// whole every 5 s (v1.1.4) a snapshot weighed 44 and the minute 528 of the IP address's 1200. Now
/// the whole account is read every 30 s, the dexes it has something on every 5 s, the address
/// budget once a minute: 108. A position, an order, a fill or the chart on another dex makes that
/// dex one of those read every time.
#[test]
fn the_account_is_read_whole_in_turns_and_where_it_is_active_in_between() {
    let (mut core, _rx, _ui, leader, _alt) = desk();
    eleven_dexes(&mut core);
    core.selected = leader.clone();
    core.rate_cap = Some(1_200);
    assert_eq!(
        (ACCOUNT_FULL_EVERY_MS, RATE_READ_EVERY_MS),
        (30_000, 60_000)
    );
    let t0 = now_ms();
    let validator = [String::new()];
    let mut minute = 0;
    for tick in 0..12u64 {
        let (asked, whole, weight) = snapshot(&mut core, false, t0 + tick * 5_000, &[]);
        match tick {
            0 => assert_eq!((asked.len(), whole, weight), (11, true, 44), "the first"),
            6 => assert_eq!((asked.len(), whole, weight), (11, true, 24), "30 s on"),
            _ => assert_eq!(
                (&asked[..], whole, weight),
                (&validator[..], false, 4),
                "tick {tick}"
            ),
        }
        minute += weight;
    }
    assert_eq!(minute, 108, "of 1200; v1.1.4 spent 12 x 44 = 528");
    // the next minute is the same: nothing adds up
    let again: u32 = (12..24u64)
        .map(|tick| snapshot(&mut core, false, t0 + tick * 5_000, &[]).2)
        .sum();
    assert_eq!(again, 108);
    assert!(
        snapshot(&mut core, false, t0 + 120_000, &[]).1,
        "the turn of the whole account"
    );
    let mut at = t0 + 121_000; // a second after it

    // a position on another dex: read every time
    core.live_positions.push(position_on("dex5:COIN"));
    assert_eq!(snapshot(&mut core, false, at, &[]).0, ["", "dex5"]);
    core.live_positions.clear();
    assert_eq!(snapshot(&mut core, false, at, &[]).0, [""]);
    // an order there, resting or on its way
    core.live_orders.insert(7, order_on("dex6:COIN", 7, at));
    core.placing
        .insert((Owner::Manual, 8), order_on("dex8:COIN", 8, at));
    assert_eq!(snapshot(&mut core, false, at, &[]).0, ["", "dex6", "dex8"]);
    core.live_orders.clear();
    core.placing.clear();
    // the market on the chart
    core.selected = "xyz:SOAK1".into();
    assert_eq!(snapshot(&mut core, false, at, &[]).0, ["", "xyz"]);
    core.selected = leader.clone();
    // a fill seen on a dex (or an order sent to it): for ten minutes
    core.poll.touch("dex7", at);
    assert_eq!(snapshot(&mut core, false, at + 1_000, &[]).0, ["", "dex7"]);
    // what must know everything asks for everything, whenever
    let (asked, whole, _) = snapshot(&mut core, true, at + 2_000, &[]);
    assert_eq!((asked.len(), whole), (11, true));
    at += 2_000;
    assert!(snapshot(&mut core, false, at + 599_000, &[]).1, "its turn");
    assert_eq!(
        snapshot(&mut core, false, at + 600_500, &[]).0,
        [""],
        "the fill is old"
    );
    at += 600_500;
    // a change of the account's mode asks for the whole account once
    core.poll.full_account_wanted = true;
    assert!(snapshot(&mut core, false, at + 1_000, &[]).1);
    assert!(!snapshot(&mut core, false, at + 2_000, &[]).1);
    // a whole read that failed on a dex is asked again with the next snapshot, not 30 s later
    let (asked, whole, _) = snapshot(&mut core, true, at + 3_000, &["dex9"]);
    assert_eq!((asked.len(), whole), (11, true));
    let (asked, whole, _) = snapshot(&mut core, false, at + 8_000, &[]);
    assert_eq!((asked.len(), whole), (11, true), "asked again");
    assert_eq!(snapshot(&mut core, false, at + 13_000, &[]).0, [""]);
    let polls = core.poll_view(at + 13_000);
    assert_eq!(polls["dexs"], 11);
    assert_eq!(polls["hot_dexs"], json!([""]));
    assert!(
        polls["account_reads"]["hot"].as_u64().unwrap() > 20,
        "{polls}"
    );
}

/// A dex that was never read is read with the very next snapshot, whatever was asked: nothing is
/// added up from a state the desk never had.
#[test]
fn a_dex_never_read_is_read_before_anything_is_remembered_for_it() {
    let (mut core, _rx, _ui, leader, _alt) = desk();
    eleven_dexes(&mut core);
    core.selected = leader;
    let t0 = now_ms();
    // the first whole read got no answer from two dexes
    let (_, whole, _) = snapshot(&mut core, false, t0, &["dex3", "dex4"]);
    assert!(whole);
    core.poll.full_account_wanted = false; // even without the retry of a failed whole read
    let (asked, whole, _) = snapshot(&mut core, false, t0 + 5_000, &[]);
    assert_eq!(asked, ["", "dex3", "dex4"]);
    assert!(!whole);
    assert_eq!(snapshot(&mut core, false, t0 + 10_000, &[]).0, [""]);
}

/// The address budget: asked with every snapshot until it is known and while it is low (the
/// desk resumes on the answer that shows room again), once a minute otherwise - and a snapshot
/// that did not ask leaves what is known of it alone.
#[test]
fn the_address_budget_is_asked_once_a_minute_while_it_has_room() {
    let (mut core, _rx, _ui, _leader, _alt) = desk();
    let t0 = now_ms();
    assert!(core.rate_read_due(t0), "not known yet");
    assert!(core.rate_read_due(t0 + 5_000), "still not known");
    let answer = |seq: u64, asked: bool, used: Option<u64>| AccountUpdate {
        seq,
        requested_ms: now_ms(),
        positions: Vec::new(),
        read_dexs: vec![String::new()],
        complete: true,
        full: false,
        rate_asked: asked,
        states: Vec::new(),
        account_value: None,
        withdrawable: None,
        rate_used: used,
        rate_cap: used.map(|_| 10_000),
        rate_cum_vlm: None,
        balance: None,
        state_ms: HashMap::new(),
    };
    core.handle(CoreMsg::Account(answer(1, true, Some(100))));
    assert_eq!((core.rate_used, core.rate_cap), (Some(100), Some(10_000)));
    assert!(!core.rate_read_due(t0 + 10_000));
    assert!(!core.rate_read_due(t0 + 64_999));
    assert!(core.rate_read_due(t0 + 65_000), "a minute after the last");
    assert!(!core.rate_read_due(t0 + 70_000));
    // a snapshot that did not ask changes nothing of it
    core.handle(CoreMsg::Account(answer(2, false, None)));
    assert_eq!((core.rate_used, core.rate_cap), (Some(100), Some(10_000)));
    assert_eq!(core.limiter.view(now_ms()).budget_left, Some(9_900));
    // one that asked and got no answer says so, as before
    core.handle(CoreMsg::Account(answer(3, true, None)));
    assert_eq!(core.rate_used, None);
    // low: with every snapshot again
    core.handle(CoreMsg::Account(answer(4, true, Some(9_995))));
    assert!(!core.limiter.has_headroom(now_ms()));
    assert!(core.rate_read_due(t0 + 75_000));
    assert!(core.rate_read_due(t0 + 80_000));
}

/// A LIVE desk in a crowded minute leaves the room to its positions and asks for the budget later, and after five minutes
/// all the same: another program on the address spends of it too.
#[test]
fn the_address_budget_waits_in_a_crowded_minute_and_no_longer_than_five() {
    let (mut core, _rx, _ui, _leader, _alt) = desk();
    core.client = Arc::new(
        HlClient::with_test_endpoint(Network::Testnet, "http://127.0.0.1:9/budget").unwrap(),
    );
    core.exec_mode = ExecMode::Live;
    let t0 = now_ms();
    assert!(core.rate_read_due(t0));
    (core.rate_used, core.rate_cap) = (Some(100), Some(10_000));
    let host = core.client.host_key();
    let crowded = |at: u64| hl_core::client::ip_weight::note(&host, 800, at);
    crowded(t0 + 70_000);
    assert!(!core.rate_read_due(t0 + 70_000), "it waits");
    crowded(t0 + 290_000);
    assert!(!core.rate_read_due(t0 + 290_000), "it waits still");
    assert!(core.rate_read_due(t0 + 300_000), "five minutes are enough");
    assert!(!core.rate_read_due(t0 + 310_000));
    assert!(core.rate_read_due(t0 + 400_000), "a calm minute: as ever");
}

/// The periodic re-sync and the doubts about an order of ours read the open orders of the dexes
/// the desk works on (20 of weight a dex): every dex at the start, on a reconnect, while a gap of
/// the stream is open and once in ten minutes. The answer of such a re-sync is read for its
/// dexes only - an order on a dex it did not ask stays listed - and it never closes a gap.
#[test]
fn a_periodic_re_sync_reads_the_dexes_the_desk_works_on() {
    let (mut core, _rx, _ui, leader, _alt) = desk();
    eleven_dexes(&mut core);
    core.selected = leader.clone();
    assert_eq!(RESYNC_FULL_EVERY_MS, 600_000);
    let t0 = now_ms();
    let (dexs, scope) = core.resync_scope(false, t0);
    assert_eq!((dexs.len(), scope), (11, None), "the first reads every dex");
    let validator = Some(HashSet::from([String::new()]));
    let (dexs, scope) = core.resync_scope(false, t0 + 60_000);
    assert_eq!(dexs, [""]);
    assert_eq!(scope, validator);
    // an order on another dex makes it one of them
    core.live_orders.insert(7, order_on("dex4:COIN", 7, t0));
    assert_eq!(core.resync_scope(false, t0 + 120_000).0, ["", "dex4"]);
    core.live_orders.clear();
    // asked whole (the start, a reconnect)
    assert_eq!(
        core.resync_scope(true, t0 + 130_000),
        (core.account_dexs(), None)
    );
    // a gap of the stream is open: every dex, whatever was asked
    core.gap_started_ms = Some(t0);
    assert_eq!(core.resync_scope(false, t0 + 140_000).1, None);
    core.gap_started_ms = None;
    // ten minutes after the last whole one: every dex again
    assert_eq!(core.resync_scope(false, t0 + 739_999).1, validator);
    assert_eq!(core.resync_scope(false, t0 + 740_000).1, None);
    assert_eq!(core.resync_scope(false, t0 + 745_000).1, validator);

    // the answer of a re-sync of one dex
    let answer = |dexs: Option<HashSet<String>>| ResyncSnapshot {
        reason: "periodic check",
        requested_ms: now_ms(),
        expected: Vec::new(),
        orders: Some(Vec::new()),
        fills: Some(Vec::new()),
        dexs,
    };
    let old = t0 - 60_000;
    core.live_orders.insert(1, order_on(&leader, 1, old));
    core.live_orders.insert(2, order_on("dex4:COIN", 2, old));
    core.live_orders.insert(3, order_on("xyz:SOAK1", 3, old));
    core.on_resync(answer(Some(HashSet::from([
        String::new(),
        "xyz".to_string(),
    ]))));
    let mut asked = core.orders_asked_about().1;
    asked.sort_unstable();
    assert_eq!(
        asked,
        [1, 3],
        "asked about where it was read, not where it was not"
    );
    let canceled = json!({ "status": "order", "order": { "status": "canceled", "order": { "origSz": "1", "sz": "1" } } });
    core.exchange_says_of_the_missing(0, canceled);
    let mut left: Vec<u64> = core.live_orders.keys().copied().collect();
    left.sort_unstable();
    assert_eq!(left, [2], "gone where it was read, kept where it was not");
    // an engine the desk cannot place on a dex that was read is not judged by such an answer
    let read = HashSet::from([String::new()]);
    assert!(!core.owner_on(Owner::Chase(999), &read));
    // a gap is closed by the orders of every dex only
    core.ws_connected = true;
    core.connected_ms = now_ms() - 1_000;
    core.gap_started_ms = Some(now_ms() - 5_000);
    core.on_resync(answer(validator.clone()));
    assert!(core.gap_started_ms.is_some(), "one dex covers no gap");
    assert!(core.live_orders.contains_key(&2));
    core.on_resync(answer(None));
    assert!(core.gap_started_ms.is_none());
    assert_eq!(
        core.orders_asked_about().1,
        [2],
        "read whole: asked about everywhere"
    );
}

/// The REST check of CANCEL ALL / FLATTEN ALL reads the open orders of every dex (220 of weight
/// on mainnet's eleven) when no whole read is a minute old - and otherwise, while the order
/// stream has been up since that read, the dexes the account has something on now or had when
/// the button was pressed. A later look of the same check reads where something was left.
#[test]
fn the_kill_switch_looks_at_every_dex_once_a_minute_and_where_the_press_was_in_between() {
    let (mut core, _rx, _ui, leader, _alt) = desk();
    eleven_dexes(&mut core);
    core.selected = leader;
    assert_eq!(ORDERS_KNOWN_MS, 60_000);
    let now = now_ms();
    let nowhere = HashSet::new();
    core.ws_connected = true;
    core.connected_ms = now - 600_000;
    // nothing was read whole yet
    assert_eq!(core.orders_known_ms(now), None);
    let (dexs, whole, reach) = core.sweep_scope(None, &nowhere, now);
    assert_eq!((dexs.len(), whole, reach), (11, true, None));
    // read whole 12 s ago, the stream up since
    core.poll.orders_read_whole(now - 12_000);
    let (dexs, whole, reach) = core.sweep_scope(None, &nowhere, now);
    assert_eq!(dexs, [""]);
    assert!(!whole);
    assert_eq!(
        reach.as_deref(),
        Some("1 of 11 dexes asked: the others were read 12 s ago and the order stream has been up since")
    );
    // ... and where the account had something when the button was pressed
    let pressed = HashSet::from(["dex3".to_string()]);
    assert_eq!(core.sweep_scope(None, &pressed, now).0, ["", "dex3"]);
    // a position on another dex now
    core.live_positions.push(position_on("dex5:COIN"));
    assert_eq!(
        core.sweep_scope(None, &pressed, now).0,
        ["", "dex3", "dex5"]
    );
    core.live_positions.clear();
    // the read is a minute old
    assert!(!core.sweep_scope(None, &nowhere, now + 47_999).1);
    assert!(core.sweep_scope(None, &nowhere, now + 48_000).1);
    // the stream came back after the read: it may have missed an order
    core.connected_ms = now - 5_000;
    assert!(core.sweep_scope(None, &nowhere, now).1);
    core.connected_ms = now - 600_000;
    core.gap_started_ms = Some(now - 1_000);
    assert!(core.sweep_scope(None, &nowhere, now).1, "a gap is open");
    core.gap_started_ms = None;
    core.ws_connected = false;
    assert!(
        core.sweep_scope(None, &nowhere, now).1,
        "the stream is down"
    );
    core.ws_connected = true;
    assert!(!core.sweep_scope(None, &nowhere, now).1);
    // a later look of the same check: where something was left
    let (dexs, whole, reach) = core.sweep_scope(Some(vec!["dex9".into()]), &nowhere, now);
    assert_eq!(
        (dexs, whole, reach),
        (vec!["dex9".to_string()], false, None)
    );
    // left on a dex the desk no longer lists: every dex
    let (dexs, whole, _) = core.sweep_scope(Some(vec!["gone".into()]), &nowhere, now);
    assert_eq!((dexs.len(), whole), (11, true));
    let polls = core.poll_view(now);
    assert_eq!(polls["orders_known_s"], 12);
    assert!(
        polls["sweep_looks"]["scoped"].as_u64().unwrap() >= 4,
        "{polls}"
    );
}

/// The role of the account, its agent's approval and its builder fee cost 160 of weight a read
/// (two `userRole` at 60, two more reads at 20). Up to v1.1.4 that was asked every minute for
/// the life of the desk; with all three in order it is asked every five minutes.
#[test]
fn the_role_and_the_approvals_are_asked_rarely_once_they_are_in_order() {
    let (mut core, _rx, _ui, _leader, _alt) = desk();
    assert_eq!(ONBOARDING_SETTLED_EVERY_MS, 300_000);
    assert!(!core.onboarding_settled(), "the role is not known yet");
    core.account_role = AccountRole::Master;
    let fee_needed = core.builder.is_active() && core.builder.address.is_some();
    let enough = u64::from(core.builder.max_tenths_bps());
    assert_eq!(core.onboarding_settled(), !fee_needed);
    core.approved_tenths = Some(enough);
    assert!(core.onboarding_settled());
    if fee_needed && enough > 0 {
        core.approved_tenths = Some(enough - 1);
        assert!(
            !core.onboarding_settled(),
            "the builder fee is not authorized in full"
        );
        core.approved_tenths = Some(enough);
    }
    // an agent that is not approved (or not checked yet) keeps the minute
    core.agent = Some(Arc::new(Wallet::random()));
    assert!(!core.onboarding_settled());
    core.agent_approved = Some(false);
    assert!(!core.onboarding_settled());
    core.agent_approved = Some(true);
    assert!(core.onboarding_settled());
    assert_eq!(core.poll_view(now_ms())["onboarding_settled"], true);
}

// ---- 1.5: paper as live ----

/// An exchange stop-loss is an emergency close and carries no builder code, live and in paper.
/// Up to v1.1.4 the paper exchange charged the builder fee on it all the same: the stop fires
/// on a book frame, and the frame knows only the market's schedule. Now the fill of a fired
/// stop-loss costs the taker fee alone, and a take-profit, which keeps its code, pays both.
#[test]
fn a_paper_stop_loss_fires_without_a_builder_fee() {
    let fired = |tpsl: Tpsl| -> (f64, f64) {
        let (mut core, mut rx, _ui, coin, _alt) = desk();
        let fees = core.paper_fees(&coin);
        core.send_ioc(Owner::Manual, &coin, true, dec("5"), false)
            .unwrap();
        run(&mut core, &mut rx);
        assert_eq!(core.position_of(&coin), dec("5"));
        let paid_before = core.paper.positions()[&coin].fees;
        // a stop under the market, a take-profit above it
        let (trigger_px, limit_px, mid) = match tpsl {
            Tpsl::Sl => ("9.5", "8.5", 9.4),
            Tpsl::Tp => ("10.5", "9.5", 10.6),
        };
        let asset = core.universe.get(&coin).unwrap().asset_id;
        core.exec(
            Owner::Manual,
            ExecCmd::PlaceTrigger {
                req_id: 77,
                coin: coin.clone(),
                asset,
                is_buy: false,
                trigger_px: dec(trigger_px),
                limit_px: dec(limit_px),
                sz: dec("5"),
                tpsl,
                reduce_only: true,
                cloid: make_cloid(0, ONE_CLICK_LEG, 77),
            },
        );
        run(&mut core, &mut rx);
        assert_eq!(core.paper.triggers().count(), 1, "the trigger rests");
        let book = synthetic_book(&coin, mid, 3);
        let bid = to_f64(book.best_bid().unwrap().px);
        core.on_ws(WsEvent::Book(book));
        run(&mut core, &mut rx);
        assert!(core.position_of(&coin).is_zero(), "{tpsl:?} fired");
        let paid = core.paper.positions()[&coin].fees - paid_before;
        // the fee of the closing fill as a fraction of its notional, beside the market's rates
        (paid / (5.0 * bid), fees.taker + fees.builder)
    };
    let (stop_rate, full) = fired(Tpsl::Sl);
    let (take_rate, _) = fired(Tpsl::Tp);
    let builder = {
        let (core, _rx, _ui, coin, _alt) = desk();
        core.paper_fees(&coin).builder
    };
    if builder > 0.0 {
        assert!(
            (stop_rate - (full - builder)).abs() < 1e-9,
            "the taker fee alone on a stop-loss: {stop_rate} of {full}"
        );
        // since 1.3 no trigger order carries the code: a take-profit pays the taker fee alone too
        assert!(
            (take_rate - (full - builder)).abs() < 1e-9,
            "the taker fee alone on a take-profit: {take_rate} of {full}"
        );
    } else {
        // a build without a builder address charges none anywhere
        assert!((stop_rate - full).abs() < 1e-9 && (take_rate - full).abs() < 1e-9);
        let _ = builder;
    }
    println!("builder rate {builder}, stop-loss {stop_rate}, take-profit {take_rate}");
}
