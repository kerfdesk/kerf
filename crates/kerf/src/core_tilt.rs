//! Tilt Guard in the desk: the limits of [`hl_engines::tilt`] fed with the account's fills, asked
//! before every order that would open or add exposure, and kept next to the config in
//! `kerf-tilt.json` (the settings once, the day's figures and a running lock per network, mode
//! and account, so a restart does not lift a lock).
//!
//! What asks the guard: Smart Maker, Scaled Entry, Iceberg, Passive TWAP and split tasks,
//! breakout entries, pairs, the basket, a reverse, 1-click orders, copied opens - whoever started
//! them (the page, a hotkey, a rule, a script, the extensions API). What never asks it: closing
//! part or all of a position, reduce-only orders, a sell of spot tokens, stops and take-profits,
//! CANCEL ALL and FLATTEN ALL.

use super::*;
use hl_engines::tilt::{
    clock, LockKind, Tilt, TiltConfig, TiltEvent, TiltFill, TiltMode, TiltState, Verdict,
};

pub const TILT_FILE: &str = "kerf-tilt.json";
pub const TILT_SCHEMA: u32 = 1;
/// The file is written at most this often while fills come in.
const SAVE_EVERY_MS: u64 = 1_000;
/// In soft mode the same warning is not repeated more often than this.
const WARN_EVERY_MS: u64 = 30_000;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct TiltFile {
    config: TiltConfig,
    /// by "<network>:<paper|live>:<account>"
    states: HashMap<String, TiltState>,
}

pub(super) struct TiltDesk {
    tilt: Tilt,
    dir: Option<std::path::PathBuf>,
    key: String,
    unsaved_since: Option<u64>,
    last_warn_ms: u64,
    /// the file could not be read (and was set aside)
    note: Option<String>,
}

fn load_file(dir: &std::path::Path) -> (TiltFile, Option<String>) {
    use crate::schema::{read_json, Loaded};
    match read_json::<TiltFile>(&dir.join(TILT_FILE), TILT_SCHEMA, |_, data| Ok(data)) {
        Loaded::Missing => (TiltFile::default(), None),
        Loaded::Read(file) => (file, None),
        Loaded::SetAside(why) => (TiltFile::default(), Some(why)),
    }
}

impl TiltDesk {
    /// Kept in memory only (tests, a desk without a config folder).
    pub(super) fn in_memory() -> Self {
        TiltDesk {
            tilt: Tilt::new(TiltConfig::default(), TiltState::default()),
            dir: None,
            key: String::new(),
            unsaved_since: None,
            last_warn_ms: 0,
            note: None,
        }
    }

    /// The saved settings, and what this network, mode and account had counted.
    pub(super) fn open(dir: std::path::PathBuf, key: String) -> Self {
        let (mut file, note) = load_file(&dir);
        let state = file.states.remove(&key).unwrap_or_default();
        TiltDesk {
            tilt: Tilt::new(file.config, state),
            dir: Some(dir),
            key,
            unsaved_since: None,
            last_warn_ms: 0,
            note,
        }
    }

    fn save(&mut self) -> Result<(), String> {
        self.unsaved_since = None;
        let Some(dir) = &self.dir else {
            return Ok(());
        };
        // the other desks' figures stay as they are in the file
        let (mut file, _) = load_file(dir);
        file.config = self.tilt.config().clone();
        file.states
            .insert(self.key.clone(), self.tilt.state().clone());
        crate::schema::write_json(&dir.join(TILT_FILE), TILT_SCHEMA, &file)
            .map_err(|e| format!("could not save the Tilt Guard file: {e}"))
    }
}

/// The key of a desk's figures in the file.
pub(super) fn tilt_key(network: Network, paper: bool, user: Option<Address>) -> String {
    format!(
        "{network}:{}:{}",
        if paper { "paper" } else { "live" },
        user.map(|u| u.to_hex()).unwrap_or_else(|| "none".into())
    )
}

impl Core {
    /// Once a tick: the day rolls, a lock ends, the file is written when something changed.
    pub(super) fn tilt_tick(&mut self, now: u64) {
        let events = self.tilt.tilt.on_tick(now, self.account_value);
        self.tilt_announce(events, now);
        self.tilt_save(now, false);
    }

    fn tilt_save(&mut self, now: u64, at_once: bool) {
        if self.tilt.tilt.take_dirty() {
            self.tilt.unsaved_since.get_or_insert(now);
            self.state_dirty = true;
        }
        let due = self
            .tilt
            .unsaved_since
            .is_some_and(|since| at_once || now >= since + SAVE_EVERY_MS);
        if due {
            if let Err(error) = self.tilt.save() {
                tracing::warn!("{error}");
            }
        }
    }

    /// A fill of the account, with what it realized.
    pub(super) fn tilt_fill(&mut self, fill: &Fill, realized: Option<f64>, at: u64) {
        let now = now_ms();
        let events = self.tilt.tilt.on_fill(
            &TiltFill {
                coin: &fill.coin,
                is_buy: fill.is_buy,
                sz: to_f64(fill.sz),
                px: to_f64(fill.px),
                realized,
                fees: fill.fee.unwrap_or(0.0) + fill.builder_fee.unwrap_or(0.0),
                t_ms: at,
            },
            now,
        );
        self.tilt_announce(events, now);
        // a lock is on file before anything else happens
        let locked = self.tilt.tilt.view(now).lock.is_some();
        self.tilt_save(now, locked);
    }

    fn tilt_announce(&mut self, events: Vec<TiltEvent>, now: u64) {
        for event in events {
            match event {
                TiltEvent::Locked(lock) => {
                    let hard = self.tilt.tilt.config().mode == TiltMode::Hard;
                    let text = if hard {
                        format!(
                            "Tilt Guard: {} - new entries are locked for {}. Closing positions and FLATTEN ALL stay available",
                            lock.reason,
                            clock(lock.until_ms.saturating_sub(now))
                        )
                    } else {
                        format!(
                            "Tilt Guard (soft): {} - a hard guard would lock new entries for {}. Nothing is refused in soft mode",
                            lock.reason,
                            clock(lock.until_ms.saturating_sub(now))
                        )
                    };
                    self.log_exec(
                        "tilt",
                        "tilt",
                        "",
                        text.clone(),
                        if hard { "locked" } else { "warned" }.into(),
                        true,
                        Timing::default(),
                    );
                    self.alert(AlertLevel::Critical, "", text);
                }
                TiltEvent::Unlocked(kind) => {
                    let what = match kind {
                        LockKind::DailyLoss => "the trading day is over",
                        LockKind::LossStreak => "the cooldown is over",
                    };
                    let text = format!("Tilt Guard: {what} - new entries are open again");
                    self.log_exec(
                        "tilt",
                        "tilt",
                        "",
                        text.clone(),
                        "unlocked".into(),
                        true,
                        Timing::default(),
                    );
                    self.alert(AlertLevel::Info, "", text);
                }
                TiltEvent::DayRolled => {}
            }
            self.state_dirty = true;
        }
    }

    /// Whether an order of `size` coins on `side` only takes exposure off: a sell of spot
    /// tokens, or a perp order against the position and no larger than it.
    fn tilt_reduces(&self, coin: &str, is_buy: bool, size: Option<f64>) -> bool {
        if self.universe.get(coin).is_some_and(|m| m.is_spot()) {
            return !is_buy;
        }
        let position = to_f64(self.position_of(coin));
        if position == 0.0 || (position > 0.0) == is_buy {
            return false;
        }
        size.is_some_and(|size| size <= position.abs() * (1.0 + 1e-9))
    }

    /// Asked before an order that is not reduce-only goes out. `size` in coins and
    /// `notional_usd` when the caller knows them.
    pub(super) fn tilt_gate(
        &mut self,
        coin: &str,
        is_buy: bool,
        size: Option<f64>,
        notional_usd: Option<f64>,
        now: u64,
    ) -> Result<(), String> {
        if self.tilt_bypass || self.tilt.tilt.config().mode == TiltMode::Off {
            return Ok(());
        }
        if self.tilt_reduces(coin, is_buy, size) {
            return Ok(());
        }
        match self.tilt.tilt.check_entry(notional_usd, now) {
            Verdict::Allow => Ok(()),
            Verdict::Warn(message) => {
                if now >= self.tilt.last_warn_ms + WARN_EVERY_MS {
                    self.tilt.last_warn_ms = now;
                    self.alert(
                        AlertLevel::Info,
                        coin,
                        format!("{message} (soft mode: the order went out)"),
                    );
                }
                Ok(())
            }
            Verdict::Refuse(message) => {
                self.log_exec(
                    "tilt",
                    "tilt",
                    coin,
                    message.clone(),
                    "refused".into(),
                    false,
                    Timing::default(),
                );
                self.tilt_save(now, true);
                Err(message)
            }
        }
    }

    /// What the page shows: the settings, the day, the streak, the size limit, the lock.
    pub(super) fn tilt_view(&self, now: u64) -> Value {
        let mut view = serde_json::to_value(self.tilt.tilt.view(now)).unwrap_or(Value::Null);
        view["note"] = json!(self.tilt.note);
        view["paper"] = json!(self.exec_mode == ExecMode::Paper);
        view
    }

    /// `POST /api/tilt/config`.
    pub(super) fn tilt_configure(&mut self, config: TiltConfig) -> Result<Value, String> {
        let now = now_ms();
        let events = self.tilt.tilt.set_config(config, now)?;
        self.tilt_announce(events, now);
        self.tilt.tilt.take_dirty();
        self.tilt.unsaved_since = None;
        self.tilt.save()?;
        self.state_dirty = true;
        Ok(self.tilt_view(now))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kerf-tilt-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_settings_and_each_desks_figures_are_kept_in_one_versioned_file() {
        let dir = folder();
        let a = "0x00000000000000000000000000000000000000a1";
        let key_a = tilt_key(Network::Mainnet, false, Address::from_hex(a).ok());
        let key_paper = tilt_key(Network::Mainnet, true, None);
        assert_eq!(key_a, format!("mainnet:live:{a}"));
        assert_eq!(key_paper, "mainnet:paper:none");
        let mut desk = TiltDesk::open(dir.clone(), key_a.clone());
        assert_eq!(desk.tilt.config().mode, TiltMode::Off);
        let now = 1_800_000_000_000;
        desk.tilt
            .set_config(
                TiltConfig {
                    mode: TiltMode::Hard,
                    max_consecutive_losses: Some(1),
                    ..TiltConfig::default()
                },
                now,
            )
            .unwrap();
        for (is_buy, realized) in [(true, 0.0), (false, -1.0)] {
            desk.tilt.on_fill(
                &TiltFill {
                    coin: "ETH",
                    is_buy,
                    sz: 0.01,
                    px: 3_000.0,
                    realized: Some(realized),
                    fees: 0.01,
                    t_ms: now,
                },
                now,
            );
        }
        desk.save().unwrap();
        let file: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join(TILT_FILE)).unwrap()).unwrap();
        assert_eq!(file["schema_version"], TILT_SCHEMA);
        assert_eq!(file["data"]["config"]["mode"], "hard");
        // the same account after a restart: still locked
        let mut again = TiltDesk::open(dir.clone(), key_a);
        assert!(matches!(
            again.tilt.check_entry(None, now + 1_000),
            Verdict::Refuse(_)
        ));
        // the paper desk shares the settings and has figures of its own
        let mut paper = TiltDesk::open(dir.clone(), key_paper);
        assert_eq!(paper.tilt.config().mode, TiltMode::Hard);
        assert_eq!(paper.tilt.check_entry(None, now + 1_000), Verdict::Allow);
        paper.save().unwrap();
        // ... and saving them leaves the live account's lock on file
        let mut third = TiltDesk::open(dir.clone(), format!("mainnet:live:{a}"));
        assert!(matches!(
            third.tilt.check_entry(None, now + 2_000),
            Verdict::Refuse(_)
        ));
        // a damaged file: set aside, the guard starts off and says so
        std::fs::write(dir.join(TILT_FILE), "{ not json").unwrap();
        let broken = TiltDesk::open(dir.clone(), "mainnet:paper:none".into());
        assert_eq!(broken.tilt.config().mode, TiltMode::Off);
        assert!(broken.note.unwrap().contains("damaged"));
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[cfg(test)]
#[path = "core_tilt_tests.rs"]
mod core_tests;
