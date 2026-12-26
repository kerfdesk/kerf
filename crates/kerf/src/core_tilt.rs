// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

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
    /// a PAPER desk: when its account began (this start), and whether the desk had traded on an
    /// account before it
    fresh: Option<(u64, bool)>,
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
            fresh: None,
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
            fresh: None,
        }
    }

    /// A PAPER desk begins every start on a new account ($10,000, no position, no order): the
    /// day is counted from it, or the bar would say "Today -$3.11" over an account that has not
    /// traded. The trades of the accounts before stay in the journal (Review). A lock that runs
    /// stays to its end.
    pub(super) fn new_paper_account(&mut self, now: u64) {
        let earlier = self.tilt.new_account();
        self.fresh = Some((now, earlier));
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
        // the equity on the screen: a PAPER desk whose address holds nothing has its paper
        // account, or a limit in percent would never have a value to be a percent of
        let equity = self.shown_money().0;
        let events = self.tilt.tilt.on_tick(now, equity);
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
                // the exchange's fee carries the builder's share inside it: split once by
                // the cost module, never added to itself
                fees: fill
                    .fee
                    .map(|fee| hl_core::cost::Fees::reported(fee, fill.builder_fee).total_usd())
                    .unwrap_or(0.0),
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
                        LockKind::DailyLoss | LockKind::TradeCount | LockKind::ClosingTime => {
                            "the trading day is over"
                        }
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
                TiltEvent::ClosingTime { late: true, .. } => {}
                TiltEvent::ClosingTime { positions, .. } => self.tilt_close_for_the_day(positions),
            }
            self.state_dirty = true;
        }
    }

    /// The closing time: a hard guard presses CANCEL ALL or FLATTEN ALL (the spot leg
    /// of a carry as the person chose for that button), a soft one says what it would have done.
    fn tilt_close_for_the_day(&mut self, positions: bool) {
        let (what, request) = if positions {
            ("FLATTEN ALL", ApiRequest::FlattenAll { sell_spot: None })
        } else {
            ("CANCEL ALL", ApiRequest::CancelAll)
        };
        let hard = self.tilt.tilt.config().mode == TiltMode::Hard;
        let (text, result) = if !hard {
            let text = format!("Tilt Guard (soft): the closing time - a hard guard would press {what} now. Nothing is sent in soft mode");
            (text, "warned")
        } else {
            match self.on_api(request) {
                Ok(_) => (format!("Tilt Guard: the closing time - {what}"), "sent"),
                Err(e) => (
                    format!("Tilt Guard: the closing time - {what} was refused: {e}"),
                    "failed",
                ),
            }
        };
        self.log_exec(
            "tilt",
            "tilt",
            "",
            text.clone(),
            result.into(),
            result != "failed",
            Timing::default(),
        );
        self.alert(AlertLevel::Critical, "", text);
    }

    /// Whether an order of `size` coins on `side` only takes exposure off: a sell of spot
    /// tokens, or a perp order against the position and no larger than it.
    pub(super) fn tilt_reduces(&self, coin: &str, is_buy: bool, size: Option<f64>) -> bool {
        if self.universe.get(coin).is_some_and(|m| m.is_spot()) {
            return !is_buy;
        }
        let position = to_f64(self.position_of(coin));
        if position == 0.0 || (position > 0.0) == is_buy {
            return false;
        }
        size.is_some_and(|size| size <= position.abs() * (1.0 + 1e-9))
    }

    /// Asked before an order that is not reduce-only goes out, `size` in coins and `usd` what it is worth on the
    /// market. `Ok(true)`: it takes exposure off while entries are held back, so it goes out **reduce-only**. Judged
    /// alone it is no larger than the position, but two of them, or one and a stop, would open the other side.
    pub(super) fn tilt_gate(
        &mut self,
        coin: &str,
        is_buy: bool,
        size: Option<f64>,
        usd: Option<f64>,
        now: u64,
    ) -> Result<bool, String> {
        if self.tilt_bypass {
            return Ok(false);
        }
        if self.flatten.is_some() && self.tilt_reduces(coin, is_buy, size) {
            // FLATTEN ALL is closing the same position: beside it this order may only close
            return Ok(self.is_perp(coin));
        }
        if self.flatten.is_none() && self.tilt.tilt.config().mode == TiltMode::Off {
            return Ok(false);
        }
        if !self.tilt_reduces(coin, is_buy, size) {
            return self.tilt_entry(coin, usd, now).map(|()| false);
        }
        // spot has no reduce-only orders and nothing to short: a sell there ends at the tokens held
        let closes = self.is_perp(coin) && self.tilt.tilt.would_refuse(usd, now);
        if closes && now >= self.tilt.last_warn_ms + WARN_EVERY_MS {
            self.tilt.last_warn_ms = now;
            self.alert(
                AlertLevel::Info,
                coin,
                "Tilt Guard holds new entries back: this order goes out reduce-only, it closes what is there and opens nothing".into(),
            );
        }
        Ok(closes)
    }

    /// The same for what always opens: a grid, a breakout, a reverse.
    pub(super) fn tilt_entry(
        &mut self,
        coin: &str,
        usd: Option<f64>,
        now: u64,
    ) -> Result<(), String> {
        self.tilt_entries(&[coin], usd, now)
    }

    /// The same for one press that opens on several markets: a pair, an order split over several markets. `usd` is
    /// what they are worth together, and each market of `coins` where nothing is held is a trade of the day.
    pub(super) fn tilt_entries(
        &mut self,
        coins: &[&str],
        usd: Option<f64>,
        now: u64,
    ) -> Result<(), String> {
        let coin = coins.first().copied().unwrap_or("");
        if self.tilt_bypass {
            return Ok(());
        }
        // (the screen audit of 1.3.0, U-6) a run of FLATTEN ALL looks at the account again for some five seconds after
        // the press and closes what it finds: a position opened in between would be closed by it, at two taker fees
        if let Some(why) = self.flatten_holds_entries(now) {
            return Err(why);
        }
        if self.tilt.tilt.config().mode == TiltMode::Off {
            return Ok(());
        }
        // (1.3.0, the audit's list) the trades of the day are counted when they open: an entry that rests on a market
        // where nothing is held is one of them already
        let opens = if self.tilt.tilt.config().max_trades_day.is_some() {
            coins
                .iter()
                .filter(|coin| self.position_of(coin).is_zero())
                .count()
        } else {
            0
        };
        let waiting = if opens > 0 {
            self.tilt_waiting_entries(coins)
        } else {
            Vec::new()
        };
        match self
            .tilt
            .tilt
            .check_entries_beside(usd, opens, &waiting, now)
        {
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

    /// The markets other than those of `but` where an order that opens rests and nothing is held: each is a trade of
    /// the day when it fills.
    fn tilt_waiting_entries(&self, but: &[&str]) -> Vec<String> {
        let mut coins: Vec<String> = self
            .orders_view()
            .into_iter()
            .filter(|o| {
                !o.reduce_only
                    && !but.contains(&o.coin.as_str())
                    && self.position_of(&o.coin).is_zero()
                    && !self.tilt_reduces(&o.coin, o.is_buy, None)
            })
            .map(|o| o.coin)
            .collect();
        coins.sort();
        coins.dedup();
        coins
    }

    /// What the page shows: the settings, the day, the streak, the size limit, the lock.
    pub(super) fn tilt_view(&self, now: u64) -> Value {
        let mut view = serde_json::to_value(self.tilt.tilt.view(now)).unwrap_or(Value::Null);
        view["note"] = json!(self.tilt.note);
        view["paper"] = json!(self.exec_mode == ExecMode::Paper);
        // the day's figures are of an account that began after the day did: the page says since when
        if let Some((since_ms, earlier_trades)) = self.tilt.fresh {
            view["account"] = json!({ "since_ms": since_ms, "earlier_trades": earlier_trades });
        }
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

    /// (the live walk of 1.3.0, L-15) PAPER keeps no account between starts: the desk came back
    /// with $10,000 and no position while the bar still said "Today -$3.11". The day is counted
    /// from the account of this start; a lock that runs is not lifted by it; the desk says that
    /// trades of an account before exist (they stay in Review).
    #[test]
    fn a_paper_desk_counts_its_day_from_the_account_of_this_start() {
        let dir = folder();
        let key = tilt_key(Network::Mainnet, true, None);
        let now = 1_800_000_000_000;
        let day = |desk: &TiltDesk, at: u64| serde_json::to_value(desk.tilt.view(at)).unwrap();
        // the first start ever: nothing was traded before it
        let mut first = TiltDesk::open(dir.clone(), key.clone());
        first.new_paper_account(now);
        assert_eq!(first.fresh, Some((now, false)));
        first
            .tilt
            .set_config(
                TiltConfig {
                    mode: TiltMode::Hard,
                    max_consecutive_losses: Some(1),
                    ..TiltConfig::default()
                },
                now,
            )
            .unwrap();
        // a trade closed at a loss, and one left open
        for (coin, is_buy, sz, px, realized) in [
            ("ETH", true, 0.01, 3_000.0, 0.0),
            ("ETH", false, 0.01, 3_000.0, -3.0),
            ("BTC", true, 0.001, 60_000.0, 0.0),
        ] {
            first.tilt.on_fill(
                &TiltFill {
                    coin,
                    is_buy,
                    sz,
                    px,
                    realized: Some(realized),
                    fees: 0.01,
                    t_ms: now,
                },
                now,
            );
        }
        let before = day(&first, now);
        assert!(before["day"]["net_usd"].as_f64().unwrap() < -3.0);
        assert_eq!(before["day"]["losses"], 1);
        first.save().unwrap();

        // the next start: the file has the day of the account before
        let mut second = TiltDesk::open(dir.clone(), key.clone());
        assert!(
            day(&second, now + 1_000)["day"]["net_usd"]
                .as_f64()
                .unwrap()
                < -3.0
        );
        second.new_paper_account(now + 1_000);
        let after = day(&second, now + 1_000);
        assert_eq!(after["day"]["net_usd"], 0.0);
        assert_eq!(after["day"]["trades"], 0);
        assert_eq!(after["day"]["losses"], 0);
        assert_eq!(after["day"]["opened"], 0);
        assert_eq!(second.fresh, Some((now + 1_000, true)));
        // what is the person's stays: the losses in a row, and the lock they brought
        assert_eq!(after["streak"]["losses"], 1);
        assert!(matches!(
            second.tilt.check_entry(None, now + 2_000),
            Verdict::Refuse(_)
        ));
        second.save().unwrap();

        // a start with no trade since: earlier trades still exist
        let mut third = TiltDesk::open(dir.clone(), key);
        third.new_paper_account(now + 5_000);
        assert_eq!(third.fresh, Some((now + 5_000, true)));
        assert_eq!(day(&third, now + 5_000)["day"]["net_usd"], 0.0);
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[cfg(test)]
#[path = "core_tilt_tests.rs"]
mod core_tests;
