// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Randomized invariant test of the HIP-3 guard.
//!
//! Random oracle / mark streams, full-precision and aggregated books, peer oracles, positions
//! (including direct flips), manual oracle stops and profile / custom settings, over several
//! markets at once. Three kinds of episode:
//! * clean: data stays well inside every threshold, so the guard must never trip
//! * dirty: an anomaly beyond a threshold (oracle gap, depth collapse, spread blow-out, one-sided
//!   book, one deployer's oracle off the others) must trip an untripped market when it hits an
//!   armed sensor; the guard stands down once every sensor has read clean data for `recover_ms`,
//!   never while the last book it saw is one-sided
//! * garbage: NaN / inf / 0 / negative readings, prices at the ends of the f64 range, books with
//!   an empty, a crossed, a zero-priced or a zero-sized side, and unusable settings: no panic, no
//!   unusable stop, unusable settings never take effect
//!
//! In every kind of episode the settings change now and then to another profile or a custom set
//! (the user's own depth window kept: the episode's books are laid out for it and for WEEKEND
//! STRICT's), also while a market is tripped.
//!
//! The weekend schedule runs through all of it: a wall clock of its own that jumps forward
//! (minutes to days) and steps back (under and over the tolerance), random weekend modes and
//! windows, profile clicks and settings sent back as a client would. After every clock reading
//! and every change the settings in force are what the schedule function says for the mode on
//! the clock the guard goes by, the user's own settings are what was last set, a switch is
//! reported exactly when the two differ from before, and no switch or change of settings alone
//! trips a market, stands one down or touches reduce-only.
//!
//! On every call: a protective close reduces and matches the position size, reduce-only and
//! cancels appear only when switched on, the trips counter matches the trip alerts, and no
//! number in a snapshot or in an alert is NaN, infinite or a negative zero, whatever came in.
//!
//! Env: FUZZ_STEPS (default 25,000), FUZZ_SEED.

use super::*;
use std::collections::BTreeMap;

struct GzRng(u64);

impl GzRng {
    fn u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn f(&mut self) -> f64 {
        (self.u64() >> 11) as f64 / (1u64 << 53) as f64
    }
    fn chance(&mut self, p: f64) -> bool {
        self.f() < p
    }
    fn range(&mut self, lo: u64, hi: u64) -> u64 {
        if hi <= lo {
            lo
        } else {
            lo + self.u64() % (hi - lo + 1)
        }
    }
    fn uni(&mut self, lo: f64, hi: f64) -> f64 {
        lo + (hi - lo) * self.f()
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum GzAnomaly {
    OracleGap(f64),
    DepthCollapse(f64),
    SpreadBlowout(f64),
    OneSided,
    PeerOracle(f64),
}

/// Sensor inputs: context, full-precision book, aggregated book, peer oracles.
const GZ_CTX: usize = 0;
const GZ_FINE: usize = 1;
const GZ_COARSE: usize = 2;
const GZ_PEERS: usize = 3;

struct GzCoin {
    name: String,
    mid: f64,
    oracle_skew: f64,
    half_bps: f64,
    level_usd: f64,
    wide: bool,
    position: Decimal,
    anomaly: Option<(GzAnomaly, u64)>,
    /// when the last anomaly ended
    calm_since: u64,
    /// first delivery of each sensor input after `calm_since`
    refreshed: [Option<u64>; 4],
    /// the last book frame the guard saw (either kind) had an empty side
    last_book_one_sided: bool,
    last_div_pct: f64,
    peers: Vec<(f64, f64)>,
    fine_fed: bool,
    /// The settings changed: the reading the guard holds was clean by the ones before, so the
    /// next event of this market is a context.
    needs_ctx: bool,
}

#[derive(Default)]
struct GzStats {
    steps: u64,
    episodes: u64,
    trips: u64,
    recoveries: u64,
    expected_trips: u64,
    stops_fired: u64,
    settings_checked: u64,
    switches: u64,
    weekend_switches: u64,
    weekend_edits: u64,
    clock_steps_back: u64,
    violations: BTreeMap<&'static str, (u64, String)>,
}

impl GzStats {
    fn bad(&mut self, kind: &'static str, detail: String) {
        let entry = self.violations.entry(kind).or_insert((0, detail));
        entry.0 += 1;
    }
}

fn gz_book(
    coin: &str,
    mid: f64,
    half_bps: f64,
    level_usd: f64,
    rng: &mut GzRng,
    one_sided: bool,
) -> L2Book {
    let mut bids = Vec::new();
    let mut asks = Vec::new();
    for i in 0..5 {
        let off = mid * (half_bps + 2.0 * i as f64) / 10_000.0;
        let size = |rng: &mut GzRng| {
            hl_core::px::from_f64(level_usd * rng.uni(0.92, 1.08) / mid).round_dp(6)
        };
        bids.push(hl_core::book::Level {
            px: hl_core::px::from_f64(mid - off).round_dp(8),
            sz: size(rng),
            n: 1,
        });
        asks.push(hl_core::book::Level {
            px: hl_core::px::from_f64(mid + off).round_dp(8),
            sz: size(rng),
            n: 1,
        });
    }
    if one_sided {
        if rng.chance(0.5) {
            bids.clear();
        } else {
            asks.clear();
        }
    }
    L2Book {
        coin: coin.to_string(),
        time_ms: 0,
        bids,
        asks,
    }
}

fn gz_config(rng: &mut GzRng) -> GuardConfig {
    let base = GuardConfig {
        auto_cancel: rng.chance(0.7),
        protective_mode: rng.chance(0.6),
        ..GuardConfig::default()
    };
    match rng.range(0, 3) {
        0 => GuardProfile::Standard.apply(&base),
        1 => GuardProfile::WeekendStrict.apply(&base),
        2 => GuardProfile::Scalp.apply(&base),
        _ => {
            let warn = rng.uni(0.2, 1.0);
            let window = rng.range(30, 600) as usize;
            GuardConfig {
                oracle_warn_pct: warn,
                oracle_trip_pct: warn * rng.uni(1.5, 3.0),
                depth_window_pct: rng.uni(0.2, 1.5),
                depth_drop_pct: rng.uni(40.0, 80.0),
                spread_mult: rng.uni(3.0, 8.0),
                spread_min_bps: rng.uni(5.0, 20.0),
                median_window: window,
                min_samples: rng.range(5, (window as u64).min(60)) as usize,
                recover_ms: rng.range(3_000, 60_000),
                auto_cancel: base.auto_cancel,
                protective_mode: base.protective_mode,
                oracle_stop_pct: rng.uni(0.5, 3.0),
                cross_deployer: rng.chance(0.6),
                cross_deployer_trip_pct: rng.uni(1.0, 5.0),
                ..base
            }
        }
    }
}

fn gz_bad_value(rng: &mut GzRng, v: f64) -> f64 {
    match rng.range(0, 9) {
        0 => f64::NAN,
        1 => f64::INFINITY,
        2 => 0.0,
        3 => -v,
        4 => f64::NEG_INFINITY,
        5 => -0.0,
        // numbers, but beyond what the arithmetic on prices can hold
        6 => f64::MAX,
        7 => f64::MIN_POSITIVE,
        8 => 1e300,
        _ => 1e-300,
    }
}

/// Turns a book into one no market sends.
fn gz_break_book(book: &mut L2Book, rng: &mut GzRng) {
    match rng.range(0, 6) {
        0 => {
            if let Some(level) = book.bids.first_mut() {
                level.px = -level.px;
            }
        }
        1 => book
            .bids
            .iter_mut()
            .for_each(|level| level.px = Decimal::ZERO),
        2 => book
            .bids
            .iter_mut()
            .chain(book.asks.iter_mut())
            .for_each(|level| level.sz = Decimal::ZERO),
        3 => {
            book.bids.clear();
            book.asks.clear();
        }
        4 => std::mem::swap(&mut book.bids, &mut book.asks),
        5 => {
            if let Some(level) = book.asks.first_mut() {
                level.px = Decimal::new(1, 20);
            }
        }
        _ => {
            if let Some(level) = book.bids.first_mut() {
                level.px = Decimal::from(10_000_000_000_000_000_000u64);
                level.sz = -level.sz;
            }
        }
    }
}

/// Settings with one to three unusable thresholds (and sometimes an unusable window): refused by
/// `try_set_config`, and `set_config` keeps every previous value, so nothing changes.
fn gz_broken_settings(g: &mut Hip3Guard, rng: &mut GzRng, st: &mut GzStats, seed: u64) {
    st.settings_checked += 1;
    let in_force = g.config().clone();
    let before = g.settings().clone();
    let mut broken = before.clone();
    for _ in 0..rng.range(1, 3) {
        let bad = [0.0, -1.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY][rng.range(0, 4) as usize];
        match rng.range(0, 7) {
            0 => broken.oracle_warn_pct = bad,
            1 => broken.oracle_trip_pct = bad,
            2 => broken.depth_window_pct = bad,
            3 => broken.depth_drop_pct = bad,
            4 => broken.spread_mult = bad,
            5 => broken.spread_min_bps = bad,
            6 => broken.oracle_stop_pct = bad,
            _ => broken.cross_deployer_trip_pct = bad,
        }
    }
    if rng.chance(0.3) {
        broken.median_window = if rng.chance(0.5) {
            0
        } else {
            MAX_MEDIAN_WINDOW + 1
        };
    }
    if rng.chance(0.2) {
        broken.weekend_end = broken.weekend_start;
    }
    if g.try_set_config(broken.clone()).is_ok()
        || g.settings() != &before
        || g.config() != &in_force
    {
        st.bad(
            "unusable settings accepted by try_set_config",
            format!("seed {seed:#x}: {broken:?}"),
        );
    }
    g.set_config(broken.clone());
    if g.settings() != &before || g.config() != &in_force || g.config().validate().is_err() {
        st.bad(
            "unusable settings took effect through set_config",
            format!("seed {seed:#x}: {broken:?} -> {:?}", g.config()),
        );
    }
}

fn gz_week_time(rng: &mut GzRng) -> WeekTime {
    WeekTime::new(
        rng.range(0, 6) as u8,
        rng.range(0, 23) as u8,
        rng.range(0, 59) as u8,
    )
    .expect("a minute of the week")
}

/// A change of the weekend mode, of the window (never an empty one), or of both.
fn gz_weekend_edit(rng: &mut GzRng, own: &GuardConfig) -> weekend::WeekendEdit {
    let mode = [
        WeekendMode::Off,
        WeekendMode::On,
        WeekendMode::Auto,
        WeekendMode::Auto,
    ][rng.range(0, 3) as usize];
    let mut edit = weekend::WeekendEdit {
        mode: rng.chance(0.8).then_some(mode),
        ..Default::default()
    };
    if rng.chance(0.5) {
        let start = gz_week_time(rng);
        let end = gz_week_time(rng);
        if start != end {
            edit.start = Some(start);
            edit.end = Some(end);
        }
    } else if rng.chance(0.3) {
        let end = gz_week_time(rng);
        if end != own.weekend_start {
            edit.end = Some(end);
        }
    }
    edit
}

/// What a switch or a change of settings alone must leave as it is, per market.
type GzStanding = (
    u32,
    Vec<(String, bool, bool, Option<u64>, Option<OracleStop>)>,
);

fn gz_standing(g: &Hip3Guard) -> GzStanding {
    let snapshot = g.snapshot();
    let coins = snapshot
        .coins
        .into_iter()
        .map(|c| {
            (
                c.coin,
                c.status == GuardStatus::Tripped,
                c.reduce_only,
                c.tripped_since_ms,
                c.oracle_stop,
            )
        })
        .collect();
    (snapshot.trips, coins)
}

/// The weekend schedule as the fuzzer follows it: the user's own settings, and the clock the
/// guard goes by (a small backward step is not followed).
struct GzSchedule {
    own: GuardConfig,
    clock: Option<u64>,
}

impl GzSchedule {
    fn strict(&self) -> bool {
        self.own.weekend_strict(self.clock)
    }

    /// The guard's settings, clock and settings in force against the schedule.
    fn check(&self, g: &Hip3Guard, st: &mut GzStats, seed: u64, after: &str) {
        let view = g.weekend_view();
        let expected = self.own.in_force(self.strict());
        if g.settings() != &self.own {
            st.bad(
                "the user's own settings are not what was last set",
                format!(
                    "seed {seed:#x} after {after}: {:?} != {:?}",
                    g.settings(),
                    self.own
                ),
            );
        }
        if g.weekend_clock_ms() != self.clock {
            st.bad(
                "the schedule clock is not the one expected",
                format!(
                    "seed {seed:#x} after {after}: {:?} != {:?}",
                    g.weekend_clock_ms(),
                    self.clock
                ),
            );
        }
        if g.config() != &expected || view.strict != self.strict() {
            st.bad(
                "the settings in force are not what the schedule says",
                format!(
                    "seed {seed:#x} after {after}: clock {:?} mode {:?} window {}: strict {} (expected {}), in force {:?}",
                    self.clock,
                    self.own.weekend_mode,
                    self.own.weekend_window(),
                    view.strict,
                    self.strict(),
                    g.config()
                ),
            );
        }
        let next = (self.own.weekend_mode == WeekendMode::Auto)
            .then_some(self.clock)
            .flatten()
            .map(|now| self.own.weekend_window().next_change(now));
        if view.next_change_ms != next
            || next.is_some_and(|at| {
                self.clock
                    .is_some_and(|now| at <= now || at - now > 7 * 86_400_000)
            })
        {
            st.bad(
                "the next change is not the window's next boundary",
                format!(
                    "seed {seed:#x} after {after}: {:?} != {next:?}",
                    view.next_change_ms
                ),
            );
        }
    }

    /// A clock reading: the guard reports a switch exactly when the schedule's answer changes.
    fn read_clock(&mut self, g: &mut Hip3Guard, wall: u64, st: &mut GzStats, seed: u64) -> bool {
        let standing = gz_standing(g);
        let was = self.strict();
        let back = self.clock.map_or(0, |seen| seen.saturating_sub(wall));
        if back == 0 || back >= weekend::CLOCK_BACK_TOLERANCE_MS {
            self.clock = Some(wall);
        }
        let now = self.strict();
        let logged = g.events.len();
        let switch = g.on_clock(wall);
        match &switch {
            Some(switch) if was != now && switch.strict == now => st.weekend_switches += 1,
            None if was == now => {}
            _ => st.bad(
                "a switch reported without a boundary crossed, or one crossed without a switch",
                format!("seed {seed:#x} clock {wall}: was {was}, now {now}, reported {switch:?}"),
            ),
        }
        // the guard's log keeps its last 200 events
        let one_line = match &switch {
            Some(switch) => {
                g.events.back().is_some_and(|e| {
                    e.kind == "weekend" && e.text == format!("{} - {}", switch.what, switch.until)
                }) && (g.events.len() == logged + 1 || logged == 200)
            }
            None => g.events.len() == logged,
        };
        if !one_line {
            st.bad(
                "not exactly one log line per switch",
                format!("seed {seed:#x} clock {wall}: {switch:?}"),
            );
        }
        if gz_standing(g) != standing {
            st.bad(
                "a clock reading alone changed a trip, reduce-only or a stop",
                format!("seed {seed:#x} clock {wall}: {standing:?}"),
            );
        }
        self.check(g, st, seed, "a clock reading");
        switch.is_some()
    }

    /// New settings of the user's own, as `try_set_config` takes them.
    fn set(&mut self, g: &mut Hip3Guard, own: GuardConfig, st: &mut GzStats, seed: u64) {
        let standing = gz_standing(g);
        match g.try_set_config(own.clone()) {
            Ok(()) => self.own = own,
            Err(error) => st.bad(
                "usable settings refused",
                format!("seed {seed:#x}: {error}: {own:?}"),
            ),
        }
        if gz_standing(g) != standing {
            st.bad(
                "a change of settings alone changed a trip, reduce-only or a stop",
                format!("seed {seed:#x}: {standing:?}"),
            );
        }
        self.check(g, st, seed, "a change of settings");
    }
}

/// kind: 0 = clean, 1 = dirty, 2 = garbage
fn gz_episode(seed: u64, kind: u8, st: &mut GzStats, steps: u64) {
    let mut rng = GzRng(seed);
    let mut g = Hip3Guard::new(gz_config(&mut rng));
    let mut schedule = GzSchedule {
        own: g.settings().clone(),
        clock: None,
    };
    // Some time in the five weeks from Monday 2026-11-02, often minutes before a boundary of
    // the window in use.
    let mut wall = 1_793_577_600_000 + rng.range(0, 35 * 86_400_000);
    if rng.chance(0.6) {
        let edit = gz_weekend_edit(&mut rng, &schedule.own);
        let own = edit.apply(&schedule.own).expect("no empty window");
        if rng.chance(0.5) {
            wall = own.weekend_window().next_change(wall) - rng.range(1, 1_200_000);
        }
        schedule.set(&mut g, own, st, seed);
    }
    let mut cfg = g.config().clone();
    // Books are laid out for the user's own depth window and for WEEKEND STRICT's: a normal
    // market has every level inside the narrower one, a wide one has none inside the wider.
    let own_window = schedule.own.depth_window_pct;
    let strict_window = GuardProfile::WeekendStrict
        .apply(&schedule.own)
        .depth_window_pct;
    let n = rng.range(1, 3) as usize;
    let mut coins: Vec<GzCoin> = (0..n)
        .map(|i| {
            let wide = rng.chance(0.25);
            let half_bps = if wide {
                own_window.max(strict_window) * 100.0 + rng.uni(20.0, 120.0)
            } else {
                rng.uni(0.5, (own_window.min(strict_window) * 100.0 * 0.4).max(0.6))
            };
            GzCoin {
                name: format!("dx{i}:C{i}"),
                mid: rng.uni(5.0, 30_000.0),
                oracle_skew: 0.0,
                half_bps,
                level_usd: rng.uni(2_000.0, 200_000.0),
                wide,
                position: Decimal::ZERO,
                anomaly: None,
                calm_since: 0,
                refreshed: [None; 4],
                last_book_one_sided: false,
                last_div_pct: 0.0,
                peers: (0..rng.range(0, 3))
                    .map(|_| (rng.uni(-0.001, 0.001), rng.uni(-0.001, 0.001)))
                    .collect(),
                fine_fed: false,
                needs_ctx: false,
            }
        })
        .collect();
    for c in &coins {
        g.watch(&c.name);
    }
    st.episodes += 1;
    let mut now = 1_000u64;
    for _ in 0..steps {
        st.steps += 1;
        let elapsed = rng.range(100, 1_200);
        now += elapsed;
        wall += elapsed;
        // The wall clock: a sleep (any length, or until just before the next boundary, which
        // the readings that follow then cross at their own pace), a time sync, a clock set right
        // by hand.
        match rng.range(0, 999) {
            0..=3 => wall += rng.range(60_000, 3 * 86_400_000),
            4..=7 => {
                let boundary = schedule.own.weekend_window().next_change(wall);
                wall = boundary - rng.range(1, 3_000).min(boundary - wall);
            }
            8..=11 => {
                wall -= rng.range(1, weekend::CLOCK_BACK_TOLERANCE_MS - 1);
                st.clock_steps_back += 1;
            }
            12 => {
                wall -= rng.range(weekend::CLOCK_BACK_TOLERANCE_MS, 2 * 86_400_000);
                st.clock_steps_back += 1;
            }
            _ => {}
        }
        let mut settings_changed = schedule.read_clock(&mut g, wall, st, seed);
        if kind == 2 && rng.chance(0.01) {
            gz_broken_settings(&mut g, &mut rng, st, seed);
            schedule.check(&g, st, seed, "unusable settings");
        }
        if rng.chance(0.002) {
            let own = GuardConfig {
                depth_window_pct: own_window,
                weekend_mode: schedule.own.weekend_mode,
                weekend_start: schedule.own.weekend_start,
                weekend_end: schedule.own.weekend_end,
                ..gz_config(&mut rng)
            };
            schedule.set(&mut g, own, st, seed);
            st.switches += 1;
            settings_changed = true;
        }
        if rng.chance(0.004) {
            let own = &schedule.own;
            let next = match rng.range(0, 3) {
                // the mode, the window
                0 | 1 => gz_weekend_edit(&mut rng, own)
                    .apply(own)
                    .expect("no empty window"),
                // a click on a one-click profile
                2 => weekend::choose_profile(own, GuardProfile::ALL[rng.range(0, 2) as usize]),
                // a client sends back the settings in force with a switch flipped
                _ => {
                    let mut sent = g.config().clone();
                    if rng.chance(0.5) {
                        sent.auto_cancel = !sent.auto_cancel;
                    } else {
                        sent.protective_mode = !sent.protective_mode;
                    }
                    weekend::edit_settings(own, &sent, schedule.strict())
                }
            };
            // a profile brings its own depth window: the episode's books need the one they have
            let own = GuardConfig {
                depth_window_pct: own_window,
                ..next
            };
            schedule.set(&mut g, own, st, seed);
            st.weekend_edits += 1;
            settings_changed = true;
        }
        if settings_changed {
            // With other thresholds in force, the reading the guard holds was clean by the ones
            // before. The switches and the schedule alone judge no reading.
            let before = std::mem::replace(&mut cfg, g.config().clone());
            let same_thresholds = GuardConfig {
                auto_cancel: before.auto_cancel,
                protective_mode: before.protective_mode,
                weekend_mode: before.weekend_mode,
                weekend_start: before.weekend_start,
                weekend_end: before.weekend_end,
                ..cfg.clone()
            } == before;
            if !same_thresholds {
                for c in coins.iter_mut() {
                    c.needs_ctx = true;
                    c.calm_since = now;
                    c.refreshed = [None; 4];
                }
            }
        }
        let ci = rng.range(0, n as u64 - 1) as usize;
        {
            let c = &mut coins[ci];
            if let Some((_, until)) = c.anomaly {
                if now >= until {
                    c.anomaly = None;
                    c.oracle_skew = 0.0;
                    c.calm_since = now;
                    c.refreshed = [None; 4];
                }
            } else if kind == 1
                && now.saturating_sub(c.calm_since) > cfg.recover_ms + 30_000
                && rng.chance(0.01)
            {
                let sign = if rng.chance(0.5) { 1.0 } else { -1.0 };
                let anomaly = match rng.range(0, 4) {
                    0 => GzAnomaly::OracleGap(sign * cfg.oracle_trip_pct * rng.uni(1.05, 3.0)),
                    1 => GzAnomaly::DepthCollapse(
                        1.0 - (cfg.depth_drop_pct / 100.0 * rng.uni(1.15, 1.4) + 0.1).min(0.99),
                    ),
                    2 => GzAnomaly::SpreadBlowout(cfg.spread_mult * rng.uni(1.4, 3.0)),
                    3 => GzAnomaly::OneSided,
                    _ => GzAnomaly::PeerOracle(
                        sign * cfg.cross_deployer_trip_pct * rng.uni(1.1, 3.0),
                    ),
                };
                if let GzAnomaly::PeerOracle(pct) = anomaly {
                    c.oracle_skew = pct / 100.0;
                }
                c.anomaly = Some((anomaly, now + rng.range(1_000, 30_000)));
            }
            c.mid *= 1.0 + rng.uni(-0.0002, 0.0002);
        }
        let trips_before = u64::from(g.snapshot().trips);
        let (was_tripped, stop_before) = g
            .snapshot()
            .coins
            .iter()
            .find(|s| s.coin == coins[ci].name)
            .map(|s| (s.status == GuardStatus::Tripped, s.oracle_stop.clone()))
            .unwrap_or((false, None));
        let (hist_len, spread_len, depth_median, spread_median, peers_validated) = g
            .coins
            .get(&coins[ci].name)
            .map(|cg| {
                (
                    cg.depth_history.len(),
                    cg.spread_history.len(),
                    median(&cg.depth_history),
                    median(&cg.spread_history),
                    cg.peers_validated,
                )
            })
            .unwrap_or((0, 0, None, None, false));
        // each sensor is trusted once its own series has the warm-up samples
        let baseline_ready = hist_len >= cfg.min_samples.max(1);
        let spread_ready = spread_len >= cfg.min_samples.max(1);

        let garbage = kind == 2 && !coins[ci].needs_ctx && rng.chance(0.2);
        let mut expect_trip: Option<String> = None;
        let mut finite_inputs = !garbage;
        let event = if coins[ci].needs_ctx {
            0
        } else {
            rng.range(0, 99)
        };
        let c = &mut coins[ci];
        let anomaly = c.anomaly.map(|a| a.0);
        let cmds = if event < 35 {
            let oracle = c.mid * (1.0 + c.oracle_skew);
            let mut mark = oracle * (1.0 + rng.uni(-0.8, 0.8) * cfg.oracle_warn_pct / 100.0);
            if let Some(GzAnomaly::OracleGap(pct)) = anomaly {
                mark = oracle * (1.0 + pct / 100.0);
            }
            let (mut m, mut o) = (mark, oracle);
            if garbage {
                if rng.chance(0.5) {
                    m = gz_bad_value(&mut rng, m);
                } else {
                    o = gz_bad_value(&mut rng, o);
                }
            }
            let div = (m - o) / o * 100.0;
            // a distance that is not a number is no reading: the one before stands
            if o > 0.0 && o.is_finite() && m > 0.0 && m.is_finite() && div.is_finite() {
                c.last_div_pct = div;
                c.needs_ctx = false;
                if c.last_div_pct.abs() >= cfg.oracle_trip_pct * 1.000_001 {
                    expect_trip = Some(format!("oracle gap {:.3}%", c.last_div_pct));
                }
            }
            c.refreshed[GZ_CTX].get_or_insert(now);
            g.on_ctx(&c.name, m, o, now)
        } else if event < 60 {
            let mut half = c.half_bps * rng.uni(0.93, 1.07);
            if let Some(GzAnomaly::SpreadBlowout(mult)) = anomaly {
                half = (c.half_bps * mult).max(cfg.spread_min_bps * 0.65 + c.half_bps);
            }
            let one_sided = anomaly == Some(GzAnomaly::OneSided);
            let mut book = gz_book(&c.name, c.mid, half, c.level_usd, &mut rng, one_sided);
            if garbage {
                gz_break_book(&mut book, &mut rng);
                finite_inputs = false;
            }
            c.fine_fed = true;
            c.last_book_one_sided = one_sided;
            c.refreshed[GZ_FINE].get_or_insert(now);
            let spread = book.spread_bps().unwrap_or(f64::INFINITY);
            if spread_ready && !garbage {
                if let Some(med) = spread_median {
                    let limit = (med * cfg.spread_mult).max(cfg.spread_min_bps);
                    if spread >= limit * 1.000_001 {
                        expect_trip = Some(format!("fine spread {spread:.2} vs limit {limit:.2}"));
                    }
                }
            }
            g.on_fine_book(&book, now)
        } else if event < 85 {
            let mut usd = c.level_usd;
            if let Some(GzAnomaly::DepthCollapse(keep)) = anomaly {
                usd *= keep;
            }
            let mut half = c.half_bps * rng.uni(0.93, 1.07);
            if let Some(GzAnomaly::SpreadBlowout(mult)) = anomaly {
                if !c.fine_fed {
                    half = (c.half_bps * mult).max(cfg.spread_min_bps * 0.65 + c.half_bps);
                }
            }
            let one_sided = anomaly == Some(GzAnomaly::OneSided);
            let mut book = gz_book(&c.name, c.mid, half, usd, &mut rng, one_sided);
            if garbage {
                gz_break_book(&mut book, &mut rng);
                finite_inputs = false;
            }
            c.last_book_one_sided = one_sided;
            c.refreshed[GZ_COARSE].get_or_insert(now);
            let depth = book
                .depth_usd_within(cfg.depth_window_pct)
                .map(|(b, a)| b + a)
                .unwrap_or(0.0);
            let spread = book.spread_bps().unwrap_or(f64::INFINITY);
            if baseline_ready {
                if let Some(med) = depth_median.filter(|m| *m > 0.0) {
                    let drop = (1.0 - depth / med) * 100.0;
                    if drop >= cfg.depth_drop_pct * 1.000_001 {
                        expect_trip = Some(format!("depth drop {drop:.1}%"));
                    }
                }
            }
            if spread_ready {
                if let Some(med) = spread_median {
                    let limit = (med * cfg.spread_mult).max(cfg.spread_min_bps);
                    if (!c.fine_fed || !spread.is_finite()) && spread >= limit * 1.000_001 {
                        expect_trip =
                            Some(format!("aggregated spread {spread:.2} vs limit {limit:.2}"));
                    }
                }
            }
            g.on_book(&book, now)
        } else if event < 95 {
            let own_oracle = c.mid * (1.0 + c.oracle_skew);
            let mut peers: Vec<(f64, f64)> = c
                .peers
                .iter()
                .map(|(o, p)| (c.mid * (1.0 + o), c.mid * (1.0 + p)))
                .collect();
            let (mut oo, mut op) = (own_oracle, own_oracle);
            if garbage {
                if rng.chance(0.5) {
                    oo = gz_bad_value(&mut rng, oo);
                } else if let Some(first) = peers.first_mut() {
                    first.0 = gz_bad_value(&mut rng, first.0);
                } else {
                    op = gz_bad_value(&mut rng, op);
                }
            }
            c.refreshed[GZ_PEERS].get_or_insert(now);
            if !garbage && cfg.cross_deployer && peers_validated && !peers.is_empty() {
                if let Some(reading) = peer_oracle_reading(oo, op, &peers) {
                    if reading.deviation_pct.abs() >= cfg.cross_deployer_trip_pct * 1.000_001 {
                        expect_trip = Some(format!("peer oracle {:.3}%", reading.deviation_pct));
                    }
                }
            }
            g.on_peer_oracles(&c.name, oo, op, &peers, now)
        } else if event < 98 {
            c.position = match rng.range(0, 3) {
                0 => Decimal::ZERO,
                1 => -c.position,
                _ => hl_core::px::from_f64(rng.uni(-50.0, 50.0)).round_dp(3),
            };
            g.on_position(&c.name, c.position);
            Vec::new()
        } else {
            if !c.position.is_zero() && kind != 0 {
                let oracle = c.mid * (1.0 + c.oracle_skew);
                let dist = rng.uni(0.0001, 0.003);
                let stop = if c.position > Decimal::ZERO {
                    oracle * (1.0 - dist)
                } else {
                    oracle * (1.0 + dist)
                };
                let _ = g.set_manual_stop(&c.name, stop, c.position, now);
            }
            Vec::new()
        };
        let (cname, cwide, cpos, last_one_sided, last_div) = (
            c.name.clone(),
            c.wide,
            c.position,
            c.last_book_one_sided,
            c.last_div_pct,
        );

        let after = g.snapshot();
        let coin_after = after.coins.iter().find(|s| s.coin == cname).cloned();
        let detail = |extra: &str| {
            format!("seed {seed:#x} kind {kind} coin {cname} wide {cwide} anomaly {anomaly:?} t {now}: {extra} | cmds {cmds:?} | cfg {cfg:?}")
        };
        let tripped_now =
            cmds.iter().any(|cmd| matches!(cmd, GuardCmd::Alert { coin, level: AlertLevel::Critical, message } if *coin == cname && !message.starts_with("oracle stop")));
        if tripped_now {
            st.trips += 1;
        }
        let protective = |cmd: &GuardCmd| {
            matches!(
                cmd,
                GuardCmd::Alert {
                    level: AlertLevel::Critical,
                    ..
                } | GuardCmd::CancelOrders { .. }
                    | GuardCmd::SetReduceOnly { on: true, .. }
                    | GuardCmd::ClosePosition { .. }
            )
        };
        if kind == 0 && cmds.iter().any(protective) {
            st.bad("tripped on clean data", detail(""));
        }
        if let Some(why) = &expect_trip {
            if !was_tripped && finite_inputs {
                st.expected_trips += 1;
                if !tripped_now {
                    st.bad("did not trip beyond a threshold", detail(why));
                }
            }
        }
        for cmd in &cmds {
            match cmd {
                GuardCmd::ClosePosition { is_buy, sz, .. } => {
                    st.stops_fired += 1;
                    if cpos.is_zero() || *is_buy != (cpos < Decimal::ZERO) || *sz != cpos.abs() {
                        st.bad("protective close not in the reducing direction / not the position's size", detail(&format!("position {cpos}")));
                    }
                    let oracle = coin_after.as_ref().and_then(|s| s.sensors.oracle_px);
                    if !oracle.is_some_and(|o| o.is_finite() && o > 0.0) {
                        st.bad(
                            "oracle stop fired on an unusable oracle reading",
                            detail(&format!("oracle {oracle:?}, stop before {stop_before:?}")),
                        );
                    }
                }
                GuardCmd::CancelOrders { .. } if !cfg.auto_cancel => {
                    st.bad("cancel with auto-cancel off", detail(""))
                }
                GuardCmd::SetReduceOnly { on: true, .. } if !cfg.protective_mode => {
                    st.bad("reduce-only with protective mode off", detail(""))
                }
                GuardCmd::Resume { .. } => {
                    st.recoveries += 1;
                    if last_one_sided && spread_ready && spread_median.is_some() {
                        st.bad(
                            "stood down while the last book seen is one-sided",
                            detail(""),
                        );
                    }
                    if last_div.abs() >= cfg.oracle_trip_pct {
                        st.bad(
                            "stood down while the oracle gap is beyond the limit",
                            detail(""),
                        );
                    }
                }
                _ => {}
            }
        }
        if u64::from(after.trips) != trips_before + u64::from(tripped_now) {
            st.bad(
                "trips counter does not match the trip alerts",
                detail(&format!("{trips_before} -> {}", after.trips)),
            );
        }
        if let Some(s) = &coin_after {
            if let Some(stop) = &s.oracle_stop {
                if !(stop.stop_px.is_finite() && stop.stop_px > 0.0) {
                    st.bad(
                        "oracle stop armed at an unusable price",
                        detail(&format!("{stop:?}")),
                    );
                }
            }
            let x = &s.sensors;
            let stop_px = s.oracle_stop.as_ref().map(|stop| stop.stop_px);
            let numbers = [
                x.mark_px,
                x.oracle_px,
                x.oracle_div_pct,
                x.depth_usd,
                x.depth_median_usd,
                x.depth_drop_pct,
                x.spread_bps,
                x.spread_median_bps,
                x.peer_oracle_median,
                x.peer_oracle_dev_pct,
                stop_px,
            ];
            if numbers
                .iter()
                .flatten()
                .any(|v| !v.is_finite() || (*v == 0.0 && v.is_sign_negative()))
            {
                st.bad(
                    "NaN, an infinity or a negative zero in a snapshot",
                    detail(&format!("{x:?} stop {stop_px:?}")),
                );
            }
            let said = cmds.iter().filter_map(|cmd| match cmd {
                GuardCmd::Alert { message, .. } => Some(message),
                GuardCmd::ClosePosition { reason, .. } => Some(reason),
                _ => None,
            });
            if said
                .chain(s.reasons.iter())
                .any(|text| text.contains("NaN") || text.contains("inf"))
            {
                st.bad(
                    "NaN or an infinity in an alert",
                    detail(&format!("{:?}", s.reasons)),
                );
            }
            if s.reduce_only != g.is_reduce_only(&cname) {
                st.bad("reduce-only flag inconsistent", detail(""));
            }
            // Once every sensor input has delivered clean data after the anomaly ended, the guard
            // stands down within recover_ms (plus slack for the next evaluation).
            let c = &mut coins[ci];
            let mut needed = vec![GZ_CTX, GZ_COARSE];
            if c.fine_fed {
                needed.push(GZ_FINE);
            }
            if cfg.cross_deployer && !c.peers.is_empty() {
                needed.push(GZ_PEERS);
            }
            let clean_start = needed
                .iter()
                .map(|&i| c.refreshed[i])
                .collect::<Option<Vec<u64>>>()
                .and_then(|v| v.into_iter().max());
            let clean = c.anomaly.is_none()
                && !c.last_book_one_sided
                && c.last_div_pct.abs() < cfg.oracle_warn_pct;
            if let Some(start) = clean_start {
                if s.status == GuardStatus::Tripped
                    && clean
                    && kind != 2
                    && c.calm_since > 0
                    && now > start + cfg.recover_ms + 10_000
                {
                    st.bad(
                        "still tripped long after every sensor read clean data",
                        detail(&format!("calm since {}, clean since {start}", c.calm_since)),
                    );
                    c.calm_since = now;
                    c.refreshed = [None; 4];
                }
            }
        }
        // No sensor input moves the schedule.
        schedule.check(&g, st, seed, "a sensor input");
    }
}

#[test]
fn fuzz_guard_keeps_its_invariants() {
    let env_u64 = |name: &str| std::env::var(name).ok().and_then(|s| s.parse::<u64>().ok());
    let target = env_u64("FUZZ_STEPS").unwrap_or(25_000);
    let seed0 = env_u64("FUZZ_SEED").unwrap_or(0xC0FFEE);
    let mut st = GzStats::default();
    let mut episode = 0u64;
    let started = std::time::Instant::now();
    while st.steps < target {
        episode += 1;
        let kind = (episode % 3) as u8;
        gz_episode(
            seed0 ^ episode.wrapping_mul(0x9E37_79B9_7F4A_7C15),
            kind,
            &mut st,
            3_000,
        );
    }
    println!(
        "guard fuzz: {} steps, {} episodes, {} trips ({} must-trip checks), {} recoveries, {} protective closes, {} unusable settings checked, {} changes of settings, {} weekend switches by the clock ({} clock steps back), {} weekend mode / window / profile changes; {:.1} s",
        st.steps,
        st.episodes,
        st.trips,
        st.expected_trips,
        st.recoveries,
        st.stops_fired,
        st.settings_checked,
        st.switches,
        st.weekend_switches,
        st.clock_steps_back,
        st.weekend_edits,
        started.elapsed().as_secs_f64()
    );
    for (kind, (count, detail)) in &st.violations {
        let shown: String = detail.chars().take(1_500).collect();
        println!("VIOLATION x{count}: {kind}\n    first: {shown}\n");
    }
    assert!(
        st.violations.is_empty(),
        "{} invariant(s) violated",
        st.violations.len()
    );
}
