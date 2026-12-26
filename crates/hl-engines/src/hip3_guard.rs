// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! HIP-3 guard: a watchdog for oracle divergence, vanishing depth and blown-out spreads.
//!
//! HIP-3 markets (stocks, indices, commodities) trade around the clock while their underlying
//! venues do not, so outside regular hours an oracle can go stale, books empty out and one
//! aggressive order can print far from fair value. Three sensors per market:
//!
//! 1. oracle divergence: `|mark - oracle| / oracle` above a threshold
//! 2. depth collapse: resting notional near the mid far below its rolling median
//! 3. spread blow-out: the spread at a multiple of its rolling median
//!
//! A trip asks the execution layer to cancel the market's resting orders and raises an alert.
//! Optionally it also makes the market reduce-only and arms a stop evaluated on the oracle price
//! instead of on trades, so a one-print squeeze in a thin book cannot stop the position out.
//!
//! The rolling medians are frozen while tripped (the anomaly must not become the new normal) and
//! the guard stands down only after conditions have been normal for a while.
//!
//! A fired oracle stop stays armed for whatever its close leaves: it fires again on the next
//! reading beyond the level once the position update shows a change (or after a while without
//! one). Unusable readings and settings (zero, negative, NaN) are never acted upon: a reading is
//! ignored, a setting keeps its previous value. Whatever comes in, every number in a snapshot is
//! finite and none is a negative zero.

use crate::EngineEvent;
use hl_core::book::L2Book;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, VecDeque};

#[path = "hip3_weekend.rs"]
pub mod weekend;
pub use weekend::{WeekTime, WeekendMode, WeekendView, WeekendWindow};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct GuardConfig {
    /// Divergence that raises a warning, in percent.
    pub oracle_warn_pct: f64,
    /// Divergence that trips the guard, in percent.
    pub oracle_trip_pct: f64,
    /// Depth is measured within this many percent of the mid.
    pub depth_window_pct: f64,
    /// Trip when depth falls this many percent below its rolling median.
    pub depth_drop_pct: f64,
    /// Trip when the spread exceeds this multiple of its rolling median...
    pub spread_mult: f64,
    /// ...and is at least this wide in basis points (ignores noise on one-tick spreads).
    pub spread_min_bps: f64,
    /// Number of one-second samples in the rolling medians.
    pub median_window: usize,
    /// Samples required before the depth and spread sensors are trusted.
    pub min_samples: usize,
    /// Conditions must stay normal this long before the guard stands down.
    pub recover_ms: u64,
    pub auto_cancel: bool,
    /// Also switch the market to reduce-only and arm the oracle stop.
    pub protective_mode: bool,
    /// Oracle stop distance from the oracle price at the moment of the trip, in percent.
    pub oracle_stop_pct: f64,
    /// Compare this market's oracle with the median oracle of the other deployers listing the
    /// same underlying (same units only).
    pub cross_deployer: bool,
    /// ...and trip when it is this many percent away from that median.
    pub cross_deployer_trip_pct: f64,
    /// When WEEKEND STRICT replaces the thresholds above: never, always, or inside the weekly
    /// window below (see [`weekend`]).
    pub weekend_mode: WeekendMode,
    /// The weekly window of the `auto` mode, in UTC: from this weekday and time...
    pub weekend_start: WeekTime,
    /// ...to this one.
    pub weekend_end: WeekTime,
}

impl Default for GuardConfig {
    fn default() -> Self {
        GuardConfig {
            oracle_warn_pct: 0.5,
            oracle_trip_pct: 1.0,
            depth_window_pct: 0.5,
            depth_drop_pct: 65.0,
            spread_mult: 6.0,
            spread_min_bps: 15.0,
            median_window: 300,
            min_samples: 20,
            recover_ms: 20_000,
            auto_cancel: true,
            protective_mode: false,
            oracle_stop_pct: 1.5,
            cross_deployer: false,
            cross_deployer_trip_pct: 1.5,
            weekend_mode: WeekendMode::Off,
            weekend_start: WeekendWindow::default().start,
            weekend_end: WeekendWindow::default().end,
        }
    }
}

/// Longest rolling median: an hour of one-second samples. Capped because the median is
/// recomputed on every book update.
pub const MAX_MEDIAN_WINDOW: usize = 3_600;

impl GuardConfig {
    /// Why these settings cannot be used, if they cannot. Thresholds must be positive (a zero
    /// trip level would trip every market), `spread_mult` above 1, the warning below the trip,
    /// `oracle_stop_pct` below 100, `min_samples` must fit in `median_window`, and the weekend
    /// window must not be empty.
    pub fn validate(&self) -> Result<(), String> {
        let problems = self.clone().check(None);
        if problems.is_empty() {
            Ok(())
        } else {
            Err(problems.join("; "))
        }
    }

    /// These settings with every unusable value replaced by `fallback`'s (itself valid; the
    /// warm-up sample count is clamped to the window instead), and a note per correction.
    pub fn sanitized(&self, fallback: &GuardConfig) -> (GuardConfig, Vec<String>) {
        let mut cfg = self.clone();
        let notes = cfg.check(Some(fallback));
        (cfg, notes)
    }

    /// Checks every setting; with a fallback, also replaces what is unusable.
    fn check(&mut self, fallback: Option<&GuardConfig>) -> Vec<String> {
        fn positive(v: f64) -> bool {
            v > 0.0 && v.is_finite()
        }
        fn percent_up_to_100(v: f64) -> bool {
            positive(v) && v <= 100.0
        }
        fn percent_below_100(v: f64) -> bool {
            positive(v) && v < 100.0
        }
        fn above_one(v: f64) -> bool {
            v > 1.0 && v.is_finite()
        }
        fn fix(
            notes: &mut Vec<String>,
            name: &str,
            value: &mut f64,
            fallback: Option<f64>,
            ok: fn(f64) -> bool,
            rule: &str,
        ) {
            if ok(*value) {
                return;
            }
            match fallback {
                Some(kept) => {
                    notes.push(format!("{name} {value} must be {rule} - kept {kept}"));
                    *value = kept;
                }
                None => notes.push(format!("{name} {value} must be {rule}")),
            }
        }
        let mut notes = Vec::new();
        let f = fallback;
        fix(
            &mut notes,
            "oracle_warn_pct",
            &mut self.oracle_warn_pct,
            f.map(|f| f.oracle_warn_pct),
            positive,
            "a positive number",
        );
        fix(
            &mut notes,
            "oracle_trip_pct",
            &mut self.oracle_trip_pct,
            f.map(|f| f.oracle_trip_pct),
            positive,
            "a positive number",
        );
        fix(
            &mut notes,
            "depth_window_pct",
            &mut self.depth_window_pct,
            f.map(|f| f.depth_window_pct),
            positive,
            "a positive number",
        );
        fix(
            &mut notes,
            "depth_drop_pct",
            &mut self.depth_drop_pct,
            f.map(|f| f.depth_drop_pct),
            percent_up_to_100,
            "above 0 and at most 100",
        );
        fix(
            &mut notes,
            "spread_mult",
            &mut self.spread_mult,
            f.map(|f| f.spread_mult),
            above_one,
            "greater than 1",
        );
        fix(
            &mut notes,
            "spread_min_bps",
            &mut self.spread_min_bps,
            f.map(|f| f.spread_min_bps),
            positive,
            "a positive number",
        );
        fix(
            &mut notes,
            "oracle_stop_pct",
            &mut self.oracle_stop_pct,
            f.map(|f| f.oracle_stop_pct),
            percent_below_100,
            "above 0 and below 100",
        );
        let cross = f.map(|f| f.cross_deployer_trip_pct);
        fix(
            &mut notes,
            "cross_deployer_trip_pct",
            &mut self.cross_deployer_trip_pct,
            cross,
            positive,
            "a positive number",
        );
        if !(self.oracle_warn_pct < self.oracle_trip_pct) {
            let problem = format!(
                "oracle_warn_pct {} must be below oracle_trip_pct {}",
                self.oracle_warn_pct, self.oracle_trip_pct
            );
            match f {
                Some(f) => {
                    notes.push(format!(
                        "{problem} - kept {} / {}",
                        f.oracle_warn_pct, f.oracle_trip_pct
                    ));
                    self.oracle_warn_pct = f.oracle_warn_pct;
                    self.oracle_trip_pct = f.oracle_trip_pct;
                }
                None => notes.push(problem),
            }
        }
        if !(1..=MAX_MEDIAN_WINDOW).contains(&self.median_window) {
            let problem = format!(
                "median_window {} must be between 1 and {MAX_MEDIAN_WINDOW}",
                self.median_window
            );
            match f {
                Some(f) => {
                    notes.push(format!("{problem} - kept {}", f.median_window));
                    self.median_window = f.median_window;
                }
                None => notes.push(problem),
            }
        }
        if !(1..=self.median_window).contains(&self.min_samples) {
            let problem = format!(
                "min_samples {} must be between 1 and median_window ({})",
                self.min_samples, self.median_window
            );
            match f {
                Some(_) => {
                    let clamped = self.min_samples.clamp(1, self.median_window.max(1));
                    notes.push(format!("{problem} - set to {clamped}"));
                    self.min_samples = clamped;
                }
                None => notes.push(problem),
            }
        }
        if let Err(problem) = self.weekend_window().validate() {
            match f {
                Some(f) => {
                    notes.push(format!("{problem} - kept {}", f.weekend_window()));
                    self.weekend_start = f.weekend_start;
                    self.weekend_end = f.weekend_end;
                }
                None => notes.push(problem),
            }
        }
        notes
    }
}

/// Threshold presets of the Guard tab. The user's switches (auto-cancel, protective mode) and
/// weekend schedule are kept.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GuardProfile {
    /// Weekdays; the defaults.
    Standard,
    /// Weekends, underlyings closed and books thin: trips earlier, longer baseline, slower to
    /// stand down.
    WeekendStrict,
    /// Short baseline, quick warm-up, quick recovery.
    Scalp,
}

impl GuardProfile {
    pub const ALL: [GuardProfile; 3] = [
        GuardProfile::Standard,
        GuardProfile::WeekendStrict,
        GuardProfile::Scalp,
    ];

    pub fn label(self) -> &'static str {
        match self {
            GuardProfile::Standard => "STANDARD",
            GuardProfile::WeekendStrict => "WEEKEND STRICT",
            GuardProfile::Scalp => "SCALP",
        }
    }

    pub fn hint(self) -> &'static str {
        match self {
            GuardProfile::Standard => "Weekdays. Trips at 1% oracle divergence, a 65% depth drop or 6x the usual spread; back after 20 s of calm.",
            GuardProfile::WeekendStrict => {
                "Closed underlyings, thin weekend books. Trips at 0.6% divergence, a 45% depth drop, 4x the spread or a deployer oracle 1.5% off the others; back only after 60 s of calm."
            }
            GuardProfile::Scalp => "Fast reaction. 2-minute baseline, warm after 10 s, trips at 0.8% divergence or a 55% depth drop; back after 8 s.",
        }
    }

    /// `base` with this profile's thresholds; its switches and weekend schedule are kept.
    pub fn apply(self, base: &GuardConfig) -> GuardConfig {
        let mut cfg = GuardConfig {
            auto_cancel: base.auto_cancel,
            protective_mode: base.protective_mode,
            weekend_mode: base.weekend_mode,
            weekend_start: base.weekend_start,
            weekend_end: base.weekend_end,
            ..GuardConfig::default()
        };
        match self {
            GuardProfile::Standard => {}
            GuardProfile::WeekendStrict => {
                cfg.oracle_warn_pct = 0.3;
                cfg.oracle_trip_pct = 0.6;
                cfg.depth_window_pct = 1.0;
                cfg.depth_drop_pct = 45.0;
                cfg.spread_mult = 4.0;
                cfg.spread_min_bps = 10.0;
                cfg.median_window = 600;
                cfg.min_samples = 30;
                cfg.recover_ms = 60_000;
                cfg.oracle_stop_pct = 1.0;
                cfg.cross_deployer = true;
                cfg.cross_deployer_trip_pct = 1.5;
            }
            GuardProfile::Scalp => {
                cfg.oracle_warn_pct = 0.4;
                cfg.oracle_trip_pct = 0.8;
                cfg.depth_window_pct = 0.3;
                cfg.depth_drop_pct = 55.0;
                cfg.spread_mult = 5.0;
                cfg.spread_min_bps = 10.0;
                cfg.median_window = 120;
                cfg.min_samples = 10;
                cfg.recover_ms = 8_000;
                cfg.oracle_stop_pct = 1.0;
            }
        }
        cfg
    }

    /// The profile whose thresholds `cfg` uses (switches and weekend schedule aside), if any.
    pub fn matching(cfg: &GuardConfig) -> Option<GuardProfile> {
        GuardProfile::ALL.into_iter().find(|p| p.apply(cfg) == *cfg)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GuardStatus {
    /// Still collecting baseline samples.
    Warmup,
    Ok,
    Warn,
    Tripped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AlertLevel {
    Info,
    Critical,
}

/// What the guard asks the execution layer to do.
#[derive(Debug, Clone, PartialEq)]
pub enum GuardCmd {
    CancelOrders {
        coin: String,
    },
    Alert {
        coin: String,
        level: AlertLevel,
        message: String,
    },
    /// Block (or allow again) anything that would increase exposure on the market.
    SetReduceOnly {
        coin: String,
        on: bool,
    },
    /// Conditions are back to normal: engines paused on this market may continue.
    Resume {
        coin: String,
    },
    /// Flatten the position with a reduce-only order (the oracle stop fired). The stop stays
    /// armed: if a position is left (partial or no fill) it fires again for the rest on the next
    /// reading beyond the level, once the position update shows the change or after
    /// [`STOP_REFIRE_MS`] without one.
    ClosePosition {
        coin: String,
        is_buy: bool,
        sz: Decimal,
        reason: String,
    },
}

/// A fired oracle stop whose close has not changed the position fires again after this long.
pub const STOP_REFIRE_MS: u64 = 5_000;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OracleStop {
    pub is_long: bool,
    pub stop_px: f64,
    /// Set by the user (survives guard recovery) rather than armed by protective mode.
    #[serde(default)]
    pub manual: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Default)]
pub struct Sensors {
    pub mark_px: Option<f64>,
    pub oracle_px: Option<f64>,
    /// signed: positive when the mark is above the oracle
    pub oracle_div_pct: Option<f64>,
    pub depth_usd: Option<f64>,
    pub depth_median_usd: Option<f64>,
    /// percent below the median (negative when deeper than usual)
    pub depth_drop_pct: Option<f64>,
    pub spread_bps: Option<f64>,
    pub spread_median_bps: Option<f64>,
    pub samples: usize,
    /// Cross-deployer oracle check: the other deployers' median oracle, this oracle's distance
    /// from it (signed, percent), how many deployers it was taken from, and whether the listings
    /// were ever seen trading in the same units (a unit-mismatch group is never compared).
    pub peer_oracle_median: Option<f64>,
    pub peer_oracle_dev_pct: Option<f64>,
    pub peers: usize,
    pub peer_units_ok: bool,
}

/// This market's oracle against the other deployers of the same underlying.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PeerOracleReading {
    /// median oracle of the other deployers that agree on units among themselves
    pub median: f64,
    /// (own oracle / median - 1) in percent
    pub deviation_pct: f64,
    pub peers: usize,
    /// this market's price is within the unit-mismatch band of the others: same contract
    pub same_units: bool,
}

/// Compares `own_oracle` with the median oracle of `peers` (`(oracle, price)` of every other
/// deployer listing the same underlying). Listings whose price is more than the unit-mismatch band
/// away from the peers' median price are a different unit or contract and are left out; `None`
/// when no comparable peer is left.
pub fn peer_oracle_reading(
    own_oracle: f64,
    own_px: f64,
    peers: &[(f64, f64)],
) -> Option<PeerOracleReading> {
    let band = crate::radar::UNIT_MISMATCH_BAND;
    if !(own_oracle > 0.0) || !own_oracle.is_finite() {
        return None;
    }
    let usable: Vec<(f64, f64)> = peers
        .iter()
        .copied()
        .filter(|(o, p)| *o > 0.0 && *p > 0.0 && o.is_finite() && p.is_finite())
        .collect();
    if usable.is_empty() {
        return None;
    }
    let middle = |mut values: Vec<f64>| {
        values.sort_by(f64::total_cmp);
        let n = values.len();
        if n.is_multiple_of(2) {
            (values[n / 2 - 1] + values[n / 2]) / 2.0
        } else {
            values[n / 2]
        }
    };
    let apart = |a: f64, b: f64| {
        let ratio = a / b;
        ratio.max(1.0 / ratio) - 1.0
    };
    let peer_px = middle(usable.iter().map(|p| p.1).collect());
    let same: Vec<f64> = usable
        .iter()
        .filter(|(_, p)| apart(*p, peer_px) <= band)
        .map(|(o, _)| *o)
        .collect();
    if same.is_empty() {
        return None;
    }
    let median = middle(same.clone());
    let deviation_pct = (own_oracle / median - 1.0) * 100.0;
    // Oracles too large or too far apart for the arithmetic are no reading.
    if !(median.is_finite() && deviation_pct.is_finite()) {
        return None;
    }
    let same_units = own_px > 0.0 && apart(own_px, peer_px) <= band;
    Some(PeerOracleReading {
        median,
        deviation_pct,
        peers: same.len(),
        same_units,
    })
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CoinGuardSnapshot {
    pub coin: String,
    pub status: GuardStatus,
    pub reasons: Vec<String>,
    pub sensors: Sensors,
    pub tripped_since_ms: Option<u64>,
    pub reduce_only: bool,
    pub oracle_stop: Option<OracleStop>,
    pub position: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GuardSnapshot {
    /// the settings in force
    pub config: GuardConfig,
    /// the one-click profile the thresholds match (none = custom)
    pub profile: Option<GuardProfile>,
    /// the weekend mode, and the user's own settings it may stand in for
    pub weekend: WeekendView,
    pub coins: Vec<CoinGuardSnapshot>,
    pub trips: u32,
    pub events: Vec<EngineEvent>,
}

struct CoinGuard {
    depth_history: VecDeque<f64>,
    spread_history: VecDeque<f64>,
    last_sample_ms: u64,
    last_spread_sample_ms: u64,
    /// true once a full-precision book has been seen: the spread then comes only from it
    fine_spread: bool,
    sensors: Sensors,
    tripped_since: Option<u64>,
    /// since when all sensors have been back to normal (while tripped)
    clear_since: Option<u64>,
    reasons: Vec<String>,
    warn: bool,
    reduce_only: bool,
    oracle_stop: Option<OracleStop>,
    position: Decimal,
    /// The listings were seen in the same units at least once: from then on even a deviation
    /// beyond the unit-mismatch band counts as an oracle anomaly, not as a different contract.
    peers_validated: bool,
    /// The last full-precision / aggregated book frame had an empty side. Books stream only on
    /// change, so this stands until a two-sided frame arrives.
    fine_one_sided: bool,
    coarse_one_sided: bool,
    /// A manual stop armed before any oracle reading: its side is checked on the first one.
    stop_unchecked: bool,
    /// When the oracle stop last fired, and the position it was sized for.
    stop_fired: Option<(u64, Decimal)>,
    /// Whether the depth / spread baseline had its warm-up samples at the last evaluation before
    /// the trip (see `evaluate_with_spread`).
    depth_was_ready: bool,
    spread_was_ready: bool,
}

impl CoinGuard {
    fn new() -> Self {
        CoinGuard {
            depth_history: VecDeque::new(),
            spread_history: VecDeque::new(),
            last_sample_ms: 0,
            last_spread_sample_ms: 0,
            fine_spread: false,
            sensors: Sensors::default(),
            tripped_since: None,
            clear_since: None,
            reasons: Vec::new(),
            warn: false,
            reduce_only: false,
            oracle_stop: None,
            position: Decimal::ZERO,
            peers_validated: false,
            fine_one_sided: false,
            coarse_one_sided: false,
            stop_unchecked: false,
            stop_fired: None,
            depth_was_ready: false,
            spread_was_ready: false,
        }
    }
}

fn median(values: &VecDeque<f64>) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut sorted: Vec<f64> = values.iter().copied().collect();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let mid = sorted.len() / 2;
    Some(if sorted.len().is_multiple_of(2) {
        (sorted[mid - 1] + sorted[mid]) / 2.0
    } else {
        sorted[mid]
    })
}

pub struct Hip3Guard {
    /// The settings in force: `own`, or WEEKEND STRICT over them while the weekend mode says so.
    cfg: GuardConfig,
    own: GuardConfig,
    weekend: weekend::WeekendState,
    coins: BTreeMap<String, CoinGuard>,
    trips: u32,
    events: VecDeque<EngineEvent>,
    /// the latest time any input carried (for log lines of inputs that carry none)
    last_now_ms: u64,
}

impl Hip3Guard {
    /// A guard with these settings; unusable values (settings saved by an older version) are
    /// replaced by the defaults, and each correction is logged.
    pub fn new(cfg: GuardConfig) -> Self {
        let (cfg, notes) = cfg.sanitized(&GuardConfig::default());
        let weekend = weekend::WeekendState::starting(&cfg);
        let mut guard = Hip3Guard {
            cfg: cfg.in_force(weekend.strict()),
            own: cfg,
            weekend,
            coins: BTreeMap::new(),
            trips: 0,
            events: VecDeque::new(),
            last_now_ms: 0,
        };
        for note in notes {
            Self::log(
                &mut guard.events,
                0,
                "config",
                format!("settings corrected: {note}"),
            );
        }
        guard
    }

    /// The settings in force (see [`Hip3Guard::settings`] for the user's own).
    pub fn config(&self) -> &GuardConfig {
        &self.cfg
    }

    /// Applies new settings. Anything unusable keeps its current value (a warm-up longer than the
    /// baseline is clamped to the window) and each correction is logged in the guard's events.
    /// A host that can show an error should call [`Hip3Guard::try_set_config`] instead.
    pub fn set_config(&mut self, cfg: GuardConfig) {
        let (cfg, notes) = cfg.sanitized(&self.own);
        for note in notes {
            Self::log(
                &mut self.events,
                self.last_now_ms,
                "config",
                format!("settings corrected: {note}"),
            );
        }
        self.adopt(cfg);
    }

    /// Applies new settings, or refuses them with the reason (see [`GuardConfig::validate`]),
    /// keeping the current ones.
    pub fn try_set_config(&mut self, cfg: GuardConfig) -> Result<(), String> {
        cfg.validate()?;
        self.adopt(cfg);
        Ok(())
    }

    fn apply_config(&mut self, cfg: GuardConfig) {
        // Depth is the notional inside the window, so readings taken inside another window are no
        // baseline for it: against a wider one the same book reads as a collapse and trips at
        // once, against a narrower one a real collapse hides until the median has caught up. The
        // depth sensor warms up again (the spread baseline does not depend on the window).
        if cfg.depth_window_pct != self.cfg.depth_window_pct {
            for guard in self.coins.values_mut() {
                guard.depth_history.clear();
                guard.depth_was_ready = false;
                guard.sensors.depth_usd = None;
                guard.sensors.depth_median_usd = None;
                guard.sensors.depth_drop_pct = None;
                guard.sensors.samples = 0;
            }
        }
        // A shorter baseline takes effect at once, not one sample at a time.
        let window = cfg.median_window.max(1);
        for guard in self.coins.values_mut() {
            while guard.depth_history.len() > window {
                guard.depth_history.pop_front();
            }
            while guard.spread_history.len() > window {
                guard.spread_history.pop_front();
            }
        }
        self.cfg = cfg;
    }

    pub fn watch(&mut self, coin: &str) {
        self.coins
            .entry(coin.to_string())
            .or_insert_with(CoinGuard::new);
    }

    /// Stops watching a market. Returns the command that lifts reduce-only if it was set.
    pub fn unwatch(&mut self, coin: &str) -> Vec<GuardCmd> {
        match self.coins.remove(coin) {
            Some(guard) if guard.reduce_only => vec![GuardCmd::SetReduceOnly {
                coin: coin.to_string(),
                on: false,
            }],
            _ => Vec::new(),
        }
    }

    pub fn is_watching(&self, coin: &str) -> bool {
        self.coins.contains_key(coin)
    }

    pub fn watched(&self) -> Vec<String> {
        self.coins.keys().cloned().collect()
    }

    pub fn is_reduce_only(&self, coin: &str) -> bool {
        self.coins.get(coin).is_some_and(|c| c.reduce_only)
    }

    /// The user's current position on a watched market (signed; positive = long).
    pub fn on_position(&mut self, coin: &str, position: Decimal) {
        let now_ms = self.last_now_ms;
        if let Some(guard) = self.coins.get_mut(coin) {
            guard.position = position;
            // A flat position needs no stop, and a stop armed for the other side (the position
            // flipped between two updates) would close in the wrong direction.
            let void = guard
                .oracle_stop
                .as_ref()
                .is_some_and(|s| position.is_zero() || s.is_long != (position > Decimal::ZERO));
            if void {
                let manual = guard.oracle_stop.take().is_some_and(|s| s.manual);
                guard.stop_fired = None;
                guard.stop_unchecked = false;
                if manual && !position.is_zero() {
                    Self::log(
                        &mut self.events,
                        now_ms,
                        "stop",
                        format!("{coin}: oracle stop cleared - the position flipped"),
                    );
                }
            }
        }
    }

    /// Mark / oracle update.
    pub fn on_ctx(
        &mut self,
        coin: &str,
        mark_px: f64,
        oracle_px: f64,
        now_ms: u64,
    ) -> Vec<GuardCmd> {
        let Some(guard) = self.coins.get_mut(coin) else {
            return Vec::new();
        };
        // An unusable reading (no oracle published, a broken value) is no reading: the last good
        // one stands, so it can neither arm or fire the oracle stop nor erase a divergence.
        if !(mark_px > 0.0) || !(oracle_px > 0.0) || !mark_px.is_finite() || !oracle_px.is_finite()
        {
            return Vec::new();
        }
        // Nor are two prices so far apart that their distance is not a number.
        let div = (mark_px - oracle_px) / oracle_px * 100.0;
        if !div.is_finite() {
            return Vec::new();
        }
        guard.sensors.mark_px = Some(mark_px);
        guard.sensors.oracle_px = Some(oracle_px);
        guard.sensors.oracle_div_pct = Some(div);
        self.evaluate(coin, now_ms)
    }

    /// Peer-oracle input: this market's oracle and price, and `(oracle, price)` of every other
    /// deployer listing the same underlying (fresh values only). A stale or broken oracle shows
    /// up as drifting away from the others'; trips past `cross_deployer_trip_pct` when the check
    /// is on.
    pub fn on_peer_oracles(
        &mut self,
        coin: &str,
        own_oracle: f64,
        own_px: f64,
        peers: &[(f64, f64)],
        now_ms: u64,
    ) -> Vec<GuardCmd> {
        let Some(guard) = self.coins.get_mut(coin) else {
            return Vec::new();
        };
        match peer_oracle_reading(own_oracle, own_px, peers) {
            Some(reading) => {
                guard.peers_validated |= reading.same_units;
                guard.sensors.peer_oracle_median = Some(reading.median);
                guard.sensors.peer_oracle_dev_pct =
                    guard.peers_validated.then_some(reading.deviation_pct);
                guard.sensors.peers = reading.peers;
            }
            None => {
                guard.sensors.peer_oracle_median = None;
                guard.sensors.peer_oracle_dev_pct = None;
                guard.sensors.peers = 0;
            }
        }
        guard.sensors.peer_units_ok = guard.peers_validated;
        self.evaluate(coin, now_ms)
    }

    /// Full-precision book: the source for the spread sensor. Depth needs a book that spans the
    /// window, usually a price-aggregated one (see [`Hip3Guard::on_book`]), but aggregation
    /// rounds the best bid and ask apart, so the spread has to come from here.
    pub fn on_fine_book(&mut self, book: &L2Book, now_ms: u64) -> Vec<GuardCmd> {
        let window = self.cfg.median_window.max(1);
        let Some(guard) = self.coins.get_mut(&book.coin) else {
            return Vec::new();
        };
        guard.fine_spread = true;
        let spread = book.spread_bps().unwrap_or(f64::INFINITY);
        guard.fine_one_sided = !spread.is_finite();
        guard.sensors.spread_bps = spread.is_finite().then_some(spread);
        guard.sensors.spread_median_bps = median(&guard.spread_history);
        if guard.tripped_since.is_none()
            && now_ms.saturating_sub(guard.last_spread_sample_ms) >= 1_000
            && spread.is_finite()
        {
            guard.last_spread_sample_ms = now_ms;
            while guard.spread_history.len() >= window {
                guard.spread_history.pop_front();
            }
            guard.spread_history.push_back(spread);
        }
        self.evaluate_with_spread(&book.coin, spread, now_ms)
    }

    /// Depth book update. The book must cover the configured window; subscribe to a
    /// price-aggregated book (`nSigFigs`) when the full-precision one is too shallow. If no
    /// full-precision book is fed through [`Hip3Guard::on_fine_book`], this book also drives
    /// the spread sensor.
    pub fn on_book(&mut self, book: &L2Book, now_ms: u64) -> Vec<GuardCmd> {
        let cfg = &self.cfg;
        let Some(guard) = self.coins.get_mut(&book.coin) else {
            return Vec::new();
        };
        // A window with no level in it sums to -0.0: adding zero makes it a plain 0.
        let depth = book
            .depth_usd_within(cfg.depth_window_pct)
            .map(|(bids, asks)| bids + asks + 0.0);
        let spread = book.spread_bps();
        // an empty side is the worst reading there is, not a missing one
        let (depth, spread) = match (depth, spread) {
            (Some(depth), Some(spread)) => (depth, spread),
            _ => (0.0, f64::INFINITY),
        };
        let own_spread = !guard.fine_spread;
        guard.coarse_one_sided = !spread.is_finite();
        guard.sensors.depth_usd = Some(depth);
        guard.sensors.depth_median_usd = median(&guard.depth_history);
        if own_spread {
            guard.sensors.spread_bps = spread.is_finite().then_some(spread);
            guard.sensors.spread_median_bps = median(&guard.spread_history);
        }
        guard.sensors.depth_drop_pct = guard
            .sensors
            .depth_median_usd
            .filter(|m| *m > 0.0)
            .map(|m| (1.0 - depth / m) * 100.0);
        guard.sensors.samples = guard.depth_history.len();

        // Extend the baseline at most once per second, and never while tripped.
        if guard.tripped_since.is_none()
            && now_ms.saturating_sub(guard.last_sample_ms) >= 1_000
            && spread.is_finite()
        {
            guard.last_sample_ms = now_ms;
            let mut series = vec![(&mut guard.depth_history, depth)];
            if own_spread {
                series.push((&mut guard.spread_history, spread));
            }
            for (history, value) in series {
                while history.len() >= cfg.median_window.max(1) {
                    history.pop_front();
                }
                history.push_back(value);
            }
        }
        if own_spread {
            return self.evaluate_with_spread(&book.coin, spread, now_ms);
        }
        // An empty aggregated book still means an empty market, whatever the last fine spread.
        if !spread.is_finite() {
            return self.evaluate_with_spread(&book.coin, spread, now_ms);
        }
        self.evaluate(&book.coin, now_ms)
    }

    fn evaluate(&mut self, coin: &str, now_ms: u64) -> Vec<GuardCmd> {
        // no spread reading yet counts as nothing wrong. An empty side in the last book frame
        // stays the worst case until a two-sided frame arrives: books stream only on change, so a
        // one-sided book can go quiet while contexts keep coming, and reading that as a 0 bps
        // spread would let the guard stand down on it
        let spread = self
            .coins
            .get(coin)
            .map(|g| {
                if g.coarse_one_sided || (g.fine_spread && g.fine_one_sided) {
                    f64::INFINITY
                } else {
                    g.sensors.spread_bps.unwrap_or(0.0)
                }
            })
            .unwrap_or(0.0);
        self.evaluate_with_spread(coin, spread, now_ms)
    }

    fn evaluate_with_spread(&mut self, coin: &str, spread: f64, now_ms: u64) -> Vec<GuardCmd> {
        self.last_now_ms = self.last_now_ms.max(now_ms);
        let cfg = self.cfg.clone();
        let Some(guard) = self.coins.get_mut(coin) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        let mut reasons = Vec::new();
        let mut warn = false;

        if let Some(div) = guard.sensors.oracle_div_pct {
            if div.abs() >= cfg.oracle_trip_pct {
                reasons.push(format!(
                    "mark is {div:+.2}% from oracle (limit {:.2}%)",
                    cfg.oracle_trip_pct
                ));
            } else if div.abs() >= cfg.oracle_warn_pct {
                warn = true;
            }
        }
        if cfg.cross_deployer && guard.peers_validated {
            if let Some(dev) = guard.sensors.peer_oracle_dev_pct {
                if dev.abs() >= cfg.cross_deployer_trip_pct {
                    let n = guard.sensors.peers;
                    reasons.push(format!(
                        "DEPLOYER ORACLE ANOMALY: oracle {dev:+.2}% from the median of {n} other deployer{} (limit {:.2}%)",
                        if n == 1 { "" } else { "s" },
                        cfg.cross_deployer_trip_pct
                    ));
                }
            }
        }
        // Each sensor is trusted once its own series has the warm-up samples. A baseline is frozen
        // while tripped, so it cannot grow to meet a longer warm-up asked for meanwhile (a switch
        // of profile): a sensor that was armed at the trip stays armed until the stand-down.
        // Going blind instead would stand the guard down on the very book that tripped it, and
        // then take that book for the new normal.
        let min = cfg.min_samples.max(1);
        let depth_ready = guard.depth_history.len() >= min
            || (guard.tripped_since.is_some() && guard.depth_was_ready);
        let spread_ready = guard.spread_history.len() >= min
            || (guard.tripped_since.is_some() && guard.spread_was_ready);
        if guard.tripped_since.is_none() {
            guard.depth_was_ready = depth_ready;
            guard.spread_was_ready = spread_ready;
        }
        if depth_ready {
            if let Some(drop) = guard.sensors.depth_drop_pct {
                if drop >= cfg.depth_drop_pct {
                    reasons.push(format!(
                        "depth within +-{}% is {drop:.0}% below its median",
                        cfg.depth_window_pct
                    ));
                }
            }
        }
        if spread_ready {
            if let Some(median) = guard.sensors.spread_median_bps {
                let limit = (median * cfg.spread_mult).max(cfg.spread_min_bps);
                if spread >= limit {
                    let shown = if spread.is_finite() {
                        format!("{spread:.1} bps")
                    } else {
                        "one-sided book".into()
                    };
                    reasons.push(format!("spread {shown} vs median {median:.1} bps"));
                }
            }
        }

        let coin_name = coin.to_string();
        match (guard.tripped_since, reasons.is_empty()) {
            (None, false) => {
                guard.tripped_since = Some(now_ms);
                guard.clear_since = None;
                guard.reasons = reasons.clone();
                self.trips += 1;
                let message = reasons.join("; ");
                out.push(GuardCmd::Alert {
                    coin: coin_name.clone(),
                    level: AlertLevel::Critical,
                    message: message.clone(),
                });
                if cfg.auto_cancel {
                    out.push(GuardCmd::CancelOrders {
                        coin: coin_name.clone(),
                    });
                }
                if cfg.protective_mode {
                    guard.reduce_only = true;
                    out.push(GuardCmd::SetReduceOnly {
                        coin: coin_name.clone(),
                        on: true,
                    });
                    if let (Some(oracle), false) =
                        (guard.sensors.oracle_px, guard.position.is_zero())
                    {
                        let is_long = guard.position > Decimal::ZERO;
                        let distance = cfg.oracle_stop_pct / 100.0;
                        let stop_px = if is_long {
                            oracle * (1.0 - distance)
                        } else {
                            oracle * (1.0 + distance)
                        };
                        if stop_px.is_finite()
                            && stop_px > 0.0
                            && guard.oracle_stop.as_ref().is_none_or(|s| !s.manual)
                        {
                            guard.oracle_stop = Some(OracleStop {
                                is_long,
                                stop_px,
                                manual: false,
                            });
                            guard.stop_fired = None;
                        }
                    }
                }
                Self::log(
                    &mut self.events,
                    now_ms,
                    "trip",
                    format!("{coin_name}: {message}"),
                );
            }
            (Some(_), false) => {
                guard.clear_since = None;
                guard.reasons = reasons;
            }
            // calm again: stand down once recover_ms has passed
            (Some(_), true) => {
                let since = *guard.clear_since.get_or_insert(now_ms);
                if now_ms.saturating_sub(since) >= cfg.recover_ms {
                    guard.tripped_since = None;
                    guard.clear_since = None;
                    guard.reasons.clear();
                    if guard.oracle_stop.as_ref().is_some_and(|s| !s.manual) {
                        guard.oracle_stop = None;
                        guard.stop_fired = None;
                    }
                    if guard.reduce_only {
                        guard.reduce_only = false;
                        out.push(GuardCmd::SetReduceOnly {
                            coin: coin_name.clone(),
                            on: false,
                        });
                    }
                    out.push(GuardCmd::Resume {
                        coin: coin_name.clone(),
                    });
                    out.push(GuardCmd::Alert {
                        coin: coin_name.clone(),
                        level: AlertLevel::Info,
                        message: "conditions back to normal".into(),
                    });
                    Self::log(
                        &mut self.events,
                        now_ms,
                        "recover",
                        format!("{coin_name}: conditions back to normal"),
                    );
                }
            }
            (None, true) => {}
        }
        guard.warn = warn;

        // A manual stop armed before any oracle reading is checked against the first one; on the
        // wrong side it would fire at once and close at market, so it is refused.
        if guard.stop_unchecked {
            if let (Some(stop), Some(oracle)) = (guard.oracle_stop.clone(), guard.sensors.oracle_px)
            {
                guard.stop_unchecked = false;
                let wrong_side = if stop.is_long {
                    stop.stop_px >= oracle
                } else {
                    stop.stop_px <= oracle
                };
                if wrong_side {
                    guard.oracle_stop = None;
                    let (side, place) = if stop.is_long {
                        ("long", "below")
                    } else {
                        ("short", "above")
                    };
                    let message =
                        format!("oracle stop at {} refused: a stop for a {side} must be {place} the oracle price ({oracle})", stop.stop_px);
                    out.push(GuardCmd::Alert {
                        coin: coin_name.clone(),
                        level: AlertLevel::Critical,
                        message: message.clone(),
                    });
                    Self::log(
                        &mut self.events,
                        now_ms,
                        "stop",
                        format!("{coin_name}: {message}"),
                    );
                }
            }
        }

        // Oracle-anchored stop: fires on the oracle price, never on a single print. It stays armed
        // after firing and fires again for what is left once its close has changed the position
        // (partial fill) or STOP_REFIRE_MS has passed without effect (nothing filled).
        let refire = guard.stop_fired.is_some_and(|(at_ms, sized_for)| {
            sized_for != guard.position || now_ms.saturating_sub(at_ms) >= STOP_REFIRE_MS
        });
        if refire {
            guard.stop_fired = None;
        }
        if let (Some(stop), Some(oracle)) = (guard.oracle_stop.clone(), guard.sensors.oracle_px) {
            let hit = if stop.is_long {
                oracle <= stop.stop_px
            } else {
                oracle >= stop.stop_px
            };
            if hit && !guard.position.is_zero() && guard.stop_fired.is_none() {
                guard.stop_fired = Some((now_ms, guard.position));
                let reason = format!("oracle stop: oracle {oracle} crossed {:.6}", stop.stop_px);
                out.push(GuardCmd::ClosePosition {
                    coin: coin_name.clone(),
                    is_buy: !stop.is_long,
                    sz: guard.position.abs(),
                    reason: reason.clone(),
                });
                out.push(GuardCmd::Alert {
                    coin: coin_name.clone(),
                    level: AlertLevel::Critical,
                    message: reason.clone(),
                });
                Self::log(
                    &mut self.events,
                    now_ms,
                    "stop",
                    format!("{coin_name}: {reason}"),
                );
            }
        }
        out
    }

    /// Arms a user stop that is evaluated on the oracle price only, so a one-print squeeze of
    /// the last trade in a thin book cannot trigger it. Starts watching the market if needed.
    pub fn set_manual_stop(
        &mut self,
        coin: &str,
        stop_px: f64,
        position: Decimal,
        now_ms: u64,
    ) -> Result<(), String> {
        if position.is_zero() {
            return Err("no position on this market".into());
        }
        if !(stop_px > 0.0) || !stop_px.is_finite() {
            return Err("stop price must be a positive number".into());
        }
        self.watch(coin);
        self.last_now_ms = self.last_now_ms.max(now_ms);
        let guard = self.coins.get_mut(coin).expect("watched");
        guard.position = position;
        let is_long = position > Decimal::ZERO;
        if let Some(oracle) = guard.sensors.oracle_px {
            if is_long && stop_px >= oracle {
                return Err(format!(
                    "a stop for a long must be below the oracle price ({oracle})"
                ));
            }
            if !is_long && stop_px <= oracle {
                return Err(format!(
                    "a stop for a short must be above the oracle price ({oracle})"
                ));
            }
        }
        guard.oracle_stop = Some(OracleStop {
            is_long,
            stop_px,
            manual: true,
        });
        guard.stop_fired = None;
        // no oracle reading yet (the market was not watched): the first one checks the side and
        // refuses a stop on the wrong side instead of firing it
        guard.stop_unchecked = guard.sensors.oracle_px.is_none();
        let side = if is_long { "long" } else { "short" };
        Self::log(
            &mut self.events,
            now_ms,
            "stop",
            format!("{coin}: oracle stop armed at {stop_px} for the {side}"),
        );
        Ok(())
    }

    pub fn clear_manual_stop(&mut self, coin: &str, now_ms: u64) {
        if let Some(guard) = self.coins.get_mut(coin) {
            guard.stop_fired = None;
            guard.stop_unchecked = false;
            if guard.oracle_stop.take().is_some() {
                Self::log(
                    &mut self.events,
                    now_ms,
                    "stop",
                    format!("{coin}: oracle stop cleared"),
                );
            }
        }
    }

    /// Fire drill: raises a test alert without touching any order.
    pub fn drill(&mut self, coin: &str, now_ms: u64) -> Vec<GuardCmd> {
        self.last_now_ms = self.last_now_ms.max(now_ms);
        Self::log(
            &mut self.events,
            now_ms,
            "drill",
            format!("{coin}: test alert"),
        );
        vec![GuardCmd::Alert {
            coin: coin.to_string(),
            level: AlertLevel::Critical,
            message: "DRILL - test alert".into(),
        }]
    }

    fn log(events: &mut VecDeque<EngineEvent>, t_ms: u64, kind: &'static str, text: String) {
        if events.len() >= 200 {
            events.pop_front();
        }
        events.push_back(EngineEvent {
            t_ms,
            kind,
            text,
            timing: Default::default(),
        });
    }

    pub fn snapshot(&self) -> GuardSnapshot {
        let min_samples = self.cfg.min_samples.max(1);
        let coins = self
            .coins
            .iter()
            .map(|(coin, guard)| CoinGuardSnapshot {
                coin: coin.clone(),
                status: if guard.tripped_since.is_some() {
                    GuardStatus::Tripped
                } else if guard.warn {
                    GuardStatus::Warn
                } else if guard.depth_history.len() < min_samples {
                    GuardStatus::Warmup
                } else {
                    GuardStatus::Ok
                },
                reasons: guard.reasons.clone(),
                sensors: guard.sensors.clone(),
                tripped_since_ms: guard.tripped_since,
                reduce_only: guard.reduce_only,
                oracle_stop: guard.oracle_stop.clone(),
                position: hl_core::px::wire(guard.position),
            })
            .collect();
        GuardSnapshot {
            profile: GuardProfile::matching(&self.cfg),
            config: self.cfg.clone(),
            weekend: self.weekend_view(),
            coins,
            trips: self.trips,
            events: self.events.iter().rev().take(80).cloned().collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn profiles_set_thresholds_and_keep_switches() {
        use super::{GuardConfig, GuardProfile};
        let mine = GuardConfig {
            auto_cancel: false,
            protective_mode: true,
            ..GuardConfig::default()
        };
        assert_eq!(
            GuardProfile::matching(&mine),
            Some(GuardProfile::Standard),
            "the defaults are STANDARD, whatever the switches"
        );
        let strict = GuardProfile::WeekendStrict.apply(&mine);
        assert!(
            !strict.auto_cancel && strict.protective_mode,
            "switches are the user's"
        );
        let standard = GuardConfig::default();
        let scalp = GuardProfile::Scalp.apply(&mine);
        // WEEKEND STRICT trips earlier on every sensor and stands down later
        assert!(
            strict.oracle_trip_pct < standard.oracle_trip_pct
                && strict.oracle_warn_pct < standard.oracle_warn_pct
        );
        assert!(
            strict.depth_drop_pct < standard.depth_drop_pct
                && strict.spread_mult < standard.spread_mult
        );
        assert!(
            strict.recover_ms > standard.recover_ms
                && strict.median_window > standard.median_window
        );
        // SCALP reacts faster: shorter baseline, warm-up and recovery.
        assert!(
            scalp.median_window < standard.median_window
                && scalp.min_samples < standard.min_samples
        );
        assert!(scalp.recover_ms < standard.recover_ms);
        for profile in GuardProfile::ALL {
            let cfg = profile.apply(&mine);
            assert_eq!(GuardProfile::matching(&cfg), Some(profile));
            assert!(
                cfg.oracle_warn_pct < cfg.oracle_trip_pct,
                "{profile:?}: the warning comes before the trip"
            );
        }
        let custom = GuardConfig {
            oracle_trip_pct: 2.5,
            ..GuardConfig::default()
        };
        assert_eq!(GuardProfile::matching(&custom), None);
    }

    use super::*;
    use serde_json::json;

    const COIN: &str = "xyz:NVDA";

    /// A symmetric book around 100 with `size` at each of five levels 2 bps apart and the given
    /// half-spread in price units.
    fn book(half_spread: f64, size: f64) -> L2Book {
        let level = |px: f64| json!({ "px": format!("{px:.4}"), "sz": format!("{size}"), "n": 1 });
        let bids: Vec<_> = (0..5)
            .map(|i| level(100.0 - half_spread - 0.02 * i as f64))
            .collect();
        let asks: Vec<_> = (0..5)
            .map(|i| level(100.0 + half_spread + 0.02 * i as f64))
            .collect();
        L2Book::from_wire(json!({ "coin": COIN, "time": 1, "levels": [bids, asks] })).unwrap()
    }

    fn guard(cfg: GuardConfig) -> Hip3Guard {
        let mut guard = Hip3Guard::new(cfg);
        guard.watch(COIN);
        guard
    }

    /// Feeds `n` seconds of a normal book (1 bp spread, $100k per side in the window).
    fn warm_up(guard: &mut Hip3Guard, n: u64) -> u64 {
        let mut now = 0;
        for _ in 0..n {
            now += 1_000;
            assert!(guard.on_book(&book(0.005, 200.0), now).is_empty());
        }
        now
    }

    fn status(guard: &Hip3Guard) -> GuardStatus {
        guard.snapshot().coins[0].status
    }

    #[test]
    fn oracle_gap_trips_cancels_orders_and_alerts() {
        let mut g = guard(GuardConfig::default());
        assert!(
            g.on_ctx(COIN, 100.2, 100.0, 1_000).is_empty(),
            "0.2% is normal"
        );
        assert!(
            g.on_ctx(COIN, 100.6, 100.0, 2_000).is_empty(),
            "0.6% only warns"
        );
        assert_eq!(status(&g), GuardStatus::Warn);

        // the mark squeezes 1.5% above the oracle
        let cmds = g.on_ctx(COIN, 101.5, 100.0, 3_000);
        assert_eq!(cmds.len(), 2);
        assert!(
            matches!(&cmds[0], GuardCmd::Alert { level: AlertLevel::Critical, message, .. }
            if message.contains("+1.50% from oracle"))
        );
        assert_eq!(cmds[1], GuardCmd::CancelOrders { coin: COIN.into() });
        let snap = g.snapshot();
        assert_eq!(snap.coins[0].status, GuardStatus::Tripped);
        assert_eq!(snap.coins[0].tripped_since_ms, Some(3_000));
        assert_eq!(snap.trips, 1);

        // fires once, not on every tick while the gap persists
        assert!(g.on_ctx(COIN, 101.6, 100.0, 3_500).is_empty());
        assert_eq!(g.snapshot().trips, 1);
    }

    #[test]
    fn negative_gap_and_unwatched_coins() {
        let mut g = guard(GuardConfig::default());
        assert_eq!(g.on_ctx(COIN, 98.9, 100.0, 1_000).len(), 2);
        assert!(g.on_ctx("BTC", 50.0, 100.0, 1_000).is_empty());
        assert!(g
            .on_book(
                &L2Book {
                    coin: "BTC".into(),
                    ..Default::default()
                },
                1_000
            )
            .is_empty());
    }

    #[test]
    fn stands_down_after_sustained_recovery() {
        let mut g = guard(GuardConfig::default());
        g.on_ctx(COIN, 101.5, 100.0, 1_000);
        assert!(
            g.on_ctx(COIN, 100.1, 100.0, 2_000).is_empty(),
            "back to normal, recovery clock starts"
        );
        assert_eq!(status(&g), GuardStatus::Tripped);
        // A relapse resets the clock.
        assert!(g.on_ctx(COIN, 101.2, 100.0, 15_000).is_empty());
        assert!(g.on_ctx(COIN, 100.1, 100.0, 16_000).is_empty());
        assert!(
            g.on_ctx(COIN, 100.1, 100.0, 30_000).is_empty(),
            "only 14 s of calm"
        );
        let cmds = g.on_ctx(COIN, 100.1, 100.0, 36_000);
        assert!(
            matches!(
                cmds.as_slice(),
                [
                    GuardCmd::Resume { .. },
                    GuardCmd::Alert {
                        level: AlertLevel::Info,
                        ..
                    }
                ]
            ),
            "{cmds:?}"
        );
        assert_ne!(status(&g), GuardStatus::Tripped);
        assert_eq!(g.on_ctx(COIN, 101.5, 100.0, 40_000).len(), 2);
        assert_eq!(g.snapshot().trips, 2);
    }

    #[test]
    fn depth_collapse_needs_a_baseline() {
        let mut g = guard(GuardConfig::default());
        // no baseline yet: even an empty-looking book does not trip
        assert!(g.on_book(&book(0.005, 1.0), 500).is_empty());
        assert_eq!(status(&g), GuardStatus::Warmup);
        let mut g = guard(GuardConfig::default());
        let now = warm_up(&mut g, 25);
        assert_eq!(status(&g), GuardStatus::Ok);

        // 50% thinner: within tolerance.
        assert!(g.on_book(&book(0.005, 100.0), now + 1_000).is_empty());
        // 70% thinner: trips.
        let cmds = g.on_book(&book(0.005, 60.0), now + 2_000);
        assert!(
            matches!(&cmds[0], GuardCmd::Alert { message, .. } if message.contains("70% below its median")),
            "{cmds:?}"
        );
        assert_eq!(cmds[1], GuardCmd::CancelOrders { coin: COIN.into() });
        let sensors = &g.snapshot().coins[0].sensors;
        assert!((sensors.depth_drop_pct.unwrap() - 70.0).abs() < 0.5);
        assert!((sensors.depth_median_usd.unwrap() - 200_000.0).abs() < 200.0);
    }

    #[test]
    fn baseline_is_frozen_while_tripped() {
        let mut g = guard(GuardConfig::default());
        let now = warm_up(&mut g, 25);
        g.on_book(&book(0.005, 20.0), now + 1_000);
        // A long stretch of thin books must not drag the median down and "normalize" the anomaly.
        for i in 0..400 {
            g.on_book(&book(0.005, 20.0), now + 2_000 + i * 1_000);
        }
        let snap = g.snapshot();
        assert_eq!(snap.coins[0].status, GuardStatus::Tripped);
        assert!((snap.coins[0].sensors.depth_median_usd.unwrap() - 200_000.0).abs() < 200.0);
        assert_eq!(snap.trips, 1);
    }

    #[test]
    fn spread_blow_out_trips() {
        let mut g = guard(GuardConfig::default());
        let now = warm_up(&mut g, 25); // median spread 1 bp
                                       // 10 bps: more than 6x the median but below the 15 bps floor -> ignored.
        assert!(g.on_book(&book(0.05, 200.0), now + 1_000).is_empty());
        // 40 bps: a weekend-style blow-out.
        let cmds = g.on_book(&book(0.2, 200.0), now + 2_000);
        assert!(
            cmds.iter().any(|c| matches!(c, GuardCmd::Alert { message, .. } if message.contains("spread 40.0 bps"))),
            "{cmds:?}"
        );
    }

    #[test]
    fn spread_from_fine_book_depth_from_aggregated() {
        let mut g = guard(GuardConfig::default());
        // Aggregated book: buckets 10 bps apart, so its own "spread" is a meaningless 10 bps.
        let coarse = |size: f64| book(0.05, size);
        let fine = |half_spread: f64| book(half_spread, 5.0);
        let mut now = 0;
        for _ in 0..25 {
            now += 1_000;
            assert!(g.on_fine_book(&fine(0.005), now).is_empty());
            assert!(g.on_book(&coarse(200.0), now).is_empty());
        }
        let sensors = g.snapshot().coins[0].sensors.clone();
        assert!(
            (sensors.spread_bps.unwrap() - 1.0).abs() < 0.01,
            "true spread, not the bucket width"
        );
        assert!((sensors.spread_median_bps.unwrap() - 1.0).abs() < 0.01);
        assert!(
            sensors.depth_usd.unwrap() > 150_000.0,
            "depth comes from the aggregated book"
        );

        // the real spread blows out while the aggregated book looks unchanged
        let cmds = g.on_fine_book(&fine(0.2), now + 1_000);
        assert!(
            cmds.iter().any(|c| matches!(c, GuardCmd::Alert { message, .. } if message.contains("spread 40.0 bps"))),
            "{cmds:?}"
        );
        // later aggregated updates leave the spread reading alone
        g.on_book(&coarse(200.0), now + 1_500);
        assert!((g.snapshot().coins[0].sensors.spread_bps.unwrap() - 40.0).abs() < 0.1);
    }

    #[test]
    fn one_sided_book_is_worst_case() {
        let mut g = guard(GuardConfig::default());
        let now = warm_up(&mut g, 25);
        let mut empty = book(0.005, 200.0);
        empty.asks.clear();
        let cmds = g.on_book(&empty, now + 1_000);
        assert!(
            matches!(&cmds[0], GuardCmd::Alert { message, .. } if message.contains("one-sided book")),
            "{cmds:?}"
        );
    }

    #[test]
    fn protective_mode_reduce_only_and_stop() {
        let cfg = GuardConfig {
            protective_mode: true,
            oracle_stop_pct: 2.0,
            ..GuardConfig::default()
        };
        let mut g = guard(cfg);
        g.on_position(COIN, "7.5".parse().unwrap());

        // The mark squeezes down 3% while the oracle has not moved.
        let cmds = g.on_ctx(COIN, 97.0, 100.0, 1_000);
        assert!(cmds.contains(&GuardCmd::SetReduceOnly {
            coin: COIN.into(),
            on: true
        }));
        assert!(g.is_reduce_only(COIN));
        let stop = g.snapshot().coins[0].oracle_stop.clone().unwrap();
        assert!(stop.is_long);
        assert!((stop.stop_px - 98.0).abs() < 1e-9);

        // the squeeze deepens on the mark but the oracle holds: not closed
        let cmds = g.on_ctx(COIN, 94.0, 99.5, 2_000);
        assert!(
            !cmds
                .iter()
                .any(|c| matches!(c, GuardCmd::ClosePosition { .. })),
            "{cmds:?}"
        );

        // the oracle itself falls through the stop: flattened
        let cmds = g.on_ctx(COIN, 94.0, 97.9, 3_000);
        match &cmds[0] {
            GuardCmd::ClosePosition { is_buy, sz, .. } => {
                assert!(!is_buy, "closing a long is a sell");
                assert_eq!(sz.to_string(), "7.5");
            }
            other => panic!("expected ClosePosition, got {other:?}"),
        }
        assert!(!g
            .on_ctx(COIN, 94.0, 97.0, 4_000)
            .iter()
            .any(|c| matches!(c, GuardCmd::ClosePosition { .. })));
    }

    #[test]
    fn short_stop_above_oracle_and_recovery() {
        let cfg = GuardConfig {
            protective_mode: true,
            oracle_stop_pct: 1.0,
            recover_ms: 5_000,
            ..GuardConfig::default()
        };
        let mut g = guard(cfg);
        g.on_position(COIN, "-2".parse().unwrap());
        g.on_ctx(COIN, 102.0, 100.0, 1_000);
        let stop = g.snapshot().coins[0].oracle_stop.clone().unwrap();
        assert!(!stop.is_long);
        assert!((stop.stop_px - 101.0).abs() < 1e-9);

        // calm returns before the stop is reached
        g.on_ctx(COIN, 100.1, 100.0, 2_000);
        let cmds = g.on_ctx(COIN, 100.1, 100.0, 7_500);
        assert!(cmds.contains(&GuardCmd::SetReduceOnly {
            coin: COIN.into(),
            on: false
        }));
        assert!(!g.is_reduce_only(COIN));
        assert!(g.snapshot().coins[0].oracle_stop.is_none());
    }

    #[test]
    fn auto_cancel_off_and_drill() {
        let cfg = GuardConfig {
            auto_cancel: false,
            ..GuardConfig::default()
        };
        let mut g = guard(cfg);
        let cmds = g.on_ctx(COIN, 102.0, 100.0, 1_000);
        assert!(
            matches!(cmds.as_slice(), [GuardCmd::Alert { .. }]),
            "alert only: {cmds:?}"
        );

        let mut g = guard(GuardConfig::default());
        let cmds = g.drill(COIN, 1_000);
        assert!(
            matches!(cmds.as_slice(), [GuardCmd::Alert { message, .. }] if message.contains("DRILL"))
        );
        assert_eq!(status(&g), GuardStatus::Warmup);
    }

    #[test]
    fn unwatch_lifts_reduce_only() {
        let cfg = GuardConfig {
            protective_mode: true,
            ..GuardConfig::default()
        };
        let mut g = guard(cfg);
        g.on_ctx(COIN, 102.0, 100.0, 1_000);
        assert_eq!(
            g.unwatch(COIN),
            vec![GuardCmd::SetReduceOnly {
                coin: COIN.into(),
                on: false
            }]
        );
        assert!(!g.is_watching(COIN));
        assert!(g.unwatch(COIN).is_empty());
    }

    #[test]
    fn manual_stop_fires_on_oracle_only() {
        let mut g = Hip3Guard::new(GuardConfig::default());
        // not watched yet: arming the stop starts watching
        assert!(
            g.set_manual_stop(COIN, 95.0, Decimal::ZERO, 1_000).is_err(),
            "needs a position"
        );
        g.set_manual_stop(COIN, 95.0, "3".parse().unwrap(), 1_000)
            .unwrap();
        assert!(g.is_watching(COIN));
        let stop = g.snapshot().coins[0].oracle_stop.clone().unwrap();
        assert!(stop.manual && stop.is_long);

        // mark prints 6% lower (a squeeze), oracle unchanged. The guard itself trips on the
        // divergence but the stop must not fire
        let cmds = g.on_ctx(COIN, 94.0, 100.0, 2_000);
        assert!(
            !cmds
                .iter()
                .any(|c| matches!(c, GuardCmd::ClosePosition { .. })),
            "{cmds:?}"
        );
        assert!(
            g.snapshot().coins[0].oracle_stop.is_some(),
            "the trip does not replace a manual stop"
        );
        // the guard recovers, the manual stop survives
        g.on_ctx(COIN, 100.1, 100.0, 3_000);
        g.on_ctx(COIN, 100.1, 100.0, 30_000);
        assert_ne!(status(&g), GuardStatus::Tripped);
        assert!(g.snapshot().coins[0].oracle_stop.is_some());
        // the oracle itself crosses the level: closed, once...
        let cmds = g.on_ctx(COIN, 94.9, 94.9, 31_000);
        assert!(
            matches!(&cmds[0], GuardCmd::ClosePosition { is_buy: false, sz, .. } if sz.to_string() == "3"),
            "{cmds:?}"
        );
        let again = g.on_ctx(COIN, 94.8, 94.8, 31_500);
        assert!(
            !again
                .iter()
                .any(|c| matches!(c, GuardCmd::ClosePosition { .. })),
            "not again while its close is under way"
        );
        // ...and once the position is flat the stop is gone.
        g.on_position(COIN, Decimal::ZERO);
        assert!(g.snapshot().coins[0].oracle_stop.is_none());

        // validation against the oracle, and clearing
        g.on_ctx(COIN, 100.0, 100.0, 32_000);
        assert!(
            g.set_manual_stop(COIN, 101.0, "3".parse().unwrap(), 33_000)
                .is_err(),
            "long stop above oracle"
        );
        assert!(
            g.set_manual_stop(COIN, 99.0, "-3".parse().unwrap(), 33_000)
                .is_err(),
            "short stop below oracle"
        );
        g.set_manual_stop(COIN, 102.0, "-3".parse().unwrap(), 33_000)
            .unwrap();
        g.clear_manual_stop(COIN, 34_000);
        assert!(g.snapshot().coins[0].oracle_stop.is_none());
    }

    #[test]
    fn median_helper() {
        assert_eq!(median(&VecDeque::from(vec![3.0, 1.0, 2.0])), Some(2.0));
        assert_eq!(median(&VecDeque::from(vec![4.0, 1.0, 2.0, 3.0])), Some(2.5));
        assert_eq!(median(&VecDeque::new()), None);
    }

    /// Three other deployers of the same stock agree on ~100.
    const PEERS: [(f64, f64); 3] = [(100.0, 100.02), (100.05, 100.06), (99.98, 99.99)];

    #[test]
    fn cross_deployer_trips_on_broken_oracle() {
        let cfg = GuardProfile::WeekendStrict.apply(&GuardConfig::default());
        assert!(
            cfg.cross_deployer && (cfg.cross_deployer_trip_pct - 1.5).abs() < 1e-12,
            "on in WEEKEND STRICT"
        );
        let mut g = guard(cfg);
        // our oracle agrees with the others: nothing
        assert!(g
            .on_peer_oracles(COIN, 100.3, 100.25, &PEERS, 1_000)
            .is_empty());
        let sensors = g.snapshot().coins[0].sensors.clone();
        assert_eq!(sensors.peers, 3);
        assert!(sensors.peer_units_ok);
        assert!((sensors.peer_oracle_median.unwrap() - 100.0).abs() < 1e-9);
        assert!((sensors.peer_oracle_dev_pct.unwrap() - 0.3).abs() < 1e-9);

        // our oracle jumps 4% while the others stay put (the mark follows it, so the plain
        // mark-vs-oracle sensor sees nothing): an oracle failure, not a market move
        let cmds = g.on_peer_oracles(COIN, 104.0, 104.0, &PEERS, 2_000);
        let alert = cmds.iter().find_map(|c| match c {
            GuardCmd::Alert {
                level: AlertLevel::Critical,
                message,
                ..
            } => Some(message.clone()),
            _ => None,
        });
        assert!(
            alert
                .as_deref()
                .is_some_and(|m| m.contains("DEPLOYER ORACLE ANOMALY")
                    && m.contains("+4.00%")
                    && m.contains("3 other deployers")),
            "{cmds:?}"
        );
        assert!(
            cmds.contains(&GuardCmd::CancelOrders { coin: COIN.into() }),
            "resting limit orders are pulled at once"
        );
        assert_eq!(status(&g), GuardStatus::Tripped);

        // a failure far beyond the unit-mismatch band is still an anomaly once the listings were
        // seen in the same units, not "another contract"
        let mut g = guard(cfg_with_protection());
        assert!(g
            .on_peer_oracles(COIN, 100.0, 100.0, &PEERS, 1_000)
            .is_empty());
        g.on_position(COIN, "2".parse().unwrap());
        let cmds = g.on_peer_oracles(COIN, 140.0, 139.0, &PEERS, 2_000);
        assert!(
            cmds.contains(&GuardCmd::SetReduceOnly {
                coin: COIN.into(),
                on: true
            }),
            "optional protective mode: {cmds:?}"
        );
        assert!(g.is_reduce_only(COIN));
    }

    fn cfg_with_protection() -> GuardConfig {
        GuardConfig {
            protective_mode: true,
            ..GuardProfile::WeekendStrict.apply(&GuardConfig::default())
        }
    }

    #[test]
    fn cross_deployer_ignores_unit_mismatch_groups() {
        let cfg = GuardProfile::WeekendStrict.apply(&GuardConfig::default());
        // a listing quoted in another unit (an ETF at 1/10 of the index, say) is never compared:
        // a "+900%" gap is a unit, not an oracle failure
        let mut g = guard(cfg.clone());
        assert!(g
            .on_peer_oracles(COIN, 10.0, 10.01, &PEERS, 1_000)
            .is_empty());
        let sensors = g.snapshot().coins[0].sensors.clone();
        assert!(!sensors.peer_units_ok);
        assert_eq!(sensors.peer_oracle_dev_pct, None);
        assert_ne!(status(&g), GuardStatus::Tripped);

        // peers in another unit are dropped from the median
        let reading = peer_oracle_reading(
            100.0,
            100.0,
            &[(100.1, 100.1), (99.9, 99.9), (1_000.0, 1_000.0)],
        )
        .unwrap();
        assert_eq!(reading.peers, 2, "the 10x listing is left out");
        assert!((reading.median - 100.0).abs() < 1e-9);
        // no other deployer, or only unusable data: no reading, no trip
        assert!(peer_oracle_reading(100.0, 100.0, &[]).is_none());
        assert!(peer_oracle_reading(100.0, 100.0, &[(0.0, 100.0), (f64::NAN, 1.0)]).is_none());
        let mut g = guard(cfg);
        assert!(g.on_peer_oracles(COIN, 104.0, 104.0, &[], 1_000).is_empty());
        assert_eq!(g.snapshot().coins[0].sensors.peers, 0);
    }

    #[test]
    fn cross_deployer_off_in_standard() {
        // STANDARD (the default) reports the reading but does not trip on it
        let mut g = guard(GuardConfig::default());
        assert!(g
            .on_peer_oracles(COIN, 100.0, 100.0, &PEERS, 1_000)
            .is_empty());
        assert!(g
            .on_peer_oracles(COIN, 104.0, 104.0, &PEERS, 2_000)
            .is_empty());
        assert!((g.snapshot().coins[0].sensors.peer_oracle_dev_pct.unwrap() - 4.0).abs() < 1e-9);
        // custom thresholds: on at 5%
        let custom = GuardConfig {
            cross_deployer: true,
            cross_deployer_trip_pct: 5.0,
            ..GuardConfig::default()
        };
        assert_eq!(GuardProfile::matching(&custom), None, "a custom set");
        let mut g = guard(custom);
        assert!(g
            .on_peer_oracles(COIN, 100.0, 100.0, &PEERS, 1_000)
            .is_empty());
        assert!(
            g.on_peer_oracles(COIN, 104.0, 104.0, &PEERS, 2_000)
                .is_empty(),
            "4% is inside a 5% limit"
        );
        assert!(
            !g.on_peer_oracles(COIN, 106.0, 106.0, &PEERS, 3_000)
                .is_empty(),
            "6% trips"
        );
    }

    /// A thin book (nothing within the depth window, so the depth sensor cannot hold a trip)
    /// loses its asks and goes quiet: books stream only on change. The contexts that keep coming
    /// must not read the missing side as a 0 bps spread and stand the guard down.
    #[test]
    fn one_sided_book_survives_next_context() {
        let mut g = guard(GuardConfig::default());
        let mut now = 0;
        for _ in 0..25 {
            now += 1_000;
            assert!(g.on_book(&book(0.6, 200.0), now).is_empty());
        }
        let mut one_sided = book(0.6, 200.0);
        one_sided.asks.clear();
        let cmds = g.on_book(&one_sided, now + 1_000);
        assert!(
            cmds.iter().any(
                |c| matches!(c, GuardCmd::Alert { message, .. } if message.contains("one-sided"))
            ),
            "{cmds:?}"
        );
        for s in 2..40 {
            let cmds = g.on_ctx(COIN, 100.0, 100.0, now + s * 1_000);
            assert!(
                !cmds.iter().any(|c| matches!(c, GuardCmd::Resume { .. })),
                "stood down on a one-sided book: {cmds:?}"
            );
        }
        assert_eq!(status(&g), GuardStatus::Tripped);
        // two-sided again: stands down after the usual calm period
        let t = now + 41_000;
        g.on_book(&book(0.6, 200.0), t);
        let resumed = (1..30).any(|s| {
            g.on_ctx(COIN, 100.0, 100.0, t + s * 1_000)
                .iter()
                .any(|c| matches!(c, GuardCmd::Resume { .. }))
        });
        assert!(resumed);
    }

    /// Arming a stop starts watching the market, so there may be no oracle reading yet to check
    /// its side against; the host feeds the current context right after. A stop on the wrong
    /// side must be refused, not fired at market.
    #[test]
    fn wrong_side_stop_is_refused() {
        let mut g = Hip3Guard::new(GuardConfig::default());
        g.set_manual_stop(COIN, 105.0, "3".parse().unwrap(), 1_000)
            .unwrap();
        let cmds = g.on_ctx(COIN, 100.0, 100.0, 1_000);
        assert!(
            !cmds
                .iter()
                .any(|c| matches!(c, GuardCmd::ClosePosition { .. })),
            "{cmds:?}"
        );
        let refused = |c: &GuardCmd| matches!(c, GuardCmd::Alert { level: AlertLevel::Critical, message, .. } if message.contains("refused"));
        assert!(cmds.iter().any(refused), "{cmds:?}");
        assert!(g.snapshot().coins[0].oracle_stop.is_none());
        // on the right side it is kept and fires on the oracle as usual
        g.set_manual_stop("xyz:TSLA", 95.0, "3".parse().unwrap(), 2_000)
            .unwrap();
        assert!(g.on_ctx("xyz:TSLA", 100.0, 100.0, 2_000).is_empty());
        assert!(g
            .on_ctx("xyz:TSLA", 94.9, 94.9, 3_000)
            .iter()
            .any(|c| matches!(c, GuardCmd::ClosePosition { .. })));
    }

    /// A long's stop must not survive a flip to a short between two position updates: it would
    /// fire as a sell, which adds to the short.
    #[test]
    fn stop_void_after_position_flip() {
        let mut g = guard(GuardConfig::default());
        g.on_ctx(COIN, 100.0, 100.0, 1_000);
        g.set_manual_stop(COIN, 95.0, "3".parse().unwrap(), 1_000)
            .unwrap();
        g.on_position(COIN, "-3".parse().unwrap());
        assert!(g.snapshot().coins[0].oracle_stop.is_none());
        let cmds = g.on_ctx(COIN, 94.5, 94.5, 2_000);
        assert!(
            !cmds
                .iter()
                .any(|c| matches!(c, GuardCmd::ClosePosition { .. })),
            "{cmds:?}"
        );
    }

    /// A shorter baseline (600 samples -> 120, the depth window unchanged) trims the history at
    /// once, not one sample at a time.
    #[test]
    fn shorter_median_window_applies_at_once() {
        let strict = GuardProfile::WeekendStrict.apply(&GuardConfig::default());
        let mut g = guard(strict.clone());
        let mut now = 0;
        for _ in 0..601 {
            now += 1_000;
            g.on_book(&book(0.005, 200.0), now);
        }
        assert_eq!(g.snapshot().coins[0].sensors.samples, 600);
        g.set_config(GuardConfig {
            median_window: 120,
            ..strict
        });
        g.on_book(&book(0.005, 200.0), now + 1_000);
        assert_eq!(g.snapshot().coins[0].sensors.samples, 120);
    }

    /// A zero or NaN oracle (none published, a broken value) is ignored: it must not arm the
    /// protective stop at zero or NaN, nor erase a divergence that is still there.
    #[test]
    fn unusable_oracle_readings_are_ignored() {
        let mut g = guard(GuardConfig {
            protective_mode: true,
            ..GuardConfig::default()
        });
        g.on_position(COIN, "5".parse().unwrap());
        let now = warm_up(&mut g, 25);
        for (mark, oracle) in [
            (100.0, 0.0),
            (100.0, f64::NAN),
            (f64::NAN, 100.0),
            (100.0, f64::INFINITY),
            (-1.0, 100.0),
        ] {
            assert!(
                g.on_ctx(COIN, mark, oracle, now + 500).is_empty(),
                "{mark} / {oracle}"
            );
        }
        // a spread blow-out trips the guard: no usable oracle, so no stop and nothing closed
        let cmds = g.on_book(&book(0.2, 200.0), now + 1_000);
        assert!(
            cmds.contains(&GuardCmd::SetReduceOnly {
                coin: COIN.into(),
                on: true
            }),
            "{cmds:?}"
        );
        assert!(
            !cmds
                .iter()
                .any(|c| matches!(c, GuardCmd::ClosePosition { .. })),
            "{cmds:?}"
        );
        assert!(g.snapshot().coins[0].oracle_stop.is_none());

        // an oracle gap is not erased by the broken readings that follow it
        let mut g = guard(GuardConfig::default());
        assert_eq!(g.on_ctx(COIN, 101.5, 100.0, 1_000).len(), 2);
        for s in 2..40 {
            assert!(g.on_ctx(COIN, f64::NAN, 100.0, s * 1_000).is_empty());
            assert!(g.on_ctx(COIN, 100.0, 0.0, s * 1_000 + 500).is_empty());
        }
        assert_eq!(status(&g), GuardStatus::Tripped);
    }

    /// The browser can send 0 / NaN thresholds, and a zero trip level would trip every market.
    /// Unusable values keep their previous setting; each correction is logged.
    #[test]
    fn unusable_settings_keep_their_previous_values() {
        let mut g = guard(GuardConfig::default());
        let broken = GuardConfig {
            oracle_trip_pct: 0.0,
            oracle_warn_pct: f64::NAN,
            spread_mult: -3.0,
            depth_drop_pct: 250.0,
            median_window: 0,
            min_samples: 50,
            protective_mode: true,
            ..GuardConfig::default()
        };
        g.set_config(broken);
        let cfg = g.config().clone();
        assert_eq!(
            (
                cfg.oracle_warn_pct,
                cfg.oracle_trip_pct,
                cfg.spread_mult,
                cfg.depth_drop_pct
            ),
            (0.5, 1.0, 6.0, 65.0)
        );
        assert_eq!(
            (cfg.median_window, cfg.min_samples),
            (300, 50),
            "the window is kept, the warm-up fits in it"
        );
        assert!(
            cfg.protective_mode,
            "the usable settings of the same request still apply"
        );
        assert!(cfg.validate().is_ok());
        assert!(g
            .snapshot()
            .events
            .iter()
            .any(|e| e.kind == "config" && e.text.contains("oracle_trip_pct 0")));
        assert!(
            g.on_ctx(COIN, 100.1, 100.0, 1_000).is_empty(),
            "a normal market does not trip"
        );
        // a warm-up longer than the window is clamped to it
        g.set_config(GuardConfig {
            median_window: 60,
            min_samples: 500,
            ..GuardConfig::default()
        });
        assert_eq!((g.config().median_window, g.config().min_samples), (60, 60));
    }

    /// A host that can show an error gets the reason, and the settings stay as they were.
    #[test]
    fn unusable_settings_are_refused() {
        let mut g = guard(GuardConfig::default());
        let before = g.config().clone();
        for (broken, needle) in [
            (
                GuardConfig {
                    oracle_trip_pct: 0.0,
                    ..GuardConfig::default()
                },
                "oracle_trip_pct",
            ),
            (
                GuardConfig {
                    oracle_warn_pct: 1.5,
                    oracle_trip_pct: 1.0,
                    ..GuardConfig::default()
                },
                "below oracle_trip_pct",
            ),
            (
                GuardConfig {
                    median_window: 30,
                    min_samples: 31,
                    ..GuardConfig::default()
                },
                "min_samples",
            ),
            (
                GuardConfig {
                    spread_min_bps: f64::NAN,
                    ..GuardConfig::default()
                },
                "spread_min_bps",
            ),
            (
                GuardConfig {
                    oracle_stop_pct: 100.0,
                    ..GuardConfig::default()
                },
                "oracle_stop_pct",
            ),
            (
                GuardConfig {
                    median_window: 100_000,
                    ..GuardConfig::default()
                },
                "median_window",
            ),
        ] {
            let error = g.try_set_config(broken).unwrap_err();
            assert!(error.contains(needle), "{error}");
            assert_eq!(g.config(), &before);
        }
        let scalp = GuardProfile::Scalp.apply(&before);
        assert!(g.try_set_config(scalp.clone()).is_ok());
        assert_eq!(g.config(), &scalp);
        // settings saved by an older version: the guard starts from the defaults
        let g = Hip3Guard::new(GuardConfig {
            oracle_trip_pct: 0.0,
            oracle_warn_pct: 0.0,
            ..GuardConfig::default()
        });
        assert!(g.config().validate().is_ok());
        assert_eq!(g.config().oracle_trip_pct, 1.0);
    }

    /// The protective close is a reduce-only IOC and may fill in part or not at all in a thin
    /// book, so the stop stays armed: it fires again for the rest once the position update shows
    /// the change, or after STOP_REFIRE_MS without one, but never on every reading while its
    /// close is under way.
    #[test]
    fn partial_close_fires_again() {
        let mut g = guard(GuardConfig::default());
        g.on_ctx(COIN, 100.0, 100.0, 1_000);
        g.set_manual_stop(COIN, 95.0, "10".parse().unwrap(), 1_000)
            .unwrap();
        let close = |cmds: &[GuardCmd]| {
            cmds.iter().find_map(|c| match c {
                GuardCmd::ClosePosition {
                    is_buy: false, sz, ..
                } => Some(sz.to_string()),
                _ => None,
            })
        };
        assert_eq!(close(&g.on_ctx(COIN, 94.9, 94.9, 2_000)), Some("10".into()));
        assert_eq!(
            close(&g.on_ctx(COIN, 94.8, 94.8, 2_500)),
            None,
            "its close is under way"
        );
        // 6 of 10 filled: the next reading beyond the level closes the other 4
        g.on_position(COIN, "4".parse().unwrap());
        assert_eq!(close(&g.on_ctx(COIN, 94.8, 94.8, 3_000)), Some("4".into()));
        // that close filled nothing: after STOP_REFIRE_MS it fires again
        assert_eq!(
            close(&g.on_ctx(COIN, 94.7, 94.7, 3_000 + STOP_REFIRE_MS - 1)),
            None
        );
        assert_eq!(
            close(&g.on_ctx(COIN, 94.7, 94.7, 3_000 + STOP_REFIRE_MS)),
            Some("4".into())
        );
        // back above the level: nothing to do; flat: the stop is gone
        assert_eq!(close(&g.on_ctx(COIN, 96.0, 96.0, 20_000)), None);
        g.on_position(COIN, Decimal::ZERO);
        assert!(g.snapshot().coins[0].oracle_stop.is_none());
    }

    /// What each profile's one-line description promises is what its thresholds are.
    #[test]
    fn profile_hints_state_their_thresholds() {
        let base = GuardConfig::default();
        let (standard, strict, scalp) = (
            GuardProfile::Standard.apply(&base),
            GuardProfile::WeekendStrict.apply(&base),
            GuardProfile::Scalp.apply(&base),
        );
        let promised = |profile: GuardProfile, parts: &[String]| {
            for part in parts {
                assert!(
                    profile.hint().contains(part.as_str()),
                    "{profile:?}: `{part}` is not in \"{}\"",
                    profile.hint()
                );
            }
        };
        let pct = |x: f64| format!("{x}%");
        let secs = |ms: u64| format!("{} s", ms / 1_000);
        promised(
            GuardProfile::Standard,
            &[
                pct(standard.oracle_trip_pct),
                pct(standard.depth_drop_pct),
                format!("{}x", standard.spread_mult),
                secs(standard.recover_ms),
            ],
        );
        promised(
            GuardProfile::WeekendStrict,
            &[
                pct(strict.oracle_trip_pct),
                pct(strict.depth_drop_pct),
                format!("{}x", strict.spread_mult),
                pct(strict.cross_deployer_trip_pct),
                secs(strict.recover_ms),
            ],
        );
        promised(
            GuardProfile::Scalp,
            &[
                format!("{}-minute", scalp.median_window / 60),
                format!("warm after {} s", scalp.min_samples),
                pct(scalp.oracle_trip_pct),
                pct(scalp.depth_drop_pct),
                secs(scalp.recover_ms),
            ],
        );
        assert!(
            strict.cross_deployer && !standard.cross_deployer && !scalp.cross_deployer,
            "only WEEKEND STRICT trips on the other deployers' oracles"
        );
        assert!(
            strict.depth_window_pct > standard.depth_window_pct
                && strict.oracle_stop_pct < standard.oracle_stop_pct
                && strict.min_samples > standard.min_samples
        );
    }

    /// Whether a guard with these settings trips on what `feed` gives it after 40 calm seconds.
    fn trips_on(cfg: &GuardConfig, feed: impl Fn(&mut Hip3Guard, u64) -> Vec<GuardCmd>) -> bool {
        let mut g = guard(cfg.clone());
        let now = warm_up(&mut g, 40);
        assert!(
            g.on_ctx(COIN, 100.0, 100.0, now).is_empty()
                && g.on_peer_oracles(COIN, 100.0, 100.0, &PEERS, now)
                    .is_empty()
        );
        assert_eq!(status(&g), GuardStatus::Ok);
        let cmds = feed(&mut g, now + 1_000);
        let tripped = status(&g) == GuardStatus::Tripped;
        assert_eq!(
            tripped,
            cmds.iter()
                .any(|c| matches!(c, GuardCmd::CancelOrders { .. })),
            "a trip pulls the orders: {cmds:?}"
        );
        tripped
    }

    /// WEEKEND STRICT against STANDARD on the same market: a weekend-sized anomaly on each
    /// sensor trips the strict profile and leaves the standard one alone, calm data trips
    /// neither, a weekday-sized anomaly trips both.
    #[test]
    fn weekend_strict_trips_where_standard_holds() {
        let standard = GuardConfig::default();
        let strict = GuardProfile::WeekendStrict.apply(&standard);
        type Feed = fn(&mut Hip3Guard, u64) -> Vec<GuardCmd>;
        // (what happens, STANDARD trips, WEEKEND STRICT trips)
        let cases: [(&str, Feed, bool, bool); 12] = [
            (
                "mark 0.2% off the oracle",
                |g, t| g.on_ctx(COIN, 100.2, 100.0, t),
                false,
                false,
            ),
            (
                "mark 0.7% off the oracle",
                |g, t| g.on_ctx(COIN, 100.7, 100.0, t),
                false,
                true,
            ),
            (
                "mark 1.2% off the oracle",
                |g, t| g.on_ctx(COIN, 98.8, 100.0, t),
                true,
                true,
            ),
            (
                "depth 20% thinner",
                |g, t| g.on_book(&book(0.005, 160.0), t),
                false,
                false,
            ),
            (
                "depth 50% thinner",
                |g, t| g.on_book(&book(0.005, 100.0), t),
                false,
                true,
            ),
            (
                "depth 70% thinner",
                |g, t| g.on_book(&book(0.005, 60.0), t),
                true,
                true,
            ),
            (
                "spread 1 bp -> 5 bps",
                |g, t| g.on_book(&book(0.025, 200.0), t),
                false,
                false,
            ),
            (
                "spread 1 bp -> 12 bps",
                |g, t| g.on_book(&book(0.06, 200.0), t),
                false,
                true,
            ),
            (
                "spread 1 bp -> 40 bps",
                |g, t| g.on_book(&book(0.2, 200.0), t),
                true,
                true,
            ),
            (
                "oracle 1% off the other deployers",
                |g, t| g.on_peer_oracles(COIN, 101.0, 101.0, &PEERS, t),
                false,
                false,
            ),
            (
                "oracle 2% off the other deployers",
                |g, t| g.on_peer_oracles(COIN, 102.0, 102.0, &PEERS, t),
                false,
                true,
            ),
            (
                "oracle 9% off the other deployers",
                |g, t| g.on_peer_oracles(COIN, 109.0, 109.0, &PEERS, t),
                false,
                true,
            ),
        ];
        for (what, feed, on_standard, on_strict) in cases {
            assert_eq!(trips_on(&standard, feed), on_standard, "STANDARD, {what}");
            assert_eq!(trips_on(&strict, feed), on_strict, "WEEKEND STRICT, {what}");
        }
        // It also stands down later: 60 s of calm against 20 s.
        for (cfg, calm_ms) in [(&standard, 20_000u64), (&strict, 60_000)] {
            let mut g = guard(cfg.clone());
            assert_eq!(g.on_ctx(COIN, 102.0, 100.0, 1_000).len(), 2);
            assert!(g.on_ctx(COIN, 100.0, 100.0, 2_000).is_empty());
            assert!(
                g.on_ctx(COIN, 100.0, 100.0, 2_000 + calm_ms - 1).is_empty(),
                "{calm_ms}"
            );
            assert!(
                g.on_ctx(COIN, 100.0, 100.0, 2_000 + calm_ms)
                    .iter()
                    .any(|c| matches!(c, GuardCmd::Resume { .. })),
                "{calm_ms}"
            );
        }
    }

    /// A profile is in force from the moment it is chosen until another one is: the guard reads
    /// no calendar. The same 0.7% gap, fed across Friday-to-Saturday and Sunday-to-Monday
    /// midnight (UTC) and on a Wednesday noon, trips WEEKEND STRICT every time and STANDARD never.
    #[test]
    fn profile_ignores_the_calendar() {
        const FRIDAY_23_59_50: u64 = 1_795_823_990_000;
        const SUNDAY_23_59_50: u64 = 1_795_996_790_000;
        const WEDNESDAY_NOON: u64 = 1_795_608_000_000;
        let standard = GuardConfig::default();
        let strict = GuardProfile::WeekendStrict.apply(&standard);
        for start in [FRIDAY_23_59_50, SUNDAY_23_59_50, WEDNESDAY_NOON] {
            for (cfg, trips) in [(&standard, 0), (&strict, 1)] {
                let mut g = guard(cfg.clone());
                // 20 s of a 0.7% gap, one reading a second: ten before midnight, ten after
                let alerts: usize = (0..20)
                    .map(|s| g.on_ctx(COIN, 100.7, 100.0, start + s * 1_000).len())
                    .sum();
                let snapshot = g.snapshot();
                assert_eq!(
                    (snapshot.trips, alerts),
                    (trips, 2 * trips as usize),
                    "start {start}"
                );
                assert_eq!(
                    snapshot.coins[0].tripped_since_ms,
                    (trips == 1).then_some(start),
                    "at the first reading, whatever the day"
                );
                assert_eq!(
                    snapshot.profile,
                    GuardProfile::matching(cfg),
                    "the profile in force is the one chosen"
                );
            }
        }
    }

    /// Switching profile while a market is tripped. The switch alone ends no trip and starts
    /// none: the next reading is judged by the new thresholds, and the calm that follows has to
    /// last as long as the profile then in force asks. Reduce-only set at the trip is lifted at
    /// the stand-down whichever profile that happens under.
    #[test]
    fn profile_switch_while_tripped() {
        let standard = GuardConfig {
            protective_mode: true,
            ..GuardConfig::default()
        };
        let strict = GuardProfile::WeekendStrict.apply(&standard);
        assert!(
            strict.protective_mode,
            "the switches are the user's, not the profile's"
        );
        let resumed = |cmds: &[GuardCmd]| cmds.iter().any(|c| matches!(c, GuardCmd::Resume { .. }));
        // 0.7% off the oracle: beyond WEEKEND STRICT's 0.6%, inside STANDARD's 1%.
        let mut g = guard(strict.clone());
        g.on_position(COIN, "2".parse().unwrap());
        let cmds = g.on_ctx(COIN, 100.7, 100.0, 1_000);
        assert!(
            cmds.contains(&GuardCmd::SetReduceOnly {
                coin: COIN.into(),
                on: true
            }),
            "{cmds:?}"
        );
        g.try_set_config(standard.clone()).unwrap();
        assert_eq!(
            status(&g),
            GuardStatus::Tripped,
            "the switch alone ends no trip"
        );
        assert!(g.is_reduce_only(COIN) && g.snapshot().coins[0].oracle_stop.is_some());
        assert_eq!(g.snapshot().profile, Some(GuardProfile::Standard));
        // The same gap is no reason under STANDARD: 20 s after the first reading that says so.
        assert!(g.on_ctx(COIN, 100.7, 100.0, 2_000).is_empty());
        assert!(g.on_ctx(COIN, 100.7, 100.0, 21_999).is_empty());
        let cmds = g.on_ctx(COIN, 100.7, 100.0, 22_000);
        assert!(
            resumed(&cmds)
                && cmds.contains(&GuardCmd::SetReduceOnly {
                    coin: COIN.into(),
                    on: false
                }),
            "{cmds:?}"
        );
        assert_eq!(
            status(&g),
            GuardStatus::Warn,
            "0.7% is a warning under STANDARD"
        );
        assert!(g.snapshot().coins[0].oracle_stop.is_none() && !g.is_reduce_only(COIN));
        // Back to WEEKEND STRICT with the gap still there: the next reading trips, not the click.
        g.try_set_config(strict.clone()).unwrap();
        assert_ne!(
            status(&g),
            GuardStatus::Tripped,
            "the switch alone starts no trip"
        );
        assert_eq!(
            g.on_ctx(COIN, 100.7, 100.0, 23_000).len(),
            3,
            "alert, cancel, reduce-only"
        );
        assert_eq!(g.snapshot().trips, 2);
        // A calm that began under WEEKEND STRICT takes STANDARD's 20 s once switched...
        assert!(g.on_ctx(COIN, 100.1, 100.0, 24_000).is_empty());
        assert!(
            g.on_ctx(COIN, 100.1, 100.0, 40_000).is_empty(),
            "16 s of calm: not yet under either"
        );
        g.try_set_config(standard.clone()).unwrap();
        assert!(
            resumed(&g.on_ctx(COIN, 100.1, 100.0, 44_000)),
            "20 s of calm, counted from when it began"
        );
        // ...and one that began under STANDARD takes WEEKEND STRICT's 60 s.
        assert_eq!(g.on_ctx(COIN, 101.5, 100.0, 50_000).len(), 3);
        assert!(g.on_ctx(COIN, 100.1, 100.0, 51_000).is_empty());
        g.try_set_config(strict.clone()).unwrap();
        assert!(
            g.on_ctx(COIN, 100.1, 100.0, 72_000).is_empty(),
            "21 s would do for STANDARD"
        );
        assert!(g.on_ctx(COIN, 100.1, 100.0, 110_999).is_empty());
        assert!(resumed(&g.on_ctx(COIN, 100.1, 100.0, 111_000)));
        // Tripped by the other deployers' oracles, which only WEEKEND STRICT watches: under
        // STANDARD the reading stays on the screen and holds no trip.
        let mut g = guard(strict);
        assert!(g
            .on_peer_oracles(COIN, 100.0, 100.0, &PEERS, 1_000)
            .is_empty());
        assert!(!g
            .on_peer_oracles(COIN, 103.0, 103.0, &PEERS, 2_000)
            .is_empty());
        g.try_set_config(standard).unwrap();
        assert!(g
            .on_peer_oracles(COIN, 103.0, 103.0, &PEERS, 3_000)
            .is_empty());
        assert!(resumed(
            &g.on_peer_oracles(COIN, 103.0, 103.0, &PEERS, 23_000)
        ));
        assert!((g.snapshot().coins[0].sensors.peer_oracle_dev_pct.unwrap() - 3.0).abs() < 1e-9);
    }

    /// Levels every 20 bps out to 0.85% from the mid, `size` each, `half_bps` to the best bid
    /// and ask: how much of this book a depth window holds depends on the window.
    fn spread_out_book(half_bps: f64, size: f64) -> L2Book {
        let level = |px: f64| json!({ "px": format!("{px:.4}"), "sz": format!("{size}"), "n": 1 });
        let bids: Vec<_> = (0..5)
            .map(|i| level(100.0 - half_bps / 100.0 - 0.2 * i as f64))
            .collect();
        let asks: Vec<_> = (0..5)
            .map(|i| level(100.0 + half_bps / 100.0 + 0.2 * i as f64))
            .collect();
        L2Book::from_wire(json!({ "coin": COIN, "time": 1, "levels": [bids, asks] })).unwrap()
    }

    /// WEEKEND STRICT measures depth within 1% of the mid, SCALP within 0.3%. Of a book spread
    /// evenly over 1%, the narrower window holds 40%: judged against the wider window's
    /// baseline, a calm market would trip and lose its orders at the switch. A new window
    /// starts a new depth baseline; the spread baseline does not depend on it and stays armed.
    #[test]
    fn new_depth_window_new_baseline() {
        let strict = GuardProfile::WeekendStrict.apply(&GuardConfig::default());
        let scalp = GuardProfile::Scalp.apply(&GuardConfig::default());
        let calm = spread_out_book(5.0, 100.0);
        let mut g = guard(strict.clone());
        let mut now = 0;
        for _ in 0..40 {
            now += 1_000;
            assert!(g.on_book(&calm, now).is_empty());
        }
        assert_eq!(status(&g), GuardStatus::Ok);
        assert!(
            (g.snapshot().coins[0].sensors.depth_median_usd.unwrap() - 100_000.0).abs() < 1.0,
            "ten levels of $10k inside 1%"
        );
        g.try_set_config(scalp.clone()).unwrap();
        let sensors = g.snapshot().coins[0].sensors.clone();
        assert_eq!(
            (
                sensors.samples,
                sensors.depth_usd,
                sensors.depth_median_usd,
                sensors.depth_drop_pct
            ),
            (0, None, None, None)
        );
        assert!(
            sensors.spread_median_bps.is_some(),
            "the spread baseline is kept"
        );
        // The same calm book inside the narrower window: no collapse, a warm-up of SCALP's 10 s.
        for second in 1..=10 {
            now += 1_000;
            let cmds = g.on_book(&calm, now);
            assert!(cmds.is_empty(), "second {second}: {cmds:?}");
            assert_eq!(
                status(&g),
                if second < 10 {
                    GuardStatus::Warmup
                } else {
                    GuardStatus::Ok
                },
                "second {second}"
            );
        }
        assert!(
            (g.snapshot().coins[0].sensors.depth_median_usd.unwrap() - 40_000.0).abs() < 1.0,
            "four levels inside 0.3%"
        );
        // A real collapse inside the new window trips.
        let cmds = g.on_book(&spread_out_book(5.0, 30.0), now + 1_000);
        assert!(
            matches!(&cmds[0], GuardCmd::Alert { message, .. } if message.contains("depth within +-0.3% is 70% below its median")),
            "{cmds:?}"
        );

        // The spread sensor needs no new warm-up: a blow-out right after the switch trips.
        let mut g = guard(strict.clone());
        for second in 1..=40 {
            g.on_book(&calm, second * 1_000);
        }
        g.try_set_config(scalp).unwrap();
        let cmds = g.on_book(&spread_out_book(30.0, 100.0), 41_000);
        assert!(
            matches!(&cmds[0], GuardCmd::Alert { message, .. } if message.contains("spread 60.0 bps vs median 10.0 bps") && !message.contains("depth")),
            "{cmds:?}"
        );

        // The other way, SCALP to WEEKEND STRICT: the wider window holds 2.5 times as much, and
        // against the narrower baseline a book that lost half of it would still look deeper
        // than usual. With a baseline of its own the loss is seen.
        let mut g = guard(GuardProfile::Scalp.apply(&GuardConfig::default()));
        for second in 1..=40 {
            g.on_book(&calm, second * 1_000);
        }
        g.try_set_config(strict).unwrap();
        for second in 41..=75 {
            assert!(g.on_book(&calm, second * 1_000).is_empty());
        }
        let cmds = g.on_book(&spread_out_book(5.0, 50.0), 76_000);
        assert!(
            matches!(&cmds[0], GuardCmd::Alert { message, .. } if message.contains("depth within +-1% is 50% below its median")),
            "{cmds:?}"
        );
    }

    /// A longer warm-up set while a market is tripped (its baseline is frozen, so it cannot grow
    /// to meet it) must not disarm the sensor that holds the trip: the guard would stand down
    /// on the collapsed book and then learn it as the normal one.
    #[test]
    fn longer_warm_up_keeps_trip_armed() {
        let mut g = guard(GuardConfig::default());
        let now = warm_up(&mut g, 25);
        assert_eq!(
            g.on_book(&book(0.005, 40.0), now + 1_000).len(),
            2,
            "80% thinner: tripped"
        );
        g.try_set_config(GuardConfig {
            min_samples: 60,
            ..GuardConfig::default()
        })
        .unwrap();
        for second in 2..90 {
            let cmds = g.on_book(&book(0.005, 40.0), now + second * 1_000);
            assert!(
                cmds.is_empty(),
                "second {second}, stood down on the collapsed book: {cmds:?}"
            );
        }
        let snapshot = g.snapshot();
        assert_eq!(
            (snapshot.coins[0].status, snapshot.trips),
            (GuardStatus::Tripped, 1)
        );
        assert!(
            (snapshot.coins[0].sensors.depth_median_usd.unwrap() - 200_000.0).abs() < 200.0,
            "the baseline is the calm one"
        );
        // The book returns: the usual 20 s, and from then on the longer warm-up applies.
        let back = now + 90_000;
        assert!(g.on_book(&book(0.005, 200.0), back).is_empty());
        assert!(g
            .on_book(&book(0.005, 200.0), back + 20_000)
            .iter()
            .any(|c| matches!(c, GuardCmd::Resume { .. })));
        assert_eq!(
            status(&g),
            GuardStatus::Warmup,
            "25 samples of the 60 asked for"
        );
        assert!(
            g.on_book(&book(0.005, 40.0), back + 21_000).is_empty(),
            "not trusted again before it has them"
        );
    }

    /// The warning and the trip level, on either side of the oracle, and the way back: a gap
    /// that has shrunk into the warning band is calm enough to stand down, and stays a warning.
    #[test]
    fn warn_and_trip_on_both_sides() {
        for sign in [1.0, -1.0] {
            let at = |pct: f64| 100.0 * (1.0 + sign * pct / 100.0);
            let mut g = guard(GuardConfig::default());
            assert!(g.on_ctx(COIN, at(0.49), 100.0, 1_000).is_empty());
            assert_ne!(
                status(&g),
                GuardStatus::Warn,
                "0.49% is below the 0.5% warning"
            );
            assert!(g.on_ctx(COIN, at(0.51), 100.0, 2_000).is_empty());
            assert_eq!(status(&g), GuardStatus::Warn);
            assert!(
                g.on_ctx(COIN, at(0.99), 100.0, 3_000).is_empty(),
                "0.99% still only warns"
            );
            assert_eq!(status(&g), GuardStatus::Warn);
            let cmds = g.on_ctx(COIN, at(1.01), 100.0, 4_000);
            let shown = if sign > 0.0 {
                "+1.01% from oracle (limit 1.00%)"
            } else {
                "-1.01% from oracle (limit 1.00%)"
            };
            assert!(
                matches!(&cmds[0], GuardCmd::Alert { level: AlertLevel::Critical, message, .. } if message.contains(shown)),
                "{cmds:?}"
            );
            assert_eq!(status(&g), GuardStatus::Tripped);
            assert!(
                (g.snapshot().coins[0].sensors.oracle_div_pct.unwrap() - sign * 1.01).abs() < 1e-9,
                "signed: above or below the oracle"
            );
            assert!(g.on_ctx(COIN, at(0.7), 100.0, 5_000).is_empty());
            assert_eq!(
                status(&g),
                GuardStatus::Tripped,
                "tripped until the calm has lasted"
            );
            assert!(g.on_ctx(COIN, at(0.7), 100.0, 24_999).is_empty());
            assert!(g
                .on_ctx(COIN, at(0.7), 100.0, 25_000)
                .iter()
                .any(|c| matches!(c, GuardCmd::Resume { .. })));
            assert_eq!(status(&g), GuardStatus::Warn);
        }
    }

    /// A deployer's oracle that stops updating while the market falls 0.12% a second: the mark
    /// walks away from it through the warning into the trip. The protective stop is anchored on
    /// the oracle, so while that stands still it cannot fire however far the mark goes; the
    /// first reading after the thaw that is beyond the stop closes the position.
    #[test]
    fn frozen_oracle_stop_waits_for_thaw() {
        let mut g = guard(GuardConfig {
            protective_mode: true,
            ..GuardConfig::default()
        });
        g.on_position(COIN, "4".parse().unwrap());
        let (mut warned_at, mut tripped_at) = (None, None);
        for second in 1..=40u64 {
            let mark = 100.0 * (1.0 - 0.0012 * second as f64);
            let cmds = g.on_ctx(COIN, mark, 100.0, second * 1_000);
            assert!(
                !cmds
                    .iter()
                    .any(|c| matches!(c, GuardCmd::ClosePosition { .. })),
                "second {second}: {cmds:?}"
            );
            if warned_at.is_none() && status(&g) == GuardStatus::Warn {
                warned_at = Some(second);
            }
            if cmds.iter().any(|c| {
                matches!(
                    c,
                    GuardCmd::Alert {
                        level: AlertLevel::Critical,
                        ..
                    }
                )
            }) {
                tripped_at = Some(second);
            }
        }
        assert_eq!(
            (warned_at, tripped_at),
            (Some(5), Some(9)),
            "0.60% in the 5th second, 1.08% in the 9th"
        );
        let coin = g.snapshot().coins[0].clone();
        assert_eq!(coin.status, GuardStatus::Tripped);
        assert!(
            coin.reduce_only && (coin.oracle_stop.unwrap().stop_px - 98.5).abs() < 1e-9,
            "1.5% under the oracle of the trip"
        );
        assert!((coin.sensors.oracle_div_pct.unwrap() + 4.8).abs() < 1e-9);
        // The oracle catches up with the market, 3.3% under the stop.
        let cmds = g.on_ctx(COIN, 95.2, 95.2, 41_000);
        assert!(
            matches!(&cmds[0], GuardCmd::ClosePosition { is_buy: false, sz, .. } if sz.to_string() == "4"),
            "{cmds:?}"
        );
    }

    /// Both sides gone, then a thin two-sided book, then the book as it was: the trip stands
    /// through the first two, the guard stands down 20 s after the third, with the baseline it
    /// had before, and the next collapse trips again.
    #[test]
    fn returning_book_stands_guard_down() {
        let mut g = guard(GuardConfig::default());
        let now = warm_up(&mut g, 25);
        let nothing = L2Book {
            coin: COIN.into(),
            ..Default::default()
        };
        let cmds = g.on_book(&nothing, now + 1_000);
        assert!(
            matches!(&cmds[0], GuardCmd::Alert { message, .. } if message.contains("100% below its median") && message.contains("one-sided book")),
            "{cmds:?}"
        );
        let sensors = g.snapshot().coins[0].sensors.clone();
        assert_eq!(
            (
                sensors.depth_usd,
                sensors.spread_bps,
                sensors.depth_drop_pct
            ),
            (Some(0.0), None, Some(100.0))
        );
        assert!(g.on_book(&book(0.005, 20.0), now + 2_000).is_empty());
        assert_eq!(
            g.snapshot().coins[0].reasons,
            ["depth within +-0.5% is 90% below its median"],
            "two-sided again, still thin"
        );
        assert!(g.on_book(&book(0.005, 200.0), now + 3_000).is_empty());
        assert!(g.on_book(&book(0.005, 200.0), now + 22_999).is_empty());
        let cmds = g.on_book(&book(0.005, 200.0), now + 23_000);
        assert!(
            matches!(
                cmds.as_slice(),
                [
                    GuardCmd::Resume { .. },
                    GuardCmd::Alert {
                        level: AlertLevel::Info,
                        ..
                    }
                ]
            ),
            "{cmds:?}"
        );
        let coin = g.snapshot().coins[0].clone();
        assert_eq!(
            (coin.status, coin.reasons.len(), coin.sensors.samples),
            (GuardStatus::Ok, 0, 25),
            "nothing of the trip went into the baseline"
        );
        assert!((coin.sensors.depth_median_usd.unwrap() - 200_000.0).abs() < 200.0);
        assert_eq!(g.on_book(&book(0.005, 60.0), now + 24_000).len(), 2);
        assert_eq!(g.snapshot().trips, 2);
    }

    /// A book with nothing inside the depth window (a spread wider than the window) has a depth
    /// of zero. Summing no levels gives -0.0, which a browser prints as "-0": it leaves the
    /// guard as a plain 0.
    #[test]
    fn empty_depth_window_reads_plain_zero() {
        let mut g = guard(GuardConfig::default());
        for second in 1..=30 {
            assert!(
                g.on_book(&book(0.6, 200.0), second * 1_000).is_empty(),
                "nothing within 0.5% from the first second on: no collapse"
            );
        }
        let sensors = g.snapshot().coins[0].sensors.clone();
        assert_eq!(
            (
                sensors.depth_usd,
                sensors.depth_median_usd,
                sensors.depth_drop_pct
            ),
            (Some(0.0), Some(0.0), None)
        );
        assert!(
            sensors.depth_usd.unwrap().is_sign_positive()
                && sensors.depth_median_usd.unwrap().is_sign_positive(),
            "{sensors:?}"
        );
        let json = serde_json::to_string(&g.snapshot()).unwrap();
        assert!(
            json.contains("\"depth_usd\":0.0") && !json.contains("-0.0"),
            "{json}"
        );
    }

    /// Prices that are numbers but beyond any arithmetic (their distance overflows, a stop
    /// computed from them is infinite) are no readings: nothing is stored, armed or compared.
    #[test]
    fn prices_beyond_arithmetic_are_no_reading() {
        let mut g = guard(GuardConfig {
            protective_mode: true,
            ..GuardConfig::default()
        });
        g.on_position(COIN, "-1".parse().unwrap());
        assert!(g.on_ctx(COIN, 1e308, 1e-308, 1_000).is_empty());
        assert_eq!(g.snapshot().coins[0].sensors.oracle_div_pct, None);
        // 1% apart at the top of the range: a trip, but a short's stop 1.5% above is not a price.
        let cmds = g.on_ctx(COIN, f64::MAX, f64::MAX * 0.99, 2_000);
        assert!(
            cmds.contains(&GuardCmd::SetReduceOnly {
                coin: COIN.into(),
                on: true
            }),
            "{cmds:?}"
        );
        assert_eq!(g.snapshot().coins[0].oracle_stop, None);
        assert!(
            peer_oracle_reading(1e308, 1e308, &[(1e-308, 1e308)]).is_none(),
            "a deviation that overflows"
        );
        assert!(
            peer_oracle_reading(1e308, 1e308, &[(f64::MAX, 1e308), (f64::MAX, 1e308)]).is_none(),
            "a median that overflows"
        );
        assert!(g
            .on_peer_oracles(COIN, 1e308, 1e308, &[(1e-308, 1e308)], 3_000)
            .is_empty());
        assert_eq!(g.snapshot().coins[0].sensors.peer_oracle_dev_pct, None);
    }
}

#[cfg(test)]
#[path = "hip3_guard_fuzz.rs"]
mod fuzz;
