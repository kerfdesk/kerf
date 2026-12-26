// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Crash Mode: what the desk does when the market runs red and market data surges.
//!
//! Three parts, none of them on the order path:
//!
//! * [`Surge`] measures the events of the trading feed (book updates and prints) per second against
//!   a slow baseline of its own and says when the rate has become a storm: it enters after a few
//!   hundred milliseconds above the threshold and leaves only after the storm stayed away for
//!   seconds, so it does not flap.
//! * [`CrashDesk`] keeps the state the page sees (`state.crash_mode`, the `{"t":"crash"}` push) and
//!   slows the secondary topics (tape, candles, mids, markets, radar, the pulse sparkline, the rules
//!   view) while it is on. The selected market's top of book, positions, orders and the engines'
//!   own state keep their pace, and so does everything the core does for its engines.
//! * [`Inbox`] puts what the desk is asked to do - a request, an exchange answer, the account's own
//!   streams - in front of queued market data. The core's channel is first in, first out; without
//!   this a CANCEL ALL would wait behind every book update that arrived before it.
//!
//! The person can turn the mode off for good (`POST /api/crash-mode { "mode": "off" }`, Setup, Risk &
//! Execution): the surge is still measured and shown, nothing is slowed.

use super::*;

/// The page is told the rate at most this often while the mode is on.
const REPORT_EVERY_MS: u64 = 1_000;
/// A secondary topic is pushed this many times less often while the mode is on.
pub(super) const SLOWDOWN: u64 = 4;
/// The section of `kerf-prefs.json` that keeps the override.
const PREFS_SECTION: &str = "crash";
/// After this long on, the rate that has not gone away is the new normal: the baseline takes it and
/// the mode ends (a storm that really goes on is judged against the new baseline).
const MAX_ON_MS: u64 = 15 * 60_000;

/// 10 buckets of 100 ms: the events of the last second.
const RING: usize = 10;
const BUCKET_MS: u64 = 100;
/// A session spends this long learning its own calm before a surge can be told from it.
const WARMUP_MS: u64 = 20_000;

#[derive(Debug, Clone, Copy)]
pub(super) struct SurgeConfig {
    /// a surge is this many times the baseline ...
    pub ratio: f64,
    /// ... and at least this many events a second
    pub floor: f64,
    /// the baseline of a desk with almost nothing to follow counts as this much
    pub min_base: f64,
    /// the mode ends below this share of the threshold that started it
    pub off_ratio: f64,
    /// above the threshold for this long: the mode starts
    pub enter_hold_ms: u64,
    /// below the end threshold for this long: the mode ends
    pub leave_quiet_ms: u64,
    /// the baseline follows the calm rate with this time constant
    pub tau_s: f64,
}

impl Default for SurgeConfig {
    fn default() -> Self {
        SurgeConfig {
            ratio: 4.0,
            floor: 250.0,
            min_base: 20.0,
            off_ratio: 0.5,
            enter_hold_ms: 300,
            leave_quiet_ms: 8_000,
            tau_s: 120.0,
        }
    }
}

/// The surge detector: a pure state machine on explicit times.
#[derive(Debug, Clone)]
pub(super) struct Surge {
    cfg: SurgeConfig,
    ring: [u32; RING],
    /// the bucket (`now / 100`) the ring ends in; 0 until the first event or step
    newest: u64,
    rate: f64,
    baseline: f64,
    baseline_ready: bool,
    last_base_ms: u64,
    /// the end of the warm-up, 0 until the first look at the clock
    warm_until: u64,
    on: bool,
    since_ms: u64,
    above_since: Option<u64>,
    quiet_since: Option<u64>,
}

impl Surge {
    pub(super) fn new(cfg: SurgeConfig) -> Surge {
        Surge {
            cfg,
            ring: [0; RING],
            newest: 0,
            rate: 0.0,
            baseline: 0.0,
            baseline_ready: false,
            last_base_ms: 0,
            warm_until: 0,
            on: false,
            since_ms: 0,
            above_since: None,
            quiet_since: None,
        }
    }

    /// Moves the ring forward to the bucket of `now_ms`, clearing what it passes.
    fn advance(&mut self, now_ms: u64) {
        let bucket = now_ms / BUCKET_MS;
        if self.newest == 0 {
            self.newest = bucket;
            return;
        }
        if bucket <= self.newest {
            return;
        }
        let steps = (bucket - self.newest).min(RING as u64);
        for k in 1..=steps {
            self.ring[((self.newest + k) % RING as u64) as usize] = 0;
        }
        self.newest = bucket;
    }

    /// `n` events at `now_ms`.
    pub(super) fn note(&mut self, now_ms: u64, n: u32) {
        self.advance(now_ms);
        let slot = (self.newest % RING as u64) as usize;
        self.ring[slot] = self.ring[slot].saturating_add(n);
    }

    pub(super) fn on(&self) -> bool {
        self.on
    }

    pub(super) fn since_ms(&self) -> Option<u64> {
        self.on.then_some(self.since_ms)
    }

    pub(super) fn rate(&self) -> f64 {
        self.rate
    }

    pub(super) fn baseline(&self) -> f64 {
        self.baseline
    }

    /// The rate that starts the mode now.
    pub(super) fn enter_at(&self) -> f64 {
        (self.cfg.ratio * self.baseline.max(self.cfg.min_base)).max(self.cfg.floor)
    }

    fn leave_below(&self) -> f64 {
        self.enter_at() * self.cfg.off_ratio
    }

    /// One look at the clock: `Some(true)` when the mode just started, `Some(false)` when it ended.
    pub(super) fn step(&mut self, now_ms: u64) -> Option<bool> {
        self.advance(now_ms);
        self.rate = f64::from(self.ring.iter().sum::<u32>());
        if self.warm_until == 0 {
            self.warm_until = now_ms + WARMUP_MS;
        }
        let warming = now_ms < self.warm_until;
        // the baseline: a slow average of the calm rate, once a second
        if now_ms.saturating_sub(self.last_base_ms) >= 1_000 {
            let dt = if self.last_base_ms == 0 {
                1.0
            } else {
                (now_ms - self.last_base_ms) as f64 / 1_000.0
            };
            self.last_base_ms = now_ms;
            if warming {
                // the first seconds of a session (every market's book arrives at once) only
                // teach what a calm desk looks like: no mode is entered, the average is plain
                self.baseline = if self.baseline_ready {
                    self.baseline + (self.rate - self.baseline) * 0.3
                } else {
                    self.rate
                };
                self.baseline_ready = true;
            } else {
                // a storm does not pull the baseline up: one second moves it by at most double
                // itself, and while the mode is on it moves ten times slower
                let sample = self.rate.min(self.baseline * 2.0 + self.cfg.min_base);
                let tau = if self.on {
                    self.cfg.tau_s * 10.0
                } else {
                    self.cfg.tau_s
                };
                let alpha = 1.0 - (-dt / tau).exp();
                self.baseline += (sample - self.baseline) * alpha;
            }
        }
        if !self.on {
            if !warming && self.rate >= self.enter_at() {
                let since = *self.above_since.get_or_insert(now_ms);
                if now_ms.saturating_sub(since) >= self.cfg.enter_hold_ms {
                    self.on = true;
                    self.since_ms = now_ms;
                    self.above_since = None;
                    self.quiet_since = None;
                    return Some(true);
                }
            } else {
                self.above_since = None;
            }
            return None;
        }
        // on: a rate that stays high is the new normal after a while
        if now_ms.saturating_sub(self.since_ms) >= MAX_ON_MS {
            self.baseline = self.rate.max(self.baseline);
            return Some(self.leave(now_ms));
        }
        if self.rate < self.leave_below() {
            let since = *self.quiet_since.get_or_insert(now_ms);
            if now_ms.saturating_sub(since) >= self.cfg.leave_quiet_ms {
                return Some(self.leave(now_ms));
            }
        } else {
            self.quiet_since = None;
        }
        None
    }

    /// Ends the mode; answers `false`, what `step` reports for it.
    fn leave(&mut self, _now_ms: u64) -> bool {
        self.on = false;
        self.quiet_since = None;
        self.above_since = None;
        false
    }

    /// The person turned the mode off: it ends now.
    fn force_off(&mut self, now_ms: u64) {
        if self.on {
            self.leave(now_ms);
        }
        self.above_since = None;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CrashOverride {
    /// the desk decides from the rate of market data
    #[default]
    Auto,
    /// never: nothing is slowed
    Off,
}

impl CrashOverride {
    fn word(self) -> &'static str {
        match self {
            CrashOverride::Auto => "auto",
            CrashOverride::Off => "off",
        }
    }
}

/// The state of the mode on the desk.
pub(super) struct CrashDesk {
    surge: Surge,
    mode: CrashOverride,
    /// the mode in force (the surge, unless the person turned it off)
    on: bool,
    since_ms: Option<u64>,
    last_report_ms: u64,
    /// radar and pulse snapshots are sent one in `SLOWDOWN` while it is on
    radar_turn: u64,
    pulse_turn: u64,
    /// how many times it has started this session
    starts: u32,
    /// the book updates and prints counted since the session began
    events: u64,
    dir: Option<std::path::PathBuf>,
}

impl CrashDesk {
    pub(super) fn in_memory() -> CrashDesk {
        CrashDesk {
            surge: Surge::new(SurgeConfig::default()),
            mode: CrashOverride::Auto,
            on: false,
            since_ms: None,
            last_report_ms: 0,
            radar_turn: 0,
            pulse_turn: 0,
            starts: 0,
            events: 0,
            dir: None,
        }
    }

    /// The desk of the config folder `dir`, with the override the person chose last time.
    pub(super) fn open(dir: std::path::PathBuf) -> CrashDesk {
        let (sections, _) = crate::prefs::load(&dir);
        let mode = match sections
            .get(PREFS_SECTION)
            .and_then(|s| s.get("override"))
            .and_then(Value::as_str)
        {
            Some("off") => CrashOverride::Off,
            _ => CrashOverride::Auto,
        };
        CrashDesk {
            mode,
            dir: Some(dir),
            ..CrashDesk::in_memory()
        }
    }

    /// `n` market data events (a book update, the prints of a message) at `now_ms`.
    pub(super) fn note(&mut self, now_ms: u64, n: u32) {
        self.events += u64::from(n);
        self.surge.note(now_ms, n);
    }

    pub(super) fn on(&self) -> bool {
        self.on
    }

    /// A push interval, stretched while the mode is on.
    pub(super) fn gap(&self, base_ms: u64) -> u64 {
        if self.on {
            base_ms * SLOWDOWN
        } else {
            base_ms
        }
    }

    /// Whether this radar snapshot goes out: all of them normally, one in four in the mode.
    pub(super) fn radar_due(&mut self) -> bool {
        self.radar_turn = self.radar_turn.wrapping_add(1);
        !self.on || self.radar_turn.is_multiple_of(SLOWDOWN)
    }

    /// The same for the selected market's pulse sparkline (4 a second normally).
    pub(super) fn pulse_due(&mut self) -> bool {
        self.pulse_turn = self.pulse_turn.wrapping_add(1);
        !self.on || self.pulse_turn.is_multiple_of(SLOWDOWN)
    }

    /// One look at the rate: `Some(on)` when the mode in force changed.
    pub(super) fn step(&mut self, now_ms: u64) -> Option<bool> {
        let changed = self.surge.step(now_ms);
        let want = self.mode == CrashOverride::Auto && self.surge.on();
        if want == self.on {
            return None;
        }
        self.on = want;
        self.since_ms = want.then_some(self.surge.since_ms().unwrap_or(now_ms));
        if want {
            self.starts += 1;
        }
        // the surge ended while the person had the mode off: nothing in force changed
        let _ = changed;
        Some(want)
    }

    fn set_override(&mut self, mode: CrashOverride, now_ms: u64) -> Option<bool> {
        self.mode = mode;
        if mode == CrashOverride::Off {
            self.surge.force_off(now_ms);
        }
        let want = mode == CrashOverride::Auto && self.surge.on();
        if want == self.on {
            return None;
        }
        self.on = want;
        self.since_ms = want.then_some(self.surge.since_ms().unwrap_or(now_ms));
        Some(want)
    }

    pub(super) fn view(&self) -> Value {
        json!({
            "on": self.on,
            "since_ms": self.since_ms,
            "rate": self.surge.rate().round(),
            "baseline": (self.surge.baseline() * 10.0).round() / 10.0,
            "enter_at": self.surge.enter_at().round(),
            "override": self.mode.word(),
            "slowdown": SLOWDOWN,
            "starts": self.starts,
            "events": self.events,
        })
    }

    /// Test hook: the mode in force, the surge agreeing.
    #[cfg(test)]
    pub(super) fn force(&mut self, on: bool, now_ms: u64) {
        self.surge.on = on;
        self.surge.since_ms = now_ms;
        self.on = on;
        self.since_ms = on.then_some(now_ms);
    }
}

impl Core {
    /// Once a tick: the rate looked at, and the page told when the mode starts or ends (at once)
    /// and how fast the market is while it lasts (once a second).
    pub(super) fn crash_tick(&mut self, now: u64) {
        let changed = self.crash.step(now);
        let report = changed.is_some()
            || (self.crash.on()
                && now.saturating_sub(self.crash.last_report_ms) >= REPORT_EVERY_MS);
        if !report {
            return;
        }
        self.crash.last_report_ms = now;
        if let Some(on) = changed {
            tracing::warn!(
                "crash mode {}: {:.0} market events a second (baseline {:.0}); secondary pushes {}",
                if on { "on" } else { "off" },
                self.crash.surge.rate(),
                self.crash.surge.baseline(),
                if on { "slowed" } else { "back to normal" }
            );
            self.state_dirty = true;
        }
        self.push_crash();
    }

    /// `{"t": "crash", ...}`: the page enters or leaves the mode without waiting for the state.
    fn push_crash(&self) {
        let mut view = self.crash.view();
        view["t"] = json!("crash");
        self.push(view);
    }

    /// `GET` / `POST /api/crash-mode`: the mode as it stands, and the person's choice kept.
    pub(super) fn crash_api(&mut self, mode: Option<CrashOverride>) -> Result<Value, String> {
        let now = now_ms();
        if let Some(mode) = mode {
            if mode != self.crash.mode {
                if let Some(dir) = self.crash.dir.clone() {
                    crate::prefs::save(
                        &dir,
                        PREFS_SECTION,
                        json!({ "v": 1, "override": mode.word() }),
                    )
                    .map_err(|e| format!("the choice could not be saved: {e}"))?;
                }
                let changed = self.crash.set_override(mode, now);
                if changed.is_some() {
                    self.state_dirty = true;
                }
                self.push_crash();
            }
        }
        Ok(self.crash.view())
    }
}

/// Whether an event of the trading feed is market data (it may wait behind a request) or the
/// account's own stream (it keeps its place among the requests and answers).
fn is_market_data(event: &WsEvent) -> bool {
    !matches!(
        event,
        WsEvent::OrderUpdates(_) | WsEvent::UserFills { .. } | WsEvent::UserFundings { .. }
    )
}

/// Whether a message of the core's channel is market data: a book, a print, a context, a quote
/// shown beside the selected market. Everything else - a request, an exchange answer, a fill, and
/// the quote of a leading market a rule reacts to, which is the trigger of an action - is the desk
/// acting, and goes first.
pub(super) fn is_bulk(message: &CoreMsg) -> bool {
    match message {
        CoreMsg::Ws(m) | CoreMsg::WsCoarse(m) | CoreMsg::WsRadar(m) | CoreMsg::Tape(m) => {
            is_market_data(&m.event)
        }
        // the live fills of the top traders wait with the market data, behind everything the desk does
        CoreMsg::Reference(_) | CoreMsg::Pulse(_) | CoreMsg::TopLive => true,
        _ => false,
    }
}

/// From this many market data messages waiting, a book snapshot that a newer snapshot of the same
/// market (on the same socket) already waits behind is not handled any more: the core is seconds
/// behind, and what an engine needs then is the book as it is, not every state it went through.
/// Below it nothing is ever skipped: the recorder and the paper exchange see every frame.
pub(super) const COALESCE_FROM: usize = 2_000;

/// Which socket a message came by, and the market of its book, when it is a book snapshot.
fn book_key(message: &CoreMsg) -> Option<(u8, &str)> {
    let (lane, event) = match message {
        CoreMsg::Ws(m) => (0, &m.event),
        CoreMsg::WsCoarse(m) => (1, &m.event),
        CoreMsg::WsRadar(m) => (2, &m.event),
        CoreMsg::Tape(m) => (3, &m.event),
        _ => return None,
    };
    match event {
        WsEvent::Book(book) => Some((lane, book.coin.as_str())),
        _ => None,
    }
}

/// What the core has taken off its channel and not handled yet, in two lanes. Control keeps its
/// order; market data keeps its own, and under a deep backlog only the newest snapshot of each
/// book (drop-oldest, see `COALESCE_FROM`). Prints, contexts and every message of the account are
/// never dropped.
#[derive(Default)]
pub(super) struct Inbox {
    control: VecDeque<CoreMsg>,
    bulk: VecDeque<(u64, CoreMsg)>,
    /// the number of the newest waiting snapshot of each market, per socket (0: none waits)
    newest_book: HashMap<String, [u64; 3]>,
    next_seq: u64,
    /// `newest_book` is kept up to date: only while the backlog is deep. Taking a message in
    /// costs nothing more than before as long as the core keeps up, and the first thing a deep
    /// backlog does is still to hand out what is not market data.
    indexed: bool,
    /// snapshots skipped since the core last asked (`take_skipped`)
    skipped: u32,
}

impl Inbox {
    pub(super) fn is_empty(&self) -> bool {
        self.control.is_empty() && self.bulk.is_empty()
    }

    /// Market data waiting.
    #[cfg(test)]
    pub(super) fn backlog(&self) -> usize {
        self.bulk.len()
    }

    fn put(&mut self, message: CoreMsg) {
        if is_bulk(&message) {
            self.next_seq += 1;
            if self.indexed {
                Self::note_book(&mut self.newest_book, self.next_seq, &message);
            }
            self.bulk.push_back((self.next_seq, message));
        } else {
            self.control.push_back(message);
        }
    }

    /// Book snapshots skipped since the last call: they still count as market data that arrived
    /// (Crash Mode measures the storm, not what the desk managed to handle).
    pub(super) fn take_skipped(&mut self) -> u32 {
        std::mem::take(&mut self.skipped)
    }

    /// `message`, number `seq`, is the newest waiting snapshot of its market on its socket.
    fn note_book(newest: &mut HashMap<String, [u64; 3]>, seq: u64, message: &CoreMsg) {
        let Some((lane, coin)) = book_key(message) else {
            return;
        };
        // no allocation for a market already known
        match newest.get_mut(coin) {
            Some(lanes) => lanes[lane as usize] = seq,
            None => {
                let mut lanes = [0; 3];
                lanes[lane as usize] = seq;
                newest.insert(coin.to_string(), lanes);
            }
        }
    }

    /// The next market data message: under a deep backlog, a snapshot with a newer one of its
    /// market behind it is passed over.
    fn next_bulk(&mut self) -> Option<CoreMsg> {
        loop {
            if self.bulk.len() < COALESCE_FROM {
                // the core keeps up (again): every frame is handled, nothing is tracked
                if self.indexed {
                    self.indexed = false;
                    self.newest_book.clear();
                }
                return self.bulk.pop_front().map(|(_, message)| message);
            }
            if !self.indexed {
                // the backlog just became deep: one pass over what waits, then kept up as it comes
                self.indexed = true;
                for (seq, message) in &self.bulk {
                    Self::note_book(&mut self.newest_book, *seq, message);
                }
            }
            let (seq, message) = self.bulk.pop_front()?;
            let Some((lane, coin)) = book_key(&message) else {
                return Some(message);
            };
            let newest = self
                .newest_book
                .get(coin)
                .map_or(0, |lanes| lanes[lane as usize]);
            if newest == seq {
                return Some(message);
            }
            self.skipped = self.skipped.saturating_add(1);
        }
    }

    /// Takes everything the channel holds, and answers the next message to handle: a request, an
    /// answer or a stream of the account before any market data, however long the queue is.
    pub(super) fn next(&mut self, rx: &mut mpsc::UnboundedReceiver<CoreMsg>) -> Option<CoreMsg> {
        while let Ok(message) = rx.try_recv() {
            self.put(message);
        }
        match self.control.pop_front() {
            Some(message) => Some(message),
            None => self.next_bulk(),
        }
    }
}

#[cfg(test)]
#[path = "core_crash_tests.rs"]
mod tests;
