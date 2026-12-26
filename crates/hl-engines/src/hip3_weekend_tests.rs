// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

use super::*;
use crate::hip3_guard::{GuardCmd, GuardStatus};
use hl_core::book::{L2Book, Level};

const COIN: &str = "xyz:NVDA";
const SECOND: u64 = 1_000;
const MINUTE: u64 = 60 * SECOND;
const HOUR: u64 = 60 * MINUTE;
const DAY: u64 = 24 * HOUR;

/// Days from 1970-01-01 to a civil date, by the calendar's own rules (leap years and all): no
/// week arithmetic in common with the code under test.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let year_of_era = y - era * 400;
    let shifted = if month > 2 { month - 3 } else { month + 9 };
    let day_of_year = (153 * shifted + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn utc(year: i64, month: i64, day: i64, hour: u64, minute: u64, second: u64) -> u64 {
    days_from_civil(year, month, day) as u64 * DAY + hour * HOUR + minute * MINUTE + second * SECOND
}

/// The weekday of a civil date from the date alone (Sakamoto's method), Monday = 0.
fn weekday(year: i64, month: i64, day: i64) -> u8 {
    const SHIFT: [i64; 12] = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
    let y = if month < 3 { year - 1 } else { year };
    let sunday_first = (y + y / 4 - y / 100 + y / 400 + SHIFT[(month - 1) as usize] + day) % 7;
    ((sunday_first + 6) % 7) as u8
}

fn at(text: &str) -> WeekTime {
    text.parse().unwrap()
}

fn window(start: &str, end: &str) -> WeekendWindow {
    WeekendWindow {
        start: at(start),
        end: at(end),
    }
}

fn auto(own: &GuardConfig) -> GuardConfig {
    GuardConfig {
        weekend_mode: WeekendMode::Auto,
        ..own.clone()
    }
}

/// The weekend of 27-29 November 2026 under the default window.
fn friday_start() -> u64 {
    utc(2026, 11, 27, 20, 45, 0)
}

fn sunday_end() -> u64 {
    utc(2026, 11, 29, 22, 15, 0)
}

#[test]
fn calendar_helpers_agree_with_known_instants() {
    // 2026-11-27 23:59:50 UTC, a Friday (the instant the calendar test of the guard uses).
    assert_eq!(utc(2026, 11, 27, 23, 59, 50), 1_795_823_990_000);
    assert_eq!(utc(1970, 1, 1, 0, 0, 0), 0);
    assert_eq!(weekday(1970, 1, 1), 3, "the epoch was a Thursday");
    assert_eq!(weekday(2026, 11, 27), 4);
    assert_eq!(weekday(2028, 2, 29), 1, "a Tuesday");
    assert_eq!(weekday(2027, 1, 1), 4);
}

#[test]
fn week_time_reads_and_writes() {
    for (text, day, hour, minute, shown) in [
        ("Fri 20:45", 4, 20, 45, "Fri 20:45"),
        ("friday 20:45", 4, 20, 45, "Fri 20:45"),
        ("SUN 22:15", 6, 22, 15, "Sun 22:15"),
        ("  Mon   0:00 ", 0, 0, 0, "Mon 00:00"),
        ("thurs 9:05", 3, 9, 5, "Thu 09:05"),
        ("Sat 23:59", 5, 23, 59, "Sat 23:59"),
    ] {
        let time: WeekTime = text.parse().unwrap_or_else(|e| panic!("{text}: {e}"));
        assert_eq!(
            (time.day(), time.hour(), time.minute(), time.to_string()),
            (day, hour, minute, shown.to_string()),
            "{text}"
        );
        assert_eq!(WeekTime::new(day, hour, minute), Some(time));
    }
    for nonsense in [
        "",
        "Fri",
        "20:45",
        "Fri 24:00",
        "Fri 20:60",
        "Fri 20:5",
        "Fri 020:45",
        "Fri -1:00",
        "Fri +1:00",
        "Fri 20.45",
        "Fri 20:45:00",
        "Fr 20:45",
        "Funday 20:45",
        "Fri 20:45 UTC",
        "5 20:45",
        "Fri 8pm",
    ] {
        let error = nonsense.parse::<WeekTime>().unwrap_err();
        assert!(
            error.contains("write it like \"Fri 20:45\"") && error.contains(nonsense),
            "{nonsense:?}: {error}"
        );
    }
    assert_eq!(WeekTime::new(7, 0, 0), None);
    assert_eq!(WeekTime::new(0, 24, 0), None);
    assert_eq!(WeekTime::new(0, 0, 60), None);
    // As text in JSON, both ways.
    assert_eq!(
        serde_json::to_string(&at("Sun 22:15")).unwrap(),
        "\"Sun 22:15\""
    );
    assert_eq!(
        serde_json::from_str::<WeekTime>("\"sat 06:30\"").unwrap(),
        at("Sat 06:30")
    );
    let error = serde_json::from_str::<WeekTime>("\"Sat 25:00\"")
        .unwrap_err()
        .to_string();
    assert!(error.contains("\"Sat 25:00\" is not a weekday"), "{error}");
    assert!(serde_json::from_str::<WeekTime>("2045").is_err());
}

#[test]
fn settings_without_schedule_read_as_off() {
    let saved_before: GuardConfig =
        serde_json::from_str(r#"{"oracle_trip_pct": 2.0, "protective_mode": true}"#).unwrap();
    assert_eq!(saved_before.weekend_mode, WeekendMode::Off);
    assert_eq!(saved_before.weekend_window(), WeekendWindow::default());
    assert_eq!(
        WeekendWindow::default().to_string(),
        "Fri 20:45 - Sun 22:15 UTC"
    );
    let json = serde_json::to_value(auto(&saved_before)).unwrap();
    assert_eq!(
        (
            &json["weekend_mode"],
            &json["weekend_start"],
            &json["weekend_end"]
        ),
        (
            &serde_json::json!("auto"),
            &serde_json::json!("Fri 20:45"),
            &serde_json::json!("Sun 22:15")
        )
    );
    assert_eq!(
        serde_json::from_value::<GuardConfig>(json).unwrap(),
        auto(&saved_before)
    );
}

#[test]
fn window_edges_to_the_millisecond() {
    let w = WeekendWindow::default();
    let (start, end) = (friday_start(), sunday_end());
    assert_eq!(w.length_ms(), end - start);
    for (instant, inside, next) in [
        (start - 1, false, start),
        (start, true, end),
        (start + 1, true, end),
        (end - 1, true, end),
        (end, false, start + 7 * DAY),
        (end + 1, false, start + 7 * DAY),
        // Saturday and Sunday midnight lie inside, Friday and Monday midnight do not.
        (utc(2026, 11, 27, 0, 0, 0), false, start),
        (utc(2026, 11, 28, 0, 0, 0), true, end),
        (utc(2026, 11, 29, 0, 0, 0), true, end),
        (utc(2026, 11, 30, 0, 0, 0), false, start + 7 * DAY),
        (utc(2026, 11, 25, 12, 0, 0), false, start),
    ] {
        assert_eq!(w.contains(instant), inside, "{instant}");
        assert_eq!(w.next_change(instant), next, "{instant}");
    }
    assert_eq!(WeekTime::at(start), at("Fri 20:45"));
    assert_eq!(WeekTime::at(end - 1), at("Sun 22:14"));
    assert_eq!(WeekTime::at(0), at("Thu 00:00"));
}

#[test]
fn window_across_midnight_and_week_end() {
    // Saturday night into Sunday.
    let w = window("Sat 22:00", "Sun 02:00");
    assert_eq!(w.length_ms(), 4 * HOUR);
    assert!(!w.contains(utc(2026, 11, 28, 21, 59, 59)));
    assert!(w.contains(utc(2026, 11, 28, 22, 0, 0)));
    assert!(w.contains(utc(2026, 11, 28, 23, 59, 59)));
    assert!(w.contains(utc(2026, 11, 29, 0, 0, 0)));
    assert!(w.contains(utc(2026, 11, 29, 1, 59, 59)));
    assert!(!w.contains(utc(2026, 11, 29, 2, 0, 0)));
    assert_eq!(
        w.next_change(utc(2026, 11, 28, 23, 0, 0)),
        utc(2026, 11, 29, 2, 0, 0)
    );
    // Sunday evening into Monday morning: across the end of the week.
    let w = window("Sun 20:00", "Mon 06:00");
    assert_eq!(w.length_ms(), 10 * HOUR);
    assert!(!w.contains(utc(2026, 11, 29, 19, 59, 59)));
    assert!(w.contains(utc(2026, 11, 29, 20, 0, 0)));
    assert!(w.contains(utc(2026, 11, 29, 23, 59, 59)));
    assert!(w.contains(utc(2026, 11, 30, 0, 0, 0)));
    assert!(w.contains(utc(2026, 11, 30, 5, 59, 59)));
    assert!(!w.contains(utc(2026, 11, 30, 6, 0, 0)));
    assert_eq!(
        w.next_change(utc(2026, 11, 30, 0, 0, 0)),
        utc(2026, 11, 30, 6, 0, 0)
    );
    assert_eq!(
        w.next_change(utc(2026, 11, 30, 6, 0, 0)),
        utc(2026, 12, 6, 20, 0, 0)
    );
    // Almost the whole week: everything but Wednesday noon to one o'clock.
    let w = window("Wed 13:00", "Wed 12:00");
    assert_eq!(w.length_ms(), 7 * DAY - HOUR);
    assert!(w.contains(utc(2026, 11, 25, 11, 59, 59)));
    assert!(!w.contains(utc(2026, 11, 25, 12, 0, 0)));
    assert!(!w.contains(utc(2026, 11, 25, 12, 59, 59)));
    assert!(w.contains(utc(2026, 11, 25, 13, 0, 0)));
    // A single minute.
    let w = window("Tue 10:00", "Tue 10:01");
    assert!(w.contains(utc(2026, 11, 24, 10, 0, 59)));
    assert!(!w.contains(utc(2026, 11, 24, 10, 1, 0)));
}

#[test]
fn leap_day_and_year_end() {
    // 29 February 2028 is a Tuesday: a window over it, and the default weekend after it.
    let w = window("Mon 23:00", "Wed 01:00");
    assert!(!w.contains(utc(2028, 2, 28, 22, 59, 59)));
    assert!(w.contains(utc(2028, 2, 28, 23, 0, 0)));
    assert!(w.contains(utc(2028, 2, 29, 0, 0, 0)));
    assert!(w.contains(utc(2028, 2, 29, 23, 59, 59)));
    assert!(w.contains(utc(2028, 3, 1, 0, 59, 59)));
    assert!(!w.contains(utc(2028, 3, 1, 1, 0, 0)));
    assert_eq!(
        w.next_change(utc(2028, 2, 29, 12, 0, 0)),
        utc(2028, 3, 1, 1, 0, 0)
    );
    let weekend = WeekendWindow::default();
    assert_eq!(
        weekend.next_change(utc(2028, 2, 29, 12, 0, 0)),
        utc(2028, 3, 3, 20, 45, 0),
        "the Friday after the leap day"
    );
    assert_eq!(weekday(2028, 3, 3), 4);
    // 2100 is no leap year: 28 February (a Sunday) is followed by 1 March (a Monday).
    assert_eq!((weekday(2100, 2, 28), weekday(2100, 3, 1)), (6, 0));
    assert!(weekend.contains(utc(2100, 2, 28, 22, 14, 59)));
    assert!(!weekend.contains(utc(2100, 3, 1, 0, 0, 0)));
    // New Year's night 2026/27, Thursday into Friday.
    let w = window("Thu 23:00", "Fri 01:00");
    assert!(!w.contains(utc(2026, 12, 31, 22, 59, 59)));
    assert!(w.contains(utc(2026, 12, 31, 23, 59, 59)));
    assert!(w.contains(utc(2027, 1, 1, 0, 0, 0)));
    assert!(!w.contains(utc(2027, 1, 1, 1, 0, 0)));
    assert_eq!(
        weekend.next_change(utc(2026, 12, 31, 23, 59, 59)),
        utc(2027, 1, 1, 20, 45, 0)
    );
    // The weekend that holds New Year 2028 (a Saturday).
    assert!(weekend.contains(utc(2027, 12, 31, 23, 59, 59)));
    assert!(weekend.contains(utc(2028, 1, 1, 0, 0, 0)));
    assert_eq!(
        weekend.next_change(utc(2028, 1, 1, 0, 0, 0)),
        utc(2028, 1, 2, 22, 15, 0)
    );
}

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

/// Every random window against a reference that knows nothing about week arithmetic: it walks
/// five weeks minute by minute from a Monday found by the calendar, switching a flag on at the
/// start minute and off at the end minute.
#[test]
fn schedule_matches_minute_by_minute_walk() {
    let seed = std::env::var("FUZZ_SEED")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0x5EED_CA1E);
    let mut rng = Rng(seed);
    // Mondays: an ordinary week, the week of the leap day 2028, the last weeks of 2026.
    let mondays = [(2026, 11, 2), (2028, 2, 14), (2026, 12, 14)];
    const WEEKS: u64 = 5;
    const WEEK: u64 = 7 * 24 * 60;
    const MINUTES: u64 = WEEKS * WEEK;
    let minute_of =
        |i: u64| WeekTime::new((i / 1_440 % 7) as u8, (i / 60 % 24) as u8, (i % 60) as u8).unwrap();
    let mut checked = 0u64;
    for round in 0..48 {
        let (y, m, d) = mondays[round % mondays.len()];
        assert_eq!(weekday(y, m, d), 0);
        let monday = utc(y, m, d, 0, 0, 0);
        let (start, end) = loop {
            let (start, end) = (minute_of(rng.below(WEEK)), minute_of(rng.below(WEEK)));
            if start != end {
                break (start, end);
            }
        };
        let w = WeekendWindow { start, end };
        // one week of run-up settles the flag, whatever it starts as
        let mut flag = false;
        let mut inside = Vec::with_capacity(MINUTES as usize);
        for i in 0..MINUTES + WEEK {
            let minute = minute_of(i);
            if minute == start {
                flag = true;
            } else if minute == end {
                flag = false;
            }
            if i >= WEEK {
                inside.push(flag);
            }
        }
        // the next change by walking back from the far end
        let mut next_change = vec![None; MINUTES as usize];
        for i in (0..MINUTES as usize - 1).rev() {
            next_change[i] = if inside[i + 1] != inside[i] {
                Some(i as u64 + 1)
            } else {
                next_change[i + 1]
            };
        }
        for i in 0..MINUTES {
            // a random instant inside the minute, and its first and last millisecond now and then
            let within = match rng.below(8) {
                0 => 0,
                1 => MINUTE - 1,
                _ => rng.below(MINUTE),
            };
            let instant = monday + i * MINUTE + within;
            let context =
                || format!("seed {seed}, window {w}, minute {i} (+{within} ms), instant {instant}");
            assert_eq!(w.contains(instant), inside[i as usize], "{}", context());
            if let Some(change) = next_change[i as usize] {
                assert_eq!(
                    w.next_change(instant),
                    monday + change * MINUTE,
                    "{}",
                    context()
                );
            }
            assert_eq!(WeekTime::at(instant), minute_of(i), "{}", context());
            checked += 1;
        }
    }
    assert_eq!(checked, 48 * MINUTES);
}

/// A symmetric book around 100: `(distance from the mid in percent, size)` per level and side.
fn book(levels: &[(f64, f64)]) -> L2Book {
    let level = |px: f64, size: f64| Level {
        px: hl_core::px::from_f64(px).round_dp(4),
        sz: hl_core::px::from_f64(size),
        n: 1,
    };
    L2Book {
        coin: COIN.to_string(),
        time_ms: 0,
        bids: levels
            .iter()
            .map(|(pct, size)| level(100.0 - pct, *size))
            .collect(),
        asks: levels
            .iter()
            .map(|(pct, size)| level(100.0 + pct, *size))
            .collect(),
    }
}

/// $20k a side at 0.05%, 0.25%, 0.45%, 0.65% and 0.85% from the mid (times `scale`), a 10 bps
/// spread: $200k inside WEEKEND STRICT's 1% window, $120k inside STANDARD's 0.5%, $80k inside
/// SCALP's 0.3%.
fn spread_out(scale: f64) -> L2Book {
    book(&[
        (0.05, 200.0 * scale),
        (0.25, 200.0 * scale),
        (0.45, 200.0 * scale),
        (0.65, 200.0 * scale),
        (0.85, 200.0 * scale),
    ])
}

fn calm_book() -> L2Book {
    spread_out(1.0)
}

const PEERS: [(f64, f64); 3] = [(100.0, 100.0), (100.02, 100.02), (99.98, 99.98)];

fn guard(own: GuardConfig) -> Hip3Guard {
    let mut guard = Hip3Guard::new(own);
    guard.watch(COIN);
    guard
}

fn status(guard: &Hip3Guard) -> GuardStatus {
    guard.snapshot().coins[0].status
}

/// The guard's weekend log lines, oldest first.
fn weekend_lines(guard: &Hip3Guard) -> Vec<String> {
    let mut lines: Vec<String> = guard
        .snapshot()
        .events
        .iter()
        .filter(|e| e.kind == "weekend")
        .map(|e| e.text.clone())
        .collect();
    lines.reverse();
    lines
}

/// One calm second on every sensor at `now` (clock first, as the desk does): no command.
fn calm_second(g: &mut Hip3Guard, now: u64) -> Option<WeekendSwitch> {
    let switch = g.on_clock(now);
    let mut cmds = g.on_ctx(COIN, 100.1, 100.0, now);
    cmds.extend(g.on_peer_oracles(COIN, 100.0, 100.0, &PEERS, now));
    cmds.extend(g.on_book(&calm_book(), now));
    assert!(cmds.is_empty(), "calm data at {now}: {cmds:?}");
    switch
}

fn custom_weekday() -> GuardConfig {
    GuardConfig {
        oracle_warn_pct: 0.45,
        oracle_trip_pct: 0.9,
        depth_window_pct: 0.4,
        depth_drop_pct: 50.0,
        spread_mult: 5.5,
        spread_min_bps: 12.0,
        median_window: 240,
        min_samples: 15,
        recover_ms: 12_000,
        auto_cancel: true,
        protective_mode: true,
        oracle_stop_pct: 1.2,
        ..GuardConfig::default()
    }
}

/// The whole weekend with custom thresholds of the user's own: WEEKEND STRICT from the first
/// reading at the start to the first reading at the end, and exactly the user's thresholds
/// before and after. The settings to save never change.
#[test]
fn auto_puts_strict_over_custom_weekday() {
    let own = auto(&custom_weekday());
    let strict = GuardProfile::WeekendStrict.apply(&own);
    let mut g = guard(own.clone());
    let (start, end) = (friday_start(), sunday_end());
    assert_eq!(g.on_clock(start - HOUR), None);
    assert_eq!(g.config(), &own, "the user's own before the window");
    let view = g.weekend_view();
    assert_eq!(
        (view.mode, view.strict, view.next_change_ms),
        (WeekendMode::Auto, false, Some(start))
    );
    assert_eq!(g.on_clock(start - 1), None);
    let switch = g.on_clock(start).expect("the first reading at the start");
    assert_eq!(
        (switch.strict, switch.at_start, switch.until_ms),
        (true, false, end)
    );
    assert_eq!(
        (switch.what.as_str(), switch.until.as_str()),
        (
            "WEEKEND STRICT in force: the weekend window opened (Fri 20:45 - Sun 22:15 UTC)",
            "until Sun 22:15 UTC"
        )
    );
    assert_eq!(g.config(), &strict);
    assert_eq!(g.settings(), &own, "what is saved stays the user's own");
    let snapshot = g.snapshot();
    assert_eq!(snapshot.profile, Some(GuardProfile::WeekendStrict));
    assert_eq!(
        (
            snapshot.weekend.strict,
            snapshot.weekend.next_change_ms,
            snapshot.weekend.weekday_profile
        ),
        (true, Some(end), None)
    );
    assert_eq!(snapshot.weekend.weekday, own);
    assert!(
        strict.protective_mode && strict.auto_cancel,
        "the switches are the user's"
    );
    for instant in [start + 1, start + DAY, end - 1] {
        assert_eq!(g.on_clock(instant), None, "{instant}");
        assert_eq!(g.config(), &strict);
    }
    let switch = g.on_clock(end).expect("the first reading at the end");
    assert_eq!(
        (switch.strict, switch.at_start, switch.until_ms),
        (false, false, start + 7 * DAY)
    );
    assert_eq!(
        (switch.what.as_str(), switch.until.as_str()),
        (
            "custom thresholds back in force: the weekend window closed (Fri 20:45 - Sun 22:15 UTC)",
            "WEEKEND STRICT again Fri 20:45 UTC"
        )
    );
    assert_eq!(g.config(), &own, "unchanged, to the last digit");
    assert_eq!(g.settings(), &own);
    assert_eq!(g.snapshot().profile, None, "custom");
    assert_eq!(weekend_lines(&g).len(), 2, "{:?}", weekend_lines(&g));
    // A one-click profile as the weekday settings is named in the line.
    let mut g = guard(auto(&GuardProfile::Scalp.apply(&GuardConfig::default())));
    g.on_clock(end - 1);
    assert!(g
        .on_clock(end)
        .unwrap()
        .what
        .starts_with("SCALP back in force"));
}

/// A calm market on every sensor through both boundaries, for every kind of weekday settings:
/// the depth window changes at each switch (0.5%, 0.3% or 0.4% against WEEKEND STRICT's 1%), so
/// against the other window's baseline the same book would read 40-60% thinner. Nothing trips,
/// and the depth sensor warms up again as the profile then in force asks.
#[test]
fn calm_market_crosses_both_boundaries() {
    let base = GuardConfig::default();
    for own in [
        GuardProfile::Standard.apply(&base),
        GuardProfile::Scalp.apply(&base),
        custom_weekday(),
    ] {
        let own = auto(&own);
        let strict = GuardProfile::WeekendStrict.apply(&own);
        let mut g = guard(own.clone());
        let (start, end) = (friday_start(), sunday_end());
        let mut switches = Vec::new();
        let expected = |since_switch_ms: u64, min_samples: usize| {
            if since_switch_ms / SECOND + 1 >= min_samples as u64 {
                GuardStatus::Ok
            } else {
                GuardStatus::Warmup
            }
        };
        // two minutes before the start to two minutes after it
        for second in 0..240 {
            let now = start - 2 * MINUTE + second * SECOND;
            if let Some(switch) = calm_second(&mut g, now) {
                switches.push((now, switch.strict));
            }
            if now + SECOND == start {
                assert_eq!(status(&g), GuardStatus::Ok, "warm before the switch");
            }
            if now == start {
                let sensors = g.snapshot().coins[0].sensors.clone();
                assert_eq!(
                    sensors.depth_median_usd, None,
                    "a new depth window starts a new baseline"
                );
                assert!(
                    (sensors.depth_usd.unwrap() - 200_000.0).abs() < 1.0,
                    "{sensors:?}"
                );
                assert!(sensors.spread_median_bps.is_some());
            }
            if now >= start {
                assert_eq!(
                    status(&g),
                    expected(now - start, strict.min_samples),
                    "second {second}"
                );
            }
        }
        assert_eq!(g.config(), &strict);
        // the weekend itself, a reading a minute
        let mut now = start + 2 * MINUTE;
        while now < end - 2 * MINUTE {
            assert_eq!(calm_second(&mut g, now), None);
            now += MINUTE;
        }
        for second in 0..240 {
            let now = end - 2 * MINUTE + second * SECOND;
            if let Some(switch) = calm_second(&mut g, now) {
                switches.push((now, switch.strict));
            }
            if now >= end {
                assert_eq!(
                    status(&g),
                    expected(now - end, own.min_samples),
                    "second {second}"
                );
            }
        }
        assert_eq!(switches, vec![(start, true), (end, false)]);
        assert_eq!(g.config(), &own);
        assert_eq!(g.snapshot().trips, 0);
    }
}

fn tripped_by(cmds: &[GuardCmd], needle: &str) -> bool {
    matches!(cmds.first(), Some(GuardCmd::Alert { message, .. }) if message.contains(needle))
}

/// Right after a switch a real anomaly trips by the profile then in force, on each sensor: the
/// oracle and spread sensors at once (their baselines are kept), the depth sensor once its new
/// baseline has the warm-up samples.
#[test]
fn anomaly_after_switch_trips_by_profile_in_force() {
    let own = auto(&GuardConfig::default());
    let (start, end) = (friday_start(), sunday_end());
    let warmed = |until: u64| {
        let mut g = guard(own.clone());
        for second in (1..=60).rev() {
            calm_second(&mut g, until - second * SECOND);
        }
        g
    };
    // The window opens. 0.7% off the oracle: inside STANDARD's 1%, beyond WEEKEND STRICT's 0.6%.
    let mut g = warmed(start);
    assert!(g.on_ctx(COIN, 100.7, 100.0, start - 500).is_empty());
    assert!(g.on_clock(start).is_some());
    assert_ne!(
        status(&g),
        GuardStatus::Tripped,
        "the switch itself judges nothing"
    );
    let cmds = g.on_ctx(COIN, 100.7, 100.0, start + 100);
    assert!(
        tripped_by(&cmds, "mark is +0.70% from oracle (limit 0.60%)"),
        "{cmds:?}"
    );
    // Spread 10 bps -> 45 bps: under STANDARD's 6x, beyond WEEKEND STRICT's 4x.
    let wide = book(&[(0.225, 200.0), (0.45, 200.0), (0.65, 200.0), (0.85, 200.0)]);
    let mut g = warmed(start);
    assert!(g.on_book(&wide, start - 500).is_empty());
    assert!(g.on_clock(start).is_some());
    let cmds = g.on_book(&wide, start + 100);
    assert!(
        tripped_by(&cmds, "spread 45.0 bps vs median 10.0 bps"),
        "{cmds:?}"
    );
    // A deployer oracle 2% off the others: only WEEKEND STRICT checks it.
    let mut g = warmed(start);
    assert!(g
        .on_peer_oracles(COIN, 102.0, 102.0, &PEERS, start - 500)
        .is_empty());
    assert!(g.on_clock(start).is_some());
    let cmds = g.on_peer_oracles(COIN, 102.0, 102.0, &PEERS, start + 100);
    assert!(tripped_by(&cmds, "DEPLOYER ORACLE ANOMALY"), "{cmds:?}");
    // Depth: half the book gone a second after the switch is not judged yet (no baseline for the
    // new window), 30 calm samples later it is.
    let mut g = warmed(start);
    assert!(calm_second(&mut g, start).is_some());
    assert!(g.on_book(&spread_out(0.5), start + SECOND).is_empty());
    assert_eq!(status(&g), GuardStatus::Warmup);
    for second in 2..=31 {
        calm_second(&mut g, start + second * SECOND);
    }
    assert_eq!(status(&g), GuardStatus::Ok);
    let cmds = g.on_book(&spread_out(0.5), start + 32 * SECOND);
    assert!(
        tripped_by(&cmds, "depth within +-1% is 50% below its median"),
        "{cmds:?}"
    );

    // The window closes. The same 0.7% is a warning under STANDARD, 1.2% a trip.
    let warmed_weekend = || {
        let mut g = guard(own.clone());
        for second in (1..=60).rev() {
            calm_second(&mut g, end - second * SECOND);
        }
        assert_eq!(g.config().oracle_trip_pct, 0.6);
        g
    };
    let mut g = warmed_weekend();
    assert!(g.on_clock(end).is_some());
    assert!(g.on_ctx(COIN, 100.7, 100.0, end + 100).is_empty());
    assert_eq!(status(&g), GuardStatus::Warn);
    let cmds = g.on_ctx(COIN, 101.2, 100.0, end + 200);
    assert!(
        tripped_by(&cmds, "mark is +1.20% from oracle (limit 1.00%)"),
        "{cmds:?}"
    );
    // 45 bps against 10 is no blow-out for STANDARD; 70 bps is.
    let mut g = warmed_weekend();
    assert!(g.on_clock(end).is_some());
    assert!(g.on_book(&wide, end + 100).is_empty());
    let wider = book(&[(0.35, 200.0), (0.45, 200.0), (0.65, 200.0), (0.85, 200.0)]);
    let cmds = g.on_book(&wider, end + 200);
    assert!(
        tripped_by(&cmds, "spread 70.0 bps vs median 10.0 bps"),
        "{cmds:?}"
    );
    // Depth inside STANDARD's 0.5% window, after its 20 samples: 70% gone trips.
    let mut g = warmed_weekend();
    for second in 0..20 {
        calm_second(&mut g, end + second * SECOND);
    }
    assert_eq!(status(&g), GuardStatus::Ok);
    let cmds = g.on_book(&spread_out(0.3), end + 20 * SECOND);
    assert!(
        tripped_by(&cmds, "depth within +-0.5% is 70% below its median"),
        "{cmds:?}"
    );
}

/// A market that is tripped when the window opens or closes: the switch alone ends no trip and
/// starts none. The next reading is judged by the thresholds then in force, the calm has to
/// last as long as they ask, and reduce-only set at the trip is lifted at the stand-down.
#[test]
fn switch_while_tripped() {
    let own = auto(&GuardConfig {
        protective_mode: true,
        ..GuardConfig::default()
    });
    let (start, end) = (friday_start(), sunday_end());
    let resumed = |cmds: &[GuardCmd]| cmds.iter().any(|c| matches!(c, GuardCmd::Resume { .. }));
    // Tripped under STANDARD (1.2% off the oracle) half a minute before the window opens.
    let mut g = guard(own.clone());
    g.on_clock(start - MINUTE);
    g.on_position(COIN, "2".parse().unwrap());
    assert_eq!(g.on_ctx(COIN, 101.2, 100.0, start - 30 * SECOND).len(), 3);
    assert!(g.on_ctx(COIN, 100.1, 100.0, start - 10 * SECOND).is_empty());
    let before = g.snapshot();
    assert!(g.on_clock(start).is_some());
    let after = g.snapshot();
    assert_eq!(
        (
            after.trips,
            after.coins[0].status,
            after.coins[0].reduce_only
        ),
        (1, GuardStatus::Tripped, true)
    );
    assert!(after.coins[0].oracle_stop.is_some());
    assert_eq!(after.coins[0].oracle_stop, before.coins[0].oracle_stop);
    assert_eq!(
        after.coins[0].tripped_since_ms,
        before.coins[0].tripped_since_ms
    );
    // STANDARD's 20 s of calm would be over at start + 10 s; WEEKEND STRICT asks for 60 s.
    assert!(g.on_ctx(COIN, 100.1, 100.0, start + 15 * SECOND).is_empty());
    assert!(g
        .on_ctx(COIN, 100.1, 100.0, start + 50 * SECOND - 1)
        .is_empty());
    let cmds = g.on_ctx(COIN, 100.1, 100.0, start + 50 * SECOND);
    assert!(
        resumed(&cmds)
            && cmds.contains(&GuardCmd::SetReduceOnly {
                coin: COIN.into(),
                on: false
            }),
        "{cmds:?}"
    );
    // Tripped under WEEKEND STRICT by 0.7% when the window closes: still tripped at the switch,
    // and 0.7% is calm for STANDARD from its first reading on, for 20 s.
    let mut g = guard(own.clone());
    g.on_clock(end - MINUTE);
    g.on_position(COIN, "-3".parse().unwrap());
    assert_eq!(g.on_ctx(COIN, 100.7, 100.0, end - 30 * SECOND).len(), 3);
    assert!(g.on_clock(end).is_some());
    assert_eq!(status(&g), GuardStatus::Tripped);
    assert!(g.is_reduce_only(COIN) && g.snapshot().coins[0].oracle_stop.is_some());
    assert!(g.on_ctx(COIN, 100.7, 100.0, end + SECOND).is_empty());
    assert!(g
        .on_ctx(COIN, 100.7, 100.0, end + 21 * SECOND - 1)
        .is_empty());
    let cmds = g.on_ctx(COIN, 100.7, 100.0, end + 21 * SECOND);
    assert!(resumed(&cmds), "{cmds:?}");
    assert_eq!(
        status(&g),
        GuardStatus::Warn,
        "0.7% is a warning under STANDARD"
    );
    assert!(!g.is_reduce_only(COIN) && g.snapshot().coins[0].oracle_stop.is_none());
    assert_eq!(g.snapshot().trips, 1);
    // A gap between the two limits when the window opens trips on the next reading, not on the
    // switch.
    let mut g = guard(own.clone());
    g.on_clock(start - MINUTE);
    assert!(g.on_ctx(COIN, 100.7, 100.0, start - SECOND).is_empty());
    assert!(g.on_clock(start).is_some());
    assert_eq!((status(&g), g.snapshot().trips), (GuardStatus::Warn, 0));
    assert_eq!(
        g.on_ctx(COIN, 100.7, 100.0, start + SECOND).len(),
        3,
        "alert, cancel, reduce-only"
    );
    assert_eq!(g.snapshot().trips, 1);
}

/// OFF and ON read no calendar: the same 0.7% gap across Friday-to-Saturday and
/// Sunday-to-Monday midnight, on a Wednesday noon and across both ends of the default window,
/// with the clock fed, never trips the user's STANDARD under OFF and always trips under ON. No
/// switch, no log line.
#[test]
fn off_and_on_ignore_the_calendar() {
    let starts = [
        utc(2026, 11, 27, 23, 59, 50),
        utc(2026, 11, 29, 23, 59, 50),
        utc(2026, 11, 25, 12, 0, 0),
        friday_start() - 10 * SECOND,
        sunday_end() - 10 * SECOND,
    ];
    for start in starts {
        for (mode, trips) in [(WeekendMode::Off, 0), (WeekendMode::On, 1)] {
            let on = mode == WeekendMode::On;
            let own = GuardConfig {
                weekend_mode: mode,
                ..GuardConfig::default()
            };
            let mut g = guard(own.clone());
            let in_force = g.config().clone();
            assert_eq!(in_force, own.in_force(on));
            let mut alerts = 0;
            for second in 0..20 {
                let now = start + second * SECOND;
                assert_eq!(g.on_clock(now), None, "{mode:?} at {now}");
                alerts += g.on_ctx(COIN, 100.7, 100.0, now).len();
                assert_eq!(g.config(), &in_force);
            }
            let snapshot = g.snapshot();
            assert_eq!(
                (snapshot.trips, alerts),
                (trips, 2 * trips as usize),
                "{mode:?}"
            );
            assert_eq!(
                snapshot.coins[0].tripped_since_ms,
                (trips == 1).then_some(start)
            );
            assert_eq!(
                (
                    snapshot.weekend.strict,
                    snapshot.weekend.next_change_ms,
                    snapshot.weekend.weekday_profile
                ),
                (on, None, Some(GuardProfile::Standard))
            );
            assert_eq!(
                snapshot.profile,
                Some(if on {
                    GuardProfile::WeekendStrict
                } else {
                    GuardProfile::Standard
                })
            );
            assert!(weekend_lines(&g).is_empty());
        }
    }
}

/// The machine sleeps: across the start (one switch on waking), across the whole window (none,
/// and no line), from one weekend into the next (none).
#[test]
fn sleep_across_boundaries() {
    let own = auto(&GuardConfig::default());
    let (start, end) = (friday_start(), sunday_end());
    let mut g = guard(own.clone());
    assert_eq!(g.on_clock(start - 3 * HOUR), None);
    let switch = g
        .on_clock(start + 9 * HOUR)
        .expect("waking on Saturday morning");
    assert_eq!((switch.strict, switch.until_ms), (true, end));
    assert_eq!(g.on_clock(start + 9 * HOUR + 50), None);
    // Asleep from Saturday to the next Saturday: still inside a window, nothing to say.
    assert_eq!(g.on_clock(start + 9 * HOUR + 7 * DAY), None);
    assert_eq!(g.weekend_view().next_change_ms, Some(end + 7 * DAY));
    assert_eq!(weekend_lines(&g).len(), 1);
    // Asleep from Thursday to Monday night.
    let mut g = guard(own.clone());
    assert_eq!(g.on_clock(start - DAY), None);
    assert_eq!(g.on_clock(end + DAY), None);
    assert_eq!(g.config(), &own);
    assert_eq!(g.weekend_view().next_change_ms, Some(start + 7 * DAY));
    assert!(weekend_lines(&g).is_empty());
    // Waking after the end: one switch back, whenever that is.
    let mut g = guard(own.clone());
    g.on_clock(start - SECOND);
    assert!(g.on_clock(start).is_some());
    let switch = g.on_clock(end + 3 * DAY).expect("waking on Wednesday");
    assert_eq!((switch.strict, switch.until_ms), (false, start + 7 * DAY));
    assert_eq!(weekend_lines(&g).len(), 2);
}

/// The desk starts inside the window: the first clock reading switches and says so.
#[test]
fn start_inside_the_window() {
    let own = auto(&custom_weekday());
    let mut g = guard(own.clone());
    assert_eq!(g.config(), &own, "no clock reading yet: nothing to go by");
    assert_eq!(g.weekend_view().next_change_ms, None);
    let saturday = utc(2026, 11, 28, 14, 30, 0);
    let switch = g.on_clock(saturday).unwrap();
    assert_eq!(
        (switch.strict, switch.at_start, switch.until_ms),
        (true, true, sunday_end())
    );
    let line = format!("{} - {}", switch.what, switch.until);
    assert_eq!(
        line,
        "WEEKEND STRICT in force: the desk started inside the weekend window (Fri 20:45 - Sun 22:15 UTC) - until Sun 22:15 UTC"
    );
    assert_eq!(weekend_lines(&g), vec![line]);
    assert_eq!(g.config(), &GuardProfile::WeekendStrict.apply(&own));
    assert_eq!(g.settings(), &own);
    // Started outside it: no switch and no line.
    let mut g = guard(own.clone());
    assert_eq!(g.on_clock(utc(2026, 11, 25, 9, 0, 0)), None);
    assert!(weekend_lines(&g).is_empty());
}

/// The clock steps back over a boundary. A small step (a time sync) is not followed: no second
/// switch when the boundary is reached again, no second line. A step of five minutes or more is a
/// corrected clock: believed, one switch each way.
#[test]
fn clock_stepping_back_does_not_flap() {
    let own = auto(&GuardConfig::default());
    let strict = GuardProfile::WeekendStrict.apply(&own);
    let (start, end) = (friday_start(), sunday_end());
    // Around the start.
    let mut g = guard(own.clone());
    g.on_clock(start - 20 * SECOND);
    assert!(g.on_clock(start + 2 * SECOND).is_some());
    for back in [start - 8 * SECOND, start - 3 * SECOND, start - 1, start] {
        assert_eq!(g.on_clock(back), None, "{back}");
        assert_eq!(g.config(), &strict, "{back}");
        assert_eq!(g.weekend_clock_ms(), Some(start + 2 * SECOND));
    }
    assert_eq!(g.on_clock(start + 2 * SECOND), None);
    assert_eq!(g.on_clock(start + 3 * SECOND), None);
    assert_eq!(g.weekend_clock_ms(), Some(start + 3 * SECOND));
    assert_eq!(weekend_lines(&g).len(), 1);
    // Around the end: back inside the window by the stepped clock, yet no return to WEEKEND
    // STRICT and none of its lines.
    assert!(g.on_clock(end + SECOND).is_some());
    for back in [end - 4 * MINUTE, end - SECOND, end] {
        assert_eq!(g.on_clock(back), None, "{back}");
        assert_eq!(g.config(), &own, "{back}");
    }
    assert_eq!(g.on_clock(end + 2 * SECOND), None);
    assert_eq!(weekend_lines(&g).len(), 2);
    // A jittering clock right on the boundary, forwards and backwards a hundred times.
    let mut g = guard(own.clone());
    g.on_clock(start - MINUTE);
    let mut switches = 0;
    for step in 0..200u64 {
        let jitter = if step % 2 == 0 { 900 } else { 0 };
        if g.on_clock(start - 400 + step * 5 + jitter).is_some() {
            switches += 1;
        }
    }
    assert_eq!((switches, weekend_lines(&g).len()), (1, 1));
    // A corrected clock: two hours back out of the window is believed, and said.
    let mut g = guard(own.clone());
    g.on_clock(start - MINUTE);
    assert!(g.on_clock(start + HOUR).is_some());
    let switch = g.on_clock(start - HOUR).expect("a step of two hours");
    assert_eq!((switch.strict, switch.until_ms), (false, start));
    assert_eq!(
        switch.what,
        "STANDARD back in force: the clock moved back out of the weekend window (Fri 20:45 - Sun 22:15 UTC)"
    );
    assert_eq!(g.config(), &own);
    assert_eq!(g.on_clock(start - HOUR + 50), None);
    assert!(g.on_clock(start).is_some(), "and the start comes again");
    // ...and back into it from after the end.
    assert!(g.on_clock(end + HOUR).is_some());
    let switch = g.on_clock(end - HOUR).unwrap();
    assert!(switch.strict && !switch.at_start);
    assert_eq!(
        switch.what,
        "WEEKEND STRICT in force: the clock moved back into the weekend window (Fri 20:45 - Sun 22:15 UTC)"
    );
    assert_eq!(switch.until_ms, end);
    assert_eq!(weekend_lines(&g).len(), 5, "{:?}", weekend_lines(&g));
    // Exactly at the tolerance the step is followed; one millisecond under it is not.
    let mut g = guard(own.clone());
    g.on_clock(start + MINUTE);
    assert_eq!(
        g.on_clock(start + MINUTE - CLOCK_BACK_TOLERANCE_MS + 1),
        None
    );
    assert_eq!(g.config(), &strict);
    assert!(g
        .on_clock(start + MINUTE - CLOCK_BACK_TOLERANCE_MS)
        .is_some());
    assert_eq!(g.config(), &own);
}

/// The mode and the window change while the desk runs: in force at once (no wait for the next
/// clock reading), one line per change.
#[test]
fn mode_and_window_changes_apply_at_once() {
    let own = custom_weekday();
    let strict = GuardProfile::WeekendStrict.apply(&own);
    let saturday = utc(2026, 11, 28, 14, 30, 0);
    let mut g = guard(own.clone());
    g.on_clock(saturday);
    let set = |g: &mut Hip3Guard, edit: WeekendEdit| {
        let next = edit.apply(g.settings()).unwrap();
        g.try_set_config(next).unwrap();
    };
    let mode = |mode| WeekendEdit {
        mode: Some(mode),
        ..WeekendEdit::default()
    };
    set(&mut g, mode(WeekendMode::Auto));
    assert_eq!(g.config().oracle_trip_pct, strict.oracle_trip_pct);
    assert_eq!(g.weekend_view().next_change_ms, Some(sunday_end()));
    set(&mut g, mode(WeekendMode::Off));
    assert_eq!(g.config(), g.settings());
    assert_eq!(g.config().oracle_trip_pct, own.oracle_trip_pct);
    set(&mut g, mode(WeekendMode::On));
    assert_eq!(g.config().oracle_trip_pct, strict.oracle_trip_pct);
    assert_eq!(g.settings().oracle_trip_pct, own.oracle_trip_pct);
    set(&mut g, mode(WeekendMode::Auto));
    // The window moves away from now, and back over it.
    set(
        &mut g,
        WeekendEdit {
            start: Some(at("Sat 15:00")),
            ..WeekendEdit::default()
        },
    );
    assert_eq!(g.config().oracle_trip_pct, own.oracle_trip_pct);
    assert_eq!(
        g.weekend_view().next_change_ms,
        Some(utc(2026, 11, 28, 15, 0, 0))
    );
    set(
        &mut g,
        WeekendEdit {
            start: Some(at("Sat 14:30")),
            end: Some(at("Sat 14:31")),
            ..WeekendEdit::default()
        },
    );
    assert_eq!(g.config().oracle_trip_pct, strict.oracle_trip_pct);
    // An unchanged window, and a change of thresholds, say nothing.
    set(&mut g, mode(WeekendMode::Auto));
    let stop_moved = GuardConfig {
        oracle_stop_pct: 2.0,
        ..g.settings().clone()
    };
    g.try_set_config(stop_moved).unwrap();
    set(&mut g, mode(WeekendMode::Off));
    // A window edited while the mode is off is stored without a line.
    set(
        &mut g,
        WeekendEdit {
            end: Some(at("Mon 01:00")),
            ..WeekendEdit::default()
        },
    );
    assert_eq!(
        weekend_lines(&g),
        vec![
            "weekend AUTO on: WEEKEND STRICT every week from Fri 20:45 to Sun 22:15 UTC - in force now, until Sun 22:15 UTC",
            "weekend AUTO off: the calendar is ignored - custom thresholds in force",
            "WEEKEND STRICT switched on by hand - in force until you switch it off",
            "weekend AUTO on: WEEKEND STRICT every week from Fri 20:45 to Sun 22:15 UTC - in force now, until Sun 22:15 UTC",
            "weekend window changed: WEEKEND STRICT every week from Sat 15:00 to Sun 22:15 UTC - starts Sat 15:00 UTC",
            "weekend window changed: WEEKEND STRICT every week from Sat 14:30 to Sat 14:31 UTC - in force now, until Sat 14:31 UTC",
            "weekend AUTO off: the calendar is ignored - custom thresholds in force",
        ]
    );
    // AUTO to ON by hand, then off.
    let mut g = guard(auto(&GuardConfig::default()));
    g.on_clock(saturday);
    set(&mut g, mode(WeekendMode::On));
    set(&mut g, mode(WeekendMode::Off));
    assert_eq!(
        weekend_lines(&g)[1..],
        [
            "weekend AUTO off: WEEKEND STRICT switched on by hand - in force until you switch it off",
            "WEEKEND STRICT switched off - STANDARD in force",
        ]
    );
}

/// An empty window is refused everywhere: by the edit, by the guard's check, and a guard told
/// to take what it can keeps the window it has.
#[test]
fn empty_window_is_refused() {
    let own = auto(&GuardConfig::default());
    let edit = WeekendEdit {
        start: Some(at("Sun 22:15")),
        ..WeekendEdit::default()
    };
    assert_eq!(
        edit.apply(&own).unwrap_err(),
        "the weekend window is empty: it starts and ends at Sun 22:15 UTC - set two different times"
    );
    let empty = GuardConfig {
        weekend_start: at("Sat 10:00"),
        weekend_end: at("Sat 10:00"),
        ..own.clone()
    };
    assert!(empty.validate().unwrap_err().contains("window is empty"));
    let mut g = guard(own.clone());
    assert!(g.try_set_config(empty.clone()).is_err());
    assert_eq!(g.settings(), &own);
    g.set_config(GuardConfig {
        oracle_trip_pct: 2.0,
        ..empty.clone()
    });
    assert_eq!(g.settings().weekend_window(), WeekendWindow::default());
    assert_eq!(
        g.settings().oracle_trip_pct,
        2.0,
        "the usable part is taken"
    );
    assert!(g
        .snapshot()
        .events
        .iter()
        .any(|e| e.text.contains("window is empty")
            && e.text.contains("kept Fri 20:45 - Sun 22:15 UTC")));
    // A guard started with one runs on the default window.
    let g = Hip3Guard::new(empty);
    assert_eq!(g.settings().weekend_window(), WeekendWindow::default());
}

/// A click on a one-click profile. WEEKEND STRICT is the mode ON over the user's own thresholds;
/// STANDARD and SCALP replace the user's own thresholds, in force at once except under AUTO
/// inside the window.
#[test]
fn profile_click_by_mode() {
    use WeekendMode::{Auto, Off, On};
    let base = custom_weekday();
    let with = |mode| GuardConfig {
        weekend_mode: mode,
        ..base.clone()
    };
    for mode in [Off, On, Auto] {
        let next = choose_profile(&with(mode), GuardProfile::WeekendStrict);
        assert_eq!(
            next,
            with(On),
            "{mode:?}: the user's thresholds stay underneath"
        );
        assert_eq!(
            next.in_force(true),
            GuardProfile::WeekendStrict.apply(&with(On))
        );
    }
    for (mode, after) in [(Off, Off), (On, Off), (Auto, Auto)] {
        for profile in [GuardProfile::Standard, GuardProfile::Scalp] {
            let next = choose_profile(&with(mode), profile);
            assert_eq!(next.weekend_mode, after, "{mode:?} {profile:?}");
            assert_eq!(GuardProfile::matching(&next), Some(profile));
            assert!(next.protective_mode && next.weekend_window() == base.weekend_window());
        }
    }
    // Under AUTO inside the window the click changes what comes back when the window ends.
    let mut g = guard(with(Auto));
    g.on_clock(utc(2026, 11, 28, 12, 0, 0));
    let next = choose_profile(g.settings(), GuardProfile::Scalp);
    g.try_set_config(next).unwrap();
    assert_eq!(g.snapshot().profile, Some(GuardProfile::WeekendStrict));
    assert_eq!(
        g.snapshot().weekend.weekday_profile,
        Some(GuardProfile::Scalp)
    );
    assert!(g.on_clock(sunday_end()).is_some());
    assert_eq!(g.snapshot().profile, Some(GuardProfile::Scalp));
}

/// New thresholds and switches sent as a whole. WEEKEND STRICT's thresholds coming back while
/// it is in force change the switches only: the override is never saved as the user's own.
#[test]
fn sent_settings_never_save_the_override() {
    use WeekendMode::{Auto, Off, On};
    let mine = custom_weekday();
    let with = |mode| GuardConfig {
        weekend_mode: mode,
        ..mine.clone()
    };
    // A client reads the settings in force, flips a switch and sends them back.
    for mode in [On, Auto] {
        let own = with(mode);
        let mut round_trip = own.in_force(true);
        round_trip.auto_cancel = false;
        assert_eq!(
            edit_settings(&own, &round_trip, true),
            GuardConfig {
                auto_cancel: false,
                ..own.clone()
            },
            "{mode:?}"
        );
    }
    // A client that knows nothing of the weekend mode sends no mode and no window: kept.
    let own = GuardConfig {
        weekend_start: at("Thu 22:00"),
        ..with(Auto)
    };
    let sent = GuardConfig {
        oracle_trip_pct: 1.4,
        ..GuardConfig::default()
    };
    let next = edit_settings(&own, &sent, false);
    assert_eq!(
        next,
        GuardConfig {
            weekend_mode: Auto,
            weekend_start: at("Thu 22:00"),
            ..sent.clone()
        }
    );
    // Under AUTO inside the window new thresholds are the weekday ones; the mode stays.
    assert_eq!(edit_settings(&own, &sent, true), next);
    // Under ON other thresholds are in force at once, as before there was a mode: ON ends.
    let next = edit_settings(&with(On), &sent, true);
    assert_eq!((next.weekend_mode, next.oracle_trip_pct), (Off, 1.4));
    // WEEKEND STRICT's thresholds sent while it is not in force ask for it: the mode ON, the
    // user's own thresholds kept underneath.
    let strict = GuardProfile::WeekendStrict.apply(&GuardConfig {
        protective_mode: false,
        ..GuardConfig::default()
    });
    for mode in [Off, Auto] {
        assert_eq!(
            edit_settings(&with(mode), &strict, false),
            GuardConfig {
                weekend_mode: On,
                protective_mode: false,
                ..mine.clone()
            },
            "{mode:?}"
        );
    }
    // The mode and window a client sends along are not looked at.
    let sent = GuardConfig {
        weekend_mode: On,
        weekend_start: at("Mon 00:00"),
        weekend_end: at("Mon 00:01"),
        ..mine.clone()
    };
    assert_eq!(edit_settings(&with(Auto), &sent, false), with(Auto));
}

/// Settings saved with WEEKEND STRICT's thresholds as the user's own (before there was a mode)
/// read as the mode ON over STANDARD: the same thresholds in force, the switches kept.
#[test]
fn saved_strict_thresholds_read_as_mode_on() {
    let saved = GuardProfile::WeekendStrict.apply(&GuardConfig {
        protective_mode: true,
        auto_cancel: false,
        ..GuardConfig::default()
    });
    let read = saved.weekend_normalized();
    assert_eq!(read.weekend_mode, WeekendMode::On);
    assert_eq!(GuardProfile::matching(&read), Some(GuardProfile::Standard));
    assert!(read.protective_mode && !read.auto_cancel);
    assert_eq!(
        read.in_force(true),
        GuardConfig {
            weekend_mode: WeekendMode::On,
            ..saved.clone()
        }
    );
    assert_eq!(read.weekend_normalized(), read, "once is enough");
    // The same with AUTO written next to them by hand: WEEKEND STRICT every day is what the file
    // says, so that is what stays in force.
    assert_eq!(auto(&saved).weekend_normalized(), read);
    // Anything else is left alone.
    for other in [
        GuardConfig::default(),
        auto(&custom_weekday()),
        GuardProfile::Scalp.apply(&GuardConfig::default()),
    ] {
        assert_eq!(other.weekend_normalized(), other);
    }
    // A profile click on top of a file the guard had to correct at start (a 0% trip level).
    let broken = GuardConfig {
        oracle_trip_pct: 0.0,
        ..GuardConfig::default()
    };
    let next = choose_profile(&broken, GuardProfile::WeekendStrict);
    assert!(next.validate().is_ok(), "{next:?}");
    assert_eq!(next.weekend_mode, WeekendMode::On);
}
