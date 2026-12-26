// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Top traders in the desk: the best traders of Hyperliquid's public leaderboard by profit, their
//! open positions, and what they do with them (opt-in; see `hl_engines::toptraders` for the
//! reader's rules and the budget, and `hl_core::leaderboard` for the file).
//!
//! The desk's part: it asks the leaderboard host for the file when the switch is on and the check
//! is due (a conditional request, every [`REFRESH_EVERY_MS`]), reads the followed traders'
//! positions one at a time through its own client (so every read is booked in the process-wide
//! request meter), yields to trading, pushes the view to the browsers (`{"t": "top_traders"}`),
//! keeps its settings in `kerf-top-traders.json`, and turns changes of position into the desk's
//! ordinary alerts, inside the rate limits of the reader.
//!
//! Nothing here can reach the rest of the desk: a failed or changed file only changes this view's
//! `state` and `reason`; a failed read is that trader's own error; the reads wait for trading, never
//! the other way round.
//!
//! Only the desk on screen reads (a desk in the background shares the same IP and its budget), only
//! on mainnet (the leaderboard is mainnet's: on testnet the accounts have other positions), and
//! only while the switch of `api_top_traders.rs` (the gate of `hl_core::endpoints`) is on.

use super::*;
use hl_core::leaderboard::{self, FetchError, Outcome, Source, Validators, Window};
use hl_engines::toptraders::{TopSettings, TopTraders, EVENTS_SENT, READ_WEIGHT};
use hl_engines::xray::ReadError;

pub const SETTINGS_FILE: &str = "kerf-top-traders.json";
pub const SETTINGS_SCHEMA: u32 = 1;
/// The view goes to the browsers at most this often, and at least this often while it is on.
const PUSH_EVERY_MS: u64 = 2_000;
const HEARTBEAT_MS: u64 = 10_000;
/// The leaderboard is checked this often: a conditional request, answered with a few hundred bytes
/// (HTTP 304) while the file is unchanged. The file is made once an hour (at about :55), so a
/// download of its 39 MB happens at most that often.
pub const REFRESH_EVERY_MS: u64 = 20 * 60_000;
/// After a failed check: this long, doubling each time up to [`RETRY_MAX_MS`].
pub const RETRY_FIRST_MS: u64 = 2 * 60_000;
pub const RETRY_MAX_MS: u64 = 60 * 60_000;
/// A ranking whose last good read is older than this is dropped: the view says "no data".
pub const STALE_LIMIT_MS: u64 = 6 * 60 * 60_000;
/// "Refresh now" is honoured at most this often.
pub const REFRESH_COOLDOWN_MS: u64 = 5 * 60_000;
/// After a 429 on any of the desk's own requests the reader waits this long.
const YIELD_AFTER_429_MS: u64 = 60_000;
/// A read is given up after this long.
const READ_TIMEOUT: Duration = Duration::from_secs(8);

/// Where the switch is read: the process-wide gate of `hl_core::endpoints`, or (in tests, which
/// must not open the gate of the whole test process) one of their own.
#[derive(Clone)]
pub(super) enum Gate {
    Process,
    #[cfg(test)]
    Local(Arc<std::sync::atomic::AtomicBool>),
}

impl Gate {
    fn is_on(&self) -> bool {
        match self {
            Gate::Process => hl_core::endpoints::leaderboard_allowed(),
            #[cfg(test)]
            Gate::Local(flag) => flag.load(std::sync::atomic::Ordering::SeqCst),
        }
    }
}

/// The state of the leaderboard file as the desk has it.
#[derive(Default)]
struct BoardLink {
    in_flight: bool,
    /// the next check is due at this time
    next_check_ms: u64,
    backoff_ms: u64,
    validators: Validators,
    /// the last time a check ended well (a download or an unchanged file)
    last_ok_ms: Option<u64>,
    /// the last time a download ended well
    last_download_ms: Option<u64>,
    /// the last failure and when it was
    error: Option<(String, u64)>,
    refresh_asked_ms: u64,
    checks: u64,
    downloads: u64,
    not_modified: u64,
    bytes: u64,
    scanned: u64,
    skipped: u64,
    took_ms: u64,
}

pub(super) struct TopDesk {
    pub(super) engine: TopTraders,
    dir: Option<std::path::PathBuf>,
    gate: Gate,
    source: Source,
    /// the leaderboard is mainnet's: off in tests that run a desk on a mock exchange
    mainnet_only: bool,
    board: BoardLink,
    last_push_ms: u64,
    yielded_for: u64,
    /// the switch was seen on: what to forget when it goes off
    was_on: bool,
    /// the settings file could not be read (and was set aside)
    note: Option<String>,
    /// "Refresh now" is honoured this often at most
    refresh_cooldown_ms: u64,
    /// the live fills of a few of the traders (`core_toplive.rs`)
    pub(super) live: top_live_desk::LiveLink,
    /// Tests only: time as the reader sees it runs this far ahead of the clock, so that a
    /// minute's wait does not take a minute.
    #[cfg(test)]
    skew_ms: Option<Arc<std::sync::atomic::AtomicU64>>,
}

impl TopDesk {
    /// Kept in memory only (tests, a desk without a config folder).
    pub(super) fn in_memory() -> Self {
        TopDesk {
            engine: TopTraders::new(TopSettings::default()),
            dir: None,
            gate: Gate::Process,
            source: Source::Official,
            mainnet_only: true,
            board: BoardLink::default(),
            last_push_ms: 0,
            yielded_for: 0,
            was_on: false,
            note: None,
            refresh_cooldown_ms: REFRESH_COOLDOWN_MS,
            live: top_live_desk::LiveLink::default(),
            #[cfg(test)]
            skew_ms: None,
        }
    }

    /// The saved settings from `<dir>/kerf-top-traders.json`.
    pub(super) fn open(dir: std::path::PathBuf) -> Self {
        use crate::schema::{read_json, Loaded};
        let (settings, note) =
            match read_json::<TopSettings>(&dir.join(SETTINGS_FILE), SETTINGS_SCHEMA, |_, d| Ok(d))
            {
                Loaded::Missing => (TopSettings::default(), None),
                Loaded::Read(s) => match s.checked() {
                    Ok(s) => (s, None),
                    Err(why) => (TopSettings::default(), Some(why)),
                },
                Loaded::SetAside(why) => (TopSettings::default(), Some(why)),
            };
        let mut desk = TopDesk::in_memory();
        desk.engine = TopTraders::new(settings);
        desk.dir = Some(dir);
        desk.note = note;
        desk
    }

    fn save(&self) -> Result<(), String> {
        let Some(dir) = &self.dir else {
            return Ok(());
        };
        crate::schema::write_json(
            &dir.join(SETTINGS_FILE),
            SETTINGS_SCHEMA,
            &self.engine.settings(),
        )
        .map_err(|e| format!("could not save the Top traders settings: {e}"))
    }

    pub(super) fn is_on(&self) -> bool {
        self.gate.is_on()
    }

    /// Tests only: a desk whose switch, source and network rule are its own, with a clock the
    /// test can move forward (`skew`).
    #[cfg(test)]
    pub(super) fn for_test(
        &mut self,
        on: Arc<std::sync::atomic::AtomicBool>,
        source: Source,
        skew: Arc<std::sync::atomic::AtomicU64>,
    ) {
        self.gate = Gate::Local(on);
        self.source = source;
        self.mainnet_only = false;
        self.refresh_cooldown_ms = 0;
        self.skew_ms = Some(skew);
    }

    /// The reader's time: the clock (in a test, moved forward as the test asks).
    pub(super) fn clock(&self, now: u64) -> u64 {
        #[cfg(test)]
        if let Some(skew) = &self.skew_ms {
            return now + skew.load(std::sync::atomic::Ordering::SeqCst);
        }
        now
    }

    /// The switch went off (or the desk left mainnet): nothing of the ranking is kept.
    fn reset(&mut self) {
        self.engine.clear();
        self.board = BoardLink::default();
        self.was_on = false;
    }
}

/// What the person changes in the settings: every field optional.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct TopTradersParams {
    #[serde(default)]
    pub count: Option<usize>,
    #[serde(default)]
    pub window: Option<Window>,
    #[serde(default)]
    pub alerts: Option<bool>,
    /// check the leaderboard now (at most once in [`REFRESH_COOLDOWN_MS`])
    #[serde(default)]
    pub refresh: bool,
    /// follow a few of the traders live over a WebSocket (`core_toplive.rs`)
    #[serde(default)]
    pub live_fills: Option<bool>,
    /// how many traders at the most are followed live, a whole number from 0 to 8 (a JSON value
    /// and not a number, so that -1, 9 or 4.5 are refused in words and not by the parser)
    #[serde(default)]
    pub live_max: Option<Value>,
}

impl Core {
    fn top_network_ok(&self) -> bool {
        !self.top.mainnet_only || self.network == Network::Mainnet
    }

    /// What the view says of the file: (`state`, `reason`).
    fn top_state(&self) -> (&'static str, Option<String>) {
        if !self.top.is_on() {
            return ("off", None);
        }
        if !self.top_network_ok() {
            return (
                "unavailable",
                Some("Top traders follows Hyperliquid's mainnet leaderboard: this desk is on testnet".into()),
            );
        }
        let link = &self.top.board;
        let have = self.top.engine.has_board();
        match (&link.error, have) {
            (Some((why, _)), true) => ("stale", Some(why.clone())),
            (Some((why, _)), false) => ("no_data", Some(why.clone())),
            (None, true) => ("ok", None),
            (None, false) => ("loading", None),
        }
    }

    /// Once a tick: the leaderboard checked when due, the next read sent if the budget and the
    /// request meter allow it, alerts made, the view pushed.
    pub(super) fn top_tick(&mut self, now: u64) {
        let now = self.top.clock(now);
        if !self.top.is_on() || !self.top_network_ok() {
            self.top_live_stop();
            if self.top.was_on {
                self.top.reset();
                self.top_push_at(now, true);
            }
            return;
        }
        // only the desk on screen follows anyone: a desk in the background shares the same address
        if self.ui_muted || self.offline {
            self.top_live_stop();
            return;
        }
        self.top.was_on = true;
        self.top_live_tick(now);
        // the trading budget comes first
        let limited = self.client.last_rate_limited_ms();
        if limited > self.top.yielded_for {
            self.top.yielded_for = limited;
            self.top.engine.yield_until(limited + YIELD_AFTER_429_MS);
        }
        if self.limiter.is_backing_off(now) {
            self.top.engine.yield_until(now + 1_000);
        }
        self.top_check_board(now);
        // a read that can wait waits while the minute of the whole process is heavy
        if self.ip_room_for(READ_WEIGHT) {
            if let Some(address) = self.top.engine.next_request(now) {
                let (client, tx) = (self.client.clone(), self.tx.clone());
                tokio::spawn(async move {
                    let body = json!({ "type": "clearinghouseState", "user": address });
                    let ask =
                        || tokio::time::timeout(READ_TIMEOUT, client.info::<Value>(body.clone()));
                    let mut first = ask().await;
                    // A request that never went out (a kept-alive connection the server had
                    // closed) is sent once more: a read can be repeated.
                    if matches!(&first, Ok(Err(hl_core::Error::Http(e))) if e.contains("sending request"))
                    {
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        first = ask().await;
                    }
                    let answer = match first {
                        Ok(Ok(raw)) => Ok(raw),
                        Ok(Err(hl_core::Error::RateLimited)) => Err(ReadError::RateLimited),
                        Ok(Err(error)) => Err(ReadError::Other(error.to_string())),
                        Err(_) => Err(ReadError::Other(format!(
                            "no answer within {} s",
                            READ_TIMEOUT.as_secs()
                        ))),
                    };
                    let _ = tx.send(CoreMsg::TopRead { address, answer });
                });
            }
        }
        self.top_announce(now);
        self.top_push_at(now, false);
    }

    /// Asks for the leaderboard file when a check is due (one at a time, never in a hurry: after a
    /// failure the wait doubles).
    fn top_check_board(&mut self, now: u64) {
        let link = &mut self.top.board;
        if link.in_flight || now < link.next_check_ms {
            return;
        }
        link.in_flight = true;
        link.checks += 1;
        let (source, have, tx) = (
            self.top.source.clone(),
            link.validators.clone(),
            self.tx.clone(),
        );
        tokio::spawn(async move {
            let result = leaderboard::fetch(&source, &have).await;
            let _ = tx.send(CoreMsg::TopBoard(result));
        });
    }

    /// The leaderboard check came back.
    pub(super) fn on_top_board(&mut self, result: Result<Outcome, FetchError>) {
        let now = self.top.clock(now_ms());
        let desk = &mut self.top;
        desk.board.in_flight = false;
        if !desk.is_on() {
            return;
        }
        match result {
            Ok(Outcome::NotModified) => {
                desk.board.not_modified += 1;
                desk.board.last_ok_ms = Some(now);
                desk.board.error = None;
                desk.board.backoff_ms = 0;
                desk.board.next_check_ms = now + REFRESH_EVERY_MS;
            }
            Ok(Outcome::Fresh(fetched)) => {
                let fetched = *fetched;
                desk.board.validators = fetched.validators;
                desk.board.downloads += 1;
                desk.board.bytes = fetched.bytes;
                desk.board.took_ms = fetched.took_ms;
                desk.board.scanned = fetched.board.scanned;
                desk.board.skipped = fetched.board.skipped;
                desk.board.last_ok_ms = Some(now);
                desk.board.last_download_ms = Some(now);
                desk.board.error = None;
                desk.board.backoff_ms = 0;
                desk.board.next_check_ms = now + REFRESH_EVERY_MS;
                desk.engine.set_board(fetched.board);
            }
            Err(error) => {
                let reason = error.to_string();
                tracing::warn!("Top traders: {reason}");
                desk.board.error = Some((reason, now));
                desk.board.backoff_ms = if desk.board.backoff_ms == 0 {
                    RETRY_FIRST_MS
                } else {
                    (desk.board.backoff_ms * 2).min(RETRY_MAX_MS)
                };
                desk.board.next_check_ms = now + desk.board.backoff_ms;
                // a file that did not read is asked for again in full, not as "unchanged"
                if matches!(error, FetchError::Parse(_)) {
                    desk.board.validators = Validators::default();
                }
                let too_old = desk
                    .board
                    .last_ok_ms
                    .is_none_or(|ok| now.saturating_sub(ok) > STALE_LIMIT_MS);
                if too_old && desk.engine.has_board() {
                    desk.engine.clear();
                    desk.board.validators = Validators::default();
                }
            }
        }
        desk.engine.mark_dirty();
        self.top_push_at(now, true);
    }

    /// A read of a trader's positions came back.
    pub(super) fn on_top_read(&mut self, address: Address, answer: Result<Value, ReadError>) {
        let now = self.top.clock(now_ms());
        if !self.top.is_on() {
            return;
        }
        self.top.engine.on_answer(address, answer, now);
        self.top_announce(now);
    }

    /// Changes of position become the desk's alerts (the same kind as X-Ray's), inside the
    /// reader's rate limits.
    pub(super) fn top_announce(&mut self, now: u64) {
        for event in self.top.engine.take_alerts() {
            self.log_exec(
                "xray",
                "xray",
                &event.coin,
                event.text.clone(),
                "alert".into(),
                true,
                Timing::default(),
            );
            // a sound only for the market on screen
            let sound = (event.coin == self.selected).then_some("signal");
            self.alert_with_sound(AlertLevel::Info, &event.coin, event.text, sound);
        }
        if let Some(left_out) = self.top.engine.take_summary(now) {
            let coin = self.selected.clone();
            self.alert(
                AlertLevel::Info,
                &coin,
                format!(
                    "{left_out} more position changes of top traders were not announced (at most 6 a minute): they are listed under Top traders in X-Ray"
                ),
            );
        }
    }

    /// The line of the bug report's diagnostics block: off, or on with the host it opens and how
    /// it stands (no address of a trader, no figure of the account).
    pub(super) fn top_diagnostic_line(&self) -> String {
        if !self.top.is_on() {
            return "top traders: off".into();
        }
        let (state, reason) = self.top_state();
        let stats = self.top.engine.stats();
        format!(
            "top traders: ON (reads {} for the leaderboard file, read-only) · {state}{} · {} followed, {} reads, {} errors, HTTP 429 {} · {}",
            hl_core::endpoints::LEADERBOARD_HOST,
            reason.map(|why| format!(" ({why})")).unwrap_or_default(),
            self.top.engine.trader_count(),
            stats.reads,
            stats.errors,
            stats.rate_limited,
            self.top_live_diagnostic()
        )
    }

    /// The view: what `GET /api/top-traders` answers and `{"t": "top_traders"}` pushes.
    pub(super) fn top_view(&mut self, now: u64) -> Value {
        let now = self.top.clock(now);
        self.top_view_at(now)
    }

    /// [`Core::top_view`] at the reader's own time.
    fn top_view_at(&mut self, now: u64) -> Value {
        let (state, reason) = self.top_state();
        let on = state != "off";
        let coin = self.selected.clone();
        let link = &self.top.board;
        let source = json!({
            "host": hl_core::endpoints::LEADERBOARD_HOST,
            "checks": link.checks,
            "downloads": link.downloads,
            "not_modified": link.not_modified,
            "last_ok_ms": link.last_ok_ms,
            "last_download_ms": link.last_download_ms,
            "next_check_ms": (on && state != "unavailable").then_some(link.next_check_ms),
            "refresh_every_ms": REFRESH_EVERY_MS,
            "bytes": link.bytes,
            "rows": link.scanned,
            "rows_skipped": link.skipped,
            "took_ms": link.took_ms,
            "error": link.error.as_ref().map(|(why, at)| json!({ "reason": why, "at_ms": at })),
        });
        let last_good = link.last_ok_ms;
        let mut view = json!({
            "t": "top_traders",
            "enabled": on,
            "state": state,
            "reason": reason,
            "last_good_ms": last_good,
            "at_ms": now,
            "network": self.network,
            "settings": self.top.engine.settings(),
            "note": self.top.note,
            "source": source,
            "coin": coin,
            "traders": [],
            "events": [],
            "marks": [],
            "live": null,
        });
        if !on || state == "unavailable" {
            return view;
        }
        let engine = &mut self.top.engine;
        view["status"] = json!(engine.status(now));
        view["traders"] = json!(engine.traders(now));
        view["events"] = json!(engine.events(EVENTS_SENT));
        view["marks"] = json!(engine.marks(&coin, now));
        view["live"] = self.top_live_view();
        view
    }

    /// Pushes the view when it changed (at most every [`PUSH_EVERY_MS`]) or every [`HEARTBEAT_MS`],
    /// or now when `force`.
    pub(super) fn top_push(&mut self, now: u64, force: bool) {
        let now = self.top.clock(now);
        self.top_push_at(now, force);
    }

    /// [`Core::top_push`] at the reader's own time.
    fn top_push_at(&mut self, now: u64, force: bool) {
        if !self.page_attached() {
            return;
        }
        let since = now.saturating_sub(self.top.last_push_ms);
        if !force && since < PUSH_EVERY_MS {
            return;
        }
        let dirty = self.top.engine.take_dirty();
        if !force && !dirty && since < HEARTBEAT_MS {
            return;
        }
        // off: said once when it goes off (`top_tick`), not every heartbeat
        if !self.top.is_on() && !force {
            return;
        }
        self.top.last_push_ms = now;
        let view = self.top_view_at(now);
        self.push(view);
    }

    /// `POST /api/top-traders/config`: the settings (every field optional), and a check of the
    /// leaderboard on request.
    pub(super) fn top_configure(&mut self, params: TopTradersParams) -> Result<Value, String> {
        let now = self.top.clock(now_ms());
        let mut settings = self.top.engine.settings();
        if let Some(count) = params.count {
            settings.count = count;
        }
        if let Some(window) = params.window {
            settings.window = window;
        }
        if let Some(alerts) = params.alerts {
            settings.alerts = alerts;
        }
        if let Some(live_fills) = params.live_fills {
            settings.live_fills = live_fills;
        }
        if let Some(live_max) = params.live_max {
            settings.live_max = live_max
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .filter(|n| *n <= hl_engines::toptraders::live::LIVE_MAX)
                .ok_or_else(hl_engines::toptraders::live_max_refusal)?;
        }
        let settings = settings.checked()?;
        let changed = settings != self.top.engine.settings();
        if changed {
            self.top.engine.configure(settings);
            self.top.save()?;
        }
        if params.refresh {
            let desk = &mut self.top;
            if !desk.is_on() {
                return Err("Top traders is off: switch it on first".into());
            }
            if desk.board.refresh_asked_ms != 0
                && now.saturating_sub(desk.board.refresh_asked_ms) < desk.refresh_cooldown_ms
            {
                return Err(format!(
                    "the leaderboard was asked for less than {} minutes ago",
                    desk.refresh_cooldown_ms / 60_000
                ));
            }
            desk.board.refresh_asked_ms = now;
            desk.board.next_check_ms = now;
        }
        self.top_push_at(now, true);
        Ok(json!({ "settings": self.top.engine.settings() }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kerf-top-settings-{tag}-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// `live_max`: a desk with no settings file follows four live, and so does one whose file was
    /// written before the key existed (it must not read as the old eight); a saved choice is read
    /// back; a hand-edited number out of range starts the desk on the defaults and says why.
    #[test]
    fn live_max_is_four_for_a_new_desk_and_an_older_file_and_a_choice_is_kept() {
        let dir = folder("live-max");
        assert_eq!(TopDesk::open(dir.clone()).engine.settings().live_max, 4);

        let older = json!({ "count": 15, "window": "month", "alerts": false, "live_fills": true });
        crate::schema::write_json(&dir.join(SETTINGS_FILE), SETTINGS_SCHEMA, &older).unwrap();
        let mut desk = TopDesk::open(dir.clone());
        let settings = desk.engine.settings();
        assert_eq!((settings.count, settings.live_max), (15, 4));
        assert!(desk.note.is_none(), "{:?}", desk.note);

        desk.engine.configure(TopSettings {
            live_max: 6,
            ..settings
        });
        desk.save().unwrap();
        assert_eq!(TopDesk::open(dir.clone()).engine.settings().live_max, 6);

        crate::schema::write_json(
            &dir.join(SETTINGS_FILE),
            SETTINGS_SCHEMA,
            &json!({ "live_max": 9 }),
        )
        .unwrap();
        let desk = TopDesk::open(dir.clone());
        assert_eq!(desk.engine.settings().live_max, 4);
        assert!(
            desk.note
                .as_deref()
                .is_some_and(|note| note.contains("0 to 8")),
            "{:?}",
            desk.note
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
