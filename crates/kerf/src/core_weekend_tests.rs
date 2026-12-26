// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The weekend schedule on the desk core: the switch on the tick, the execution-log lines and
//! alerts, the aggregated-book subscription that follows the depth window, the state the page
//! counts down from, and a restart in the middle of the window.

use super::*;
use hl_engines::hip3_guard::{GuardStatus, Hip3Guard, WeekendMode};

const HOUR: u64 = 3_600_000;
/// Friday 2026-11-27 20:45 UTC and Sunday 2026-11-29 22:15 UTC: the default window.
const FRIDAY_START: u64 = 1_795_812_300_000;
const SUNDAY_END: u64 = 1_795_990_500_000;
const SATURDAY_NOON: u64 = FRIDAY_START + 15 * HOUR + 15 * 60_000;

/// The user's own Friday settings: thresholds no profile has, and the schedule on.
fn friday_settings() -> GuardConfig {
    GuardConfig {
        oracle_warn_pct: 0.7,
        oracle_trip_pct: 1.4,
        depth_window_pct: 0.05,
        recover_ms: 15_000,
        weekend_mode: WeekendMode::Auto,
        ..GuardConfig::default()
    }
}

fn weekend_rows(core: &Core) -> Vec<String> {
    core.exec_log
        .iter()
        .filter(|e| e.kind == "weekend")
        .map(|e| {
            assert_eq!(
                (e.owner.as_str(), e.coin.as_str(), e.ok),
                ("guard", "", true)
            );
            format!("{} -> {}", e.detail, e.result)
        })
        .collect()
}

fn alerts(core: &Core, level: AlertLevel) -> Vec<String> {
    core.alerts
        .iter()
        .filter(|a| a.level == level)
        .map(|a| a.message.clone())
        .collect()
}

/// The latest state frame the page would get.
fn state(core: &Core, ui: &mut broadcast::Receiver<Arc<str>>) -> Value {
    while ui.try_recv().is_ok() {}
    core.push_state(now_ms());
    loop {
        match ui.try_recv() {
            Ok(text) => {
                let frame: Value = serde_json::from_str(&text).unwrap();
                if frame["t"] == "state" {
                    return frame;
                }
            }
            Err(broadcast::error::TryRecvError::Lagged(_)) => {}
            Err(error) => panic!("no state frame: {error}"),
        }
    }
}

/// A watched market with a book, so that the guard's aggregated-book subscription exists.
fn watching() -> (
    Core,
    mpsc::UnboundedReceiver<CoreMsg>,
    broadcast::Receiver<Arc<str>>,
    String,
) {
    let (mut core, rx, ui) = offline_core(8);
    let coin = core.universe.markets[1].coin.clone();
    core.on_ws(WsEvent::Book(synthetic_book(&coin, 17.3, 3)));
    core.on_api(ApiRequest::GuardWatch {
        coin: coin.clone(),
        on: true,
    })
    .unwrap();
    (core, rx, ui, coin)
}

/// The whole weekend on the desk: a line when AUTO is turned on, a line and a quiet alert at
/// each automatic switch, the aggregated book subscribed again for each depth window, and the
/// user's own thresholds back afterwards, unchanged.
#[test]
fn weekend_switches_log_and_alert() {
    let (mut core, _rx, _ui, coin) = watching();
    let own = friday_settings();
    let strict = own.in_force(true);
    core.weekend_tick(FRIDAY_START - HOUR);
    assert!(weekend_rows(&core).is_empty(), "the mode is off");
    let answer = core.on_api(ApiRequest::GuardConfig(own.clone())).unwrap();
    assert_eq!(answer["config"], json!(own));
    assert_eq!(answer["settings"], json!(own));
    assert_eq!(
        (
            &answer["weekend"]["strict"],
            &answer["weekend"]["next_change_ms"]
        ),
        (&json!(false), &json!(FRIDAY_START))
    );
    assert_eq!(
        weekend_rows(&core),
        ["weekend AUTO on: WEEKEND STRICT every week from Fri 20:45 to Sun 22:15 UTC -> starts Fri 20:45 UTC"]
    );
    assert_eq!(
        core.coarse_subs.get(&coin),
        Some(&depth_sig_figs(17.3, 0.05))
    );
    assert_ne!(depth_sig_figs(17.3, 0.05), depth_sig_figs(17.3, 1.0));

    core.weekend_tick(FRIDAY_START - 1);
    assert_eq!(weekend_rows(&core).len(), 1);
    assert_eq!(core.guard.config(), &own);
    core.weekend_tick(FRIDAY_START);
    let opened = "WEEKEND STRICT in force: the weekend window opened (Fri 20:45 - Sun 22:15 UTC)";
    assert_eq!(
        weekend_rows(&core)[1..],
        [format!("{opened} -> until Sun 22:15 UTC")]
    );
    assert_eq!(
        alerts(&core, AlertLevel::Info),
        [format!("HIP-3 Guard: {opened} - until Sun 22:15 UTC")]
    );
    assert_eq!(core.guard.config(), &strict);
    assert_eq!(core.guard.settings(), &own);
    assert_eq!(
        core.coarse_subs.get(&coin),
        Some(&depth_sig_figs(17.3, 1.0)),
        "WEEKEND STRICT's 1% window"
    );
    // The ticks of the weekend say nothing more.
    for tick in [
        FRIDAY_START + 50,
        SATURDAY_NOON,
        SUNDAY_END - 50,
        SUNDAY_END - 1,
    ] {
        core.weekend_tick(tick);
    }
    assert_eq!(weekend_rows(&core).len(), 2);
    core.weekend_tick(SUNDAY_END);
    let closed =
        "custom thresholds back in force: the weekend window closed (Fri 20:45 - Sun 22:15 UTC)";
    assert_eq!(
        weekend_rows(&core)[2..],
        [format!("{closed} -> WEEKEND STRICT again Fri 20:45 UTC")]
    );
    assert_eq!(alerts(&core, AlertLevel::Info).len(), 2);
    assert_eq!(core.guard.config(), &own, "Friday's thresholds, unchanged");
    assert_eq!(
        core.coarse_subs.get(&coin),
        Some(&depth_sig_figs(17.3, 0.05))
    );
    core.weekend_tick(SUNDAY_END + 50);
    assert_eq!(weekend_rows(&core).len(), 3);
    assert!(alerts(&core, AlertLevel::Critical).is_empty());
    assert_eq!(core.guard.snapshot().trips, 0);

    // AUTO off: a line, no alert.
    let answer = core
        .on_api(ApiRequest::GuardConfig(GuardConfig {
            weekend_mode: WeekendMode::Off,
            ..own.clone()
        }))
        .unwrap();
    assert_eq!(answer["weekend"]["next_change_ms"], Value::Null);
    assert_eq!(
        weekend_rows(&core)[3..],
        ["weekend AUTO off: the calendar is ignored -> custom thresholds in force"]
    );
    assert_eq!(alerts(&core, AlertLevel::Info).len(), 2);
}

/// A market that is tripped when the window opens: the switch cancels nothing, alarms nothing
/// and lifts nothing. The market stays paused and reduce-only until the guard stands down.
#[test]
fn switch_leaves_a_tripped_market_alone() {
    let (mut core, mut rx, _ui, coin) = watching();
    core.weekend_tick(FRIDAY_START - HOUR);
    core.on_api(ApiRequest::GuardConfig(GuardConfig {
        protective_mode: true,
        weekend_mode: WeekendMode::Auto,
        ..GuardConfig::default()
    }))
    .unwrap();
    let gap = |pct: f64| WsEvent::AssetCtx {
        coin: coin.clone(),
        ctx: AssetCtx {
            mark_px: 17.3,
            oracle_px: 17.3 / (1.0 + pct / 100.0),
            mid_px: Some(17.3),
            ..AssetCtx::default()
        },
    };
    // 1.2% off the oracle trips STANDARD.
    core.on_ws(gap(1.2));
    pump(&mut core, &mut rx);
    assert!(core.paused.contains(&coin) && core.reduce_only.contains(&coin));
    let (rows, critical) = (
        core.exec_log.len(),
        alerts(&core, AlertLevel::Critical).len(),
    );
    assert_eq!(critical, 1);
    core.weekend_tick(FRIDAY_START);
    pump(&mut core, &mut rx);
    assert_eq!(
        core.exec_log.len(),
        rows + 1,
        "the switch's own line and nothing else"
    );
    assert_eq!(alerts(&core, AlertLevel::Critical).len(), critical);
    assert!(core.paused.contains(&coin) && core.reduce_only.contains(&coin));
    let snapshot = core.guard.snapshot();
    assert_eq!(
        (snapshot.coins[0].status, snapshot.trips),
        (GuardStatus::Tripped, 1)
    );
    // 0.7% would be calm for STANDARD; under WEEKEND STRICT it holds the trip.
    core.on_ws(gap(0.7));
    pump(&mut core, &mut rx);
    assert!(core.guard.snapshot().coins[0]
        .reasons
        .iter()
        .any(|r| r.contains("limit 0.60%")));
    core.weekend_tick(SUNDAY_END);
    pump(&mut core, &mut rx);
    assert!(core.paused.contains(&coin) && core.reduce_only.contains(&coin));
    assert_eq!(core.guard.snapshot().trips, 1);
    assert_eq!(alerts(&core, AlertLevel::Critical).len(), critical);
}

/// The desk restarts on Saturday. What was saved on Friday are the user's own thresholds (also
/// after a switch was flipped during the weekend, sent back with the thresholds in force): the
/// new core starts on them, switches to WEEKEND STRICT on its first tick, says so once, and gives
/// them back on Sunday.
#[test]
fn restart_inside_the_window() {
    let (mut core, _rx, _ui, _coin) = watching();
    core.weekend_tick(FRIDAY_START - HOUR);
    core.on_api(ApiRequest::GuardConfig(friday_settings()))
        .unwrap();
    core.weekend_tick(FRIDAY_START + HOUR);
    // The page flips "protective mode" during the weekend: it sends the settings in force back.
    let mut sent = core.guard.config().clone();
    sent.protective_mode = true;
    let next = hl_engines::hip3_guard::weekend::edit_settings(core.guard.settings(), &sent, true);
    let answer = core.on_api(ApiRequest::GuardConfig(next)).unwrap();
    let saved: GuardConfig = serde_json::from_value(answer["settings"].clone()).unwrap();
    assert_eq!(
        saved,
        GuardConfig {
            protective_mode: true,
            ..friday_settings()
        },
        "kerf.toml gets the user's thresholds, not WEEKEND STRICT's"
    );
    assert_eq!(answer["config"]["oracle_trip_pct"], 0.6);
    assert_eq!(answer["config"]["protective_mode"], true);

    let (mut restarted, _rx, mut ui) = offline_core(8);
    restarted.guard = Hip3Guard::new(saved.clone());
    assert_eq!(
        state(&restarted, &mut ui)["guard"]["weekend"]["next_change_ms"],
        Value::Null,
        "before the first tick there is no clock to count from"
    );
    restarted.weekend_tick(SATURDAY_NOON);
    assert_eq!(
        weekend_rows(&restarted),
        ["WEEKEND STRICT in force: the desk started inside the weekend window (Fri 20:45 - Sun 22:15 UTC) -> until Sun 22:15 UTC"]
    );
    assert!(
        restarted.alerts.is_empty(),
        "a start is no event to be alerted about"
    );
    assert_eq!(restarted.guard.config(), &saved.in_force(true));
    assert_eq!(restarted.guard.settings(), &saved);
    restarted.weekend_tick(SATURDAY_NOON + 50);
    assert_eq!(weekend_rows(&restarted).len(), 1);
    restarted.weekend_tick(SUNDAY_END);
    assert_eq!(restarted.guard.config(), &saved);
    assert_eq!(weekend_rows(&restarted).len(), 2);
    // A desk started outside the window says nothing.
    let (mut weekday, _rx, _ui) = offline_core(8);
    weekday.guard = Hip3Guard::new(saved);
    weekday.weekend_tick(FRIDAY_START - HOUR);
    assert!(weekend_rows(&weekday).is_empty() && weekday.alerts.is_empty());
}

/// Thresholds and switches sent by a client are put onto the user's own settings by what the
/// guard has in force, not by another reading of the clock: WEEKEND STRICT sent back while it is
/// in force (also while the guard holds it over a clock that stepped back a little) changes a
/// switch only; sent while it is not, it asks for it (ON); other thresholds end ON.
#[test]
fn sent_settings_follow_the_guard_not_the_clock() {
    let (mut core, _rx, _ui, _coin) = watching();
    let own = friday_settings();
    core.weekend_tick(FRIDAY_START - HOUR);
    core.on_api(ApiRequest::GuardConfig(own.clone())).unwrap();
    core.weekend_tick(FRIDAY_START + 30_000);
    // The clock steps back a minute, out of the window: the guard keeps WEEKEND STRICT.
    core.weekend_tick(FRIDAY_START - 30_000);
    assert_eq!(core.guard.config(), &own.in_force(true));
    let mut sent = core.guard.config().clone();
    sent.auto_cancel = !sent.auto_cancel;
    let answer = core.on_api(ApiRequest::GuardEdit(sent)).unwrap();
    let flipped = GuardConfig {
        auto_cancel: !own.auto_cancel,
        ..own.clone()
    };
    assert_eq!(answer["settings"], json!(flipped), "a switch, nothing else");
    assert_eq!(answer["config"], json!(flipped.in_force(true)));
    // Outside the window WEEKEND STRICT's thresholds ask for it all week.
    core.weekend_tick(SUNDAY_END + HOUR);
    assert_eq!(core.guard.config(), &flipped);
    let strict = flipped.in_force(true);
    let answer = core.on_api(ApiRequest::GuardEdit(strict.clone())).unwrap();
    assert_eq!(
        answer["config"],
        json!(GuardConfig {
            weekend_mode: WeekendMode::On,
            ..strict.clone()
        })
    );
    assert_eq!(answer["settings"]["weekend_mode"], "on");
    assert_eq!(
        answer["settings"]["oracle_trip_pct"], 1.4,
        "kept underneath"
    );
    // Other thresholds sent under ON are in force at once, as before there was a weekend mode.
    let custom = GuardConfig {
        oracle_trip_pct: 1.8,
        ..strict
    };
    let answer = core.on_api(ApiRequest::GuardEdit(custom)).unwrap();
    assert_eq!(answer["settings"]["weekend_mode"], "off");
    assert_eq!(answer["config"]["oracle_trip_pct"], 1.8);
    let rows = weekend_rows(&core);
    assert_eq!(
        rows[rows.len() - 2..],
        [
            "weekend AUTO off: WEEKEND STRICT switched on by hand -> in force until you switch it off",
            "WEEKEND STRICT switched off -> custom thresholds in force",
        ]
    );
}

/// What the page counts down from: the mode, the window, whether WEEKEND STRICT is in force and
/// the instant of the next change, next to the core's own clock; and the same for scripts.
#[test]
fn state_carries_the_countdown() {
    let (mut core, _rx, mut ui, _coin) = watching();
    let frame = state(&core, &mut ui);
    let weekend = &frame["guard"]["weekend"];
    assert_eq!(
        (
            &weekend["mode"],
            &weekend["start"],
            &weekend["end"],
            &weekend["strict"],
            &weekend["next_change_ms"],
            &weekend["weekday_profile"]
        ),
        (
            &json!("off"),
            &json!("Fri 20:45"),
            &json!("Sun 22:15"),
            &json!(false),
            &Value::Null,
            &json!("standard")
        )
    );
    assert!(frame["now"].as_u64().is_some());
    core.weekend_tick(FRIDAY_START - HOUR);
    core.on_api(ApiRequest::GuardConfig(friday_settings()))
        .unwrap();
    let frame = state(&core, &mut ui);
    let weekend = &frame["guard"]["weekend"];
    assert_eq!(
        (
            &weekend["mode"],
            &weekend["strict"],
            &weekend["next_change_ms"],
            &weekend["weekday_profile"]
        ),
        (
            &json!("auto"),
            &json!(false),
            &json!(FRIDAY_START),
            &Value::Null
        )
    );
    assert_eq!(frame["guard"]["config"]["oracle_trip_pct"], 1.4);
    core.weekend_tick(FRIDAY_START + 2 * HOUR);
    let frame = state(&core, &mut ui);
    let weekend = &frame["guard"]["weekend"];
    assert_eq!(
        (&weekend["strict"], &weekend["next_change_ms"]),
        (&json!(true), &json!(SUNDAY_END))
    );
    assert_eq!(frame["guard"]["profile"], "weekend_strict");
    assert_eq!(frame["guard"]["config"]["oracle_trip_pct"], 0.6);
    assert_eq!(weekend["weekday"]["oracle_trip_pct"], 1.4);
    assert_eq!(weekend["weekday"]["weekend_mode"], "auto");
    // The automation API: new fields next to the ones it had.
    let ext = core.on_api(ApiRequest::ExtState).unwrap();
    assert_eq!(
        ext["guard"],
        json!({
            "profile": "weekend_strict",
            "weekend_mode": "auto",
            "weekend_start": "Fri 20:45",
            "weekend_end": "Sun 22:15",
            "weekend_strict": true,
            "next_change_ms": SUNDAY_END,
        })
    );
    assert!(ext["tasks"]["guarded"].is_array());
}

/// A request that arrives before the core's first tick (right after a start or a switch of
/// account) is judged by the wall clock, not by a guard that has not read it yet: AUTO with a
/// window around now puts WEEKEND STRICT in force in the answer itself.
#[test]
fn a_request_before_the_first_tick_reads_the_clock() {
    let (mut core, _rx, _ui) = offline_core(4);
    assert_eq!(core.guard.weekend_clock_ms(), None, "no tick has run");
    let now = now_ms();
    let window = |shift_ms: i64| {
        hl_engines::hip3_guard::weekend::WeekTime::at(now.saturating_add_signed(shift_ms))
    };
    let settings = GuardConfig {
        weekend_start: window(-2 * 24 * HOUR as i64),
        weekend_end: window(2 * 24 * HOUR as i64),
        ..friday_settings()
    };
    let answer = core.set_guard_settings(settings).unwrap();
    assert_eq!(answer["weekend"]["strict"], true, "{answer}");
    assert_eq!(
        answer["config"]["oracle_trip_pct"],
        json!(
            GuardProfile::WeekendStrict
                .apply(&friday_settings())
                .oracle_trip_pct
        )
    );
    assert_eq!(
        answer["settings"]["oracle_trip_pct"], 1.4,
        "the user's own kept"
    );
    assert!(core.guard.weekend_clock_ms().is_some());
}
