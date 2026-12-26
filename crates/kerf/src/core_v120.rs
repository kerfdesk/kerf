// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What v1.2.0 added to the state the page reads, so that the page prints the core's own figures
//! and words instead of working out a second copy of them:
//!
//! * `shield`: the Anti-Snipe Shield's one status ([`hl_engines::shield`]);
//! * `positions[].be`: where BE would put the stop right now, by the formula of the stop itself;
//! * `rtt`: the round trip to the exchange as the desk measures it, and whether it is too slow
//!   for the engines that race a CEX impulse;
//! * `stuck_exits`: a close that a stall of the network cut short while the position is open;
//! * `exec_log_total`, and `GET /api/exec-log` for the rows the 4 Hz state does not carry;
//! * `price_corridor`: the exchange's price corridor as the desk applies it to every IOC.
//!
//! And two guards of an emergency close: the wait of a spot sell for the cancel that frees its
//! tokens, and the price corridor of the exchange (an IOC priced outside it is refused whole).

use super::panic_desk::STALE_FEED;
use super::*;
use hl_engines::maker_chase::ChaseOutcome;

/// Hyperliquid refuses an order priced further than this from its reference price ("Order price
/// cannot be more than 80% away from the reference price"), as a fraction of that price.
pub(super) const EXCHANGE_BAND: f64 = 0.80;
/// The reference the exchange checks against is a moment newer than the one the desk read: the
/// desk prices as if it had moved this much against the order (a fraction).
pub(super) const BAND_DRIFT: f64 = 0.01;
/// A corridor the desk narrowed on a refusal that named no number is a guess: forgotten after
/// this.
const BAND_GUESS_MS: u64 = 600_000;
/// "...more aggressive than oracle while at open interest cap": the oracle itself is the limit
/// for this long after such a refusal.
const BAND_ORACLE_CAP_MS: u64 = 60_000;
/// An IOC the exchange refused for its price goes again, narrower, this many times at most.
pub(super) const BAND_RESENDS: u32 = 3;
/// After a refusal that named no limit the desk stays this share of the refused distance from
/// the reference.
const BAND_GUESS_STEP: f64 = 0.97;
/// The gate of an order that was not refused yet prices from a context the stream delivered at
/// most this long ago (contexts of a followed market arrive about once a second).
pub(super) const BAND_REF_FRESH_MS: u64 = 60_000;
/// A clamp of one market is said in an alert this often at most.
const BAND_SAID_MS: u64 = 30_000;
/// IOCs remembered for a resend at once, at most.
const BAND_SENT_MAX: usize = 256;

/// What a refusal of the exchange says about its price corridor.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum BandRefusal {
    /// "Order price cannot be more than N% away from the reference price": N, when it reads
    Away(Option<f64>),
    /// "Order price too far from oracle"
    FarFromOracle,
    /// "Order rejected due to price more aggressive than oracle while at open interest cap"
    PastOracle,
}

/// The price-corridor refusals of Hyperliquid, by their words.
pub(super) fn band_refusal(message: &str) -> Option<BandRefusal> {
    let m = message.to_ascii_lowercase();
    if m.contains("more aggressive than oracle") {
        return Some(BandRefusal::PastOracle);
    }
    if m.contains("too far from oracle") || m.contains("too far from the oracle") {
        return Some(BandRefusal::FarFromOracle);
    }
    if m.contains("away from the reference price") || m.contains("away from reference price") {
        // the number in front of the first '%'
        let pct = m.find('%').and_then(|at| {
            let digits: String = m[..at]
                .chars()
                .rev()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect::<Vec<char>>()
                .into_iter()
                .rev()
                .collect();
            digits.parse::<f64>().ok()
        });
        return Some(BandRefusal::Away(
            pct.filter(|p| p.is_finite() && *p > 0.0 && *p <= 100.0),
        ));
    }
    None
}

/// What the desk has learned about the corridor of one market.
#[derive(Debug, Clone, Copy, Default)]
struct BandKnown {
    /// the distance the exchange named itself (a fraction): kept for the session
    told: Option<f64>,
    /// the desk's own narrower guess after a refusal that named none, and when it was made
    guess: Option<(f64, u64)>,
    /// until when the oracle itself is the limit
    oracle_cap_until: u64,
}

/// The exchange's price corridor as the desk knows it, and the IOCs it may have to send again.
#[derive(Default)]
pub(super) struct BandDesk {
    known: HashMap<String, BandKnown>,
    /// live IOCs on their way: (owner, the order, resends so far)
    sent: HashMap<u64, (Owner, ExecCmd, u32)>,
    said_ms: HashMap<String, u64>,
    /// IOCs priced back inside the corridor before they were sent
    clamped: u64,
    /// IOCs sent again, narrower, after the exchange refused their price
    resent: u64,
}

/// The exchange's acknowledgements kept for the median.
const RTT_ACK_POOL: usize = 20;
/// The trading socket's pings kept for the median.
const RTT_WS_POOL: usize = 10;
/// A median needs this many acknowledgements.
const RTT_ACK_MIN: usize = 3;
/// This many pings in a row at or above [`RTT_WS_HIGH_MS`] say the link is slow.
const RTT_WS_RUN: usize = 5;
// What follows only words and colours the link in the badges (display: it blocks and guards nothing; the stale-data
// guard, the feed watchdog and Anti-Snipe have thresholds of their own). 250-400 ms to the exchange is normal for a
// desk outside Asia, so it is neutral: from 600 ms the badges say "High RTT", from 1000 ms "Slow".
/// The median acknowledgement from which the link is called too slow for a maker that races a CEX.
pub(super) const RTT_ACK_HIGH_MS: f64 = 600.0;
/// The ping of the trading socket from which a run of them says the same.
pub(super) const RTT_WS_HIGH_MS: f64 = 600.0;
/// From this figure the badges say "Slow" instead of "High RTT".
pub(super) const RTT_SLOW_MS: f64 = 1_000.0;
/// A measurement older than this says nothing about the link now.
const RTT_FRESH_MS: u64 = 600_000;

/// The round trips the desk measured: the exchange's acknowledgements of its own orders, the
/// plain reads of the API (while there are too few acknowledgements), and the pings of the
/// trading socket.
#[derive(Default)]
pub(super) struct RttDesk {
    acks: VecDeque<(u64, f64)>,
    api: VecDeque<(u64, f64)>,
    ws: VecDeque<(u64, f64)>,
}

fn keep(pool: &mut VecDeque<(u64, f64)>, cap: usize, now: u64, ms: f64) {
    if !(ms.is_finite() && ms >= 0.0) {
        return;
    }
    if pool.len() >= cap {
        pool.pop_front();
    }
    pool.push_back((now, ms));
}

fn fresh(pool: &VecDeque<(u64, f64)>, now: u64) -> Vec<f64> {
    pool.iter()
        .filter(|(at, _)| now.saturating_sub(*at) <= RTT_FRESH_MS)
        .map(|(_, ms)| *ms)
        .collect()
}

fn median(values: &[f64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let mid = sorted.len() / 2;
    Some(if sorted.len() % 2 == 1 {
        sorted[mid]
    } else {
        (sorted[mid - 1] + sorted[mid]) / 2.0
    })
}

impl RttDesk {
    /// The exchange acknowledged an order action of the desk after `ms`.
    pub(super) fn note_ack(&mut self, now: u64, ms: f64) {
        keep(&mut self.acks, RTT_ACK_POOL, now, ms);
    }

    /// A plain read of the API took `ms`.
    pub(super) fn note_api(&mut self, now: u64, ms: f64) {
        keep(&mut self.api, RTT_ACK_POOL, now, ms);
    }

    /// The trading socket answered a ping after `ms`.
    pub(super) fn note_ws(&mut self, now: u64, ms: f64) {
        keep(&mut self.ws, RTT_WS_POOL, now, ms);
    }

    /// `state.rtt`: the medians, and whether the link is too slow for Anti-Snipe and the Smart
    /// Maker to beat an impulse of a CEX. It warns; it blocks nothing.
    pub(super) fn view(&self, now: u64) -> Value {
        rtt_view(
            &fresh(&self.acks, now),
            &fresh(&self.api, now),
            &fresh(&self.ws, now),
        )
    }
}

/// [`RttDesk::view`] of the measurements themselves (oldest first).
pub(super) fn rtt_view(acks: &[f64], api: &[f64], ws: &[f64]) -> Value {
    // the acknowledgements of the desk's own orders; before there are enough of them, the reads
    let (pool, source) = if acks.len() >= RTT_ACK_MIN {
        (acks, "ack")
    } else {
        (api, "api")
    };
    let ack_p50 = (pool.len() >= RTT_ACK_MIN).then(|| median(pool)).flatten();
    let ws_p50 = (ws.len() >= RTT_WS_RUN).then(|| median(ws)).flatten();
    let run: &[f64] = &ws[ws.len().saturating_sub(RTT_WS_RUN)..];
    let ack_high = ack_p50.is_some_and(|ms| ms >= RTT_ACK_HIGH_MS);
    let ws_high = run.len() >= RTT_WS_RUN && run.iter().all(|ms| *ms >= RTT_WS_HIGH_MS);
    let high = ack_high || ws_high;
    let shown = if ack_high {
        ack_p50
    } else if ws_high {
        median(run)
    } else {
        ack_p50.or(ws_p50)
    };
    let text = (high && shown.is_some()).then(|| {
        let ms = shown.unwrap_or_default();
        format!(
            "{} (~{:.0} ms): Anti-Snipe & Smart Maker need a low-latency VPS (< 50 ms) to beat CEX impulses",
            if ms >= RTT_SLOW_MS { "Slow" } else { "High RTT" },
            ms
        )
    });
    json!({
        "ack_p50_ms": ack_p50,
        "ack_samples": pool.len(),
        "ack_source": source,
        "ws_p50_ms": ws_p50,
        "ws_samples": ws.len(),
        "high": high,
        "shown_ms": shown,
        "text": text,
    })
}

/// An exit engine at work: its id, its market, what the desk calls it, and for a Chase + IOC the
/// size its escalation closes and whether it sells.
type WorkingExit = (u32, String, &'static str, Option<(Decimal, bool)>);

/// An exit engine is said to be cut short once its market has been in the dark this long. A
/// stall the feed watchdog names (`STALE_FEED`) has lasted longer than this when it is named -
/// the watchdog waits out its own threshold first - so an exit caught by one is said at once.
pub(super) const STUCK_AFTER_MS: u64 = 1_500;
/// ... or once a request of it has waited this long for the exchange's answer.
pub(super) const STUCK_ACK_MS: u64 = 5_000;

/// A close that a stall of the network cut short while the position is still open.
#[derive(Debug, Clone)]
pub(super) struct StuckExit {
    pub(super) coin: String,
    /// "Chase Exit" | "Chase + IOC" | "reduce-only close"
    pub(super) what: &'static str,
    /// the engine, while it exists
    pub(super) id: Option<u32>,
    pub(super) since_ms: u64,
    /// "STALE_FEED" | "no answer from the exchange" | what the engine ended with
    pub(super) why: String,
    /// the desk finishes it by itself when the feed is back (a Chase + IOC)
    pub(super) auto: bool,
    /// the engine ended without closing: what is left of what it was asked to close
    rest: Option<Decimal>,
    /// raised for a rest under the minimum of a resting order (the rest, and whether the close
    /// sold): over as soon as the position is no longer that rest
    tail: Option<(Decimal, bool)>,
}

/// The account may take this long to show the last fill of an exit that ended with a rest.
pub(super) const TAIL_WAIT_MS: u64 = 5_000;

/// An exit that ended as done with a rest it could not rest on the exchange: what is left of the
/// close is under the $10 a resting order needs. When that rest is the whole position, the
/// position hangs although the task says done - the desk says so, or finishes it (a Chase + IOC).
#[derive(Debug, Clone)]
struct ExitTail {
    what: &'static str,
    id: u32,
    /// the close sells (the position is long)
    sells: bool,
    /// what the engine left of what it was asked to close
    rest: Decimal,
    /// a Chase + IOC: the person allowed the market for what the passive order does not close
    market: bool,
    /// what the engine ended with
    why: String,
    since_ms: u64,
}

/// An exit engine the desk has seen working.
#[derive(Debug, Clone)]
struct WatchedExit {
    coin: String,
    what: &'static str,
    /// a Chase + IOC: the size it was asked to close and its side
    escalation: Option<(Decimal, bool)>,
    /// the market was in the dark while it worked
    stalled: bool,
}

#[derive(Default)]
pub(super) struct StuckDesk {
    /// per market
    exits: BTreeMap<String, StuckExit>,
    /// per market, since when its exit has been in the dark
    dark_since: HashMap<String, u64>,
    watched: HashMap<u32, WatchedExit>,
    /// per market, an exit that ended with a rest under the minimum, until the account shows
    /// what is left open
    tails: HashMap<String, ExitTail>,
}

impl StuckDesk {
    #[cfg(test)]
    pub(super) fn exits(&self) -> Vec<StuckExit> {
        self.exits.values().cloned().collect()
    }
}

impl Core {
    /// Why the exit engine `id` on `coin` is in the dark, when it is, and since when: the market
    /// data stalled (the watchdog's hold is `STALE_FEED`, and it began with the silence the
    /// watchdog then waited out), the market's own data is stale, or a request of the engine got
    /// no answer.
    fn exit_dark_why(&self, coin: &str, id: u32, now: u64) -> Option<(String, u64)> {
        if let Some(hold) = &self.watchdog.hold {
            return Some((STALE_FEED.to_string(), hold.since_ms.min(now)));
        }
        if let Some(reason) = self.staleness(coin, now) {
            let reason = if reason.starts_with(STALE_FEED) {
                STALE_FEED.to_string()
            } else {
                reason
            };
            return Some((reason, now));
        }
        self.chases
            .get(&id)
            .and_then(|c| c.unanswered_ms(now))
            .filter(|waited| *waited >= STUCK_ACK_MS)
            .map(|waited| {
                (
                    "no answer from the exchange".to_string(),
                    now.saturating_sub(waited),
                )
            })
    }

    fn stuck_text(&self, exit: &StuckExit, position: Decimal) -> String {
        let cut = if exit.rest.is_some() {
            "ended without closing"
        } else {
            "was cut short"
        };
        format!(
            "{}: {} {cut} ({}) with {} still open - close it at market or FLATTEN ALL",
            self.display_name(&exit.coin),
            exit.what,
            exit.why,
            px::wire(position.abs())
        )
    }

    /// A close was cut short: said at once, loudly, and kept on the page until it is over.
    fn stuck_raise(&mut self, exit: StuckExit, position: Decimal) {
        let text = self.stuck_text(&exit, position);
        self.alert(AlertLevel::Critical, &exit.coin.clone(), text.clone());
        self.log_exec(
            "feed",
            "exit",
            &exit.coin.clone(),
            text,
            if exit.auto {
                "stuck: the desk finishes it when the feed is back"
            } else {
                "stuck: close it at market or FLATTEN ALL"
            }
            .into(),
            false,
            Timing::default(),
        );
        self.stuck.exits.insert(exit.coin.clone(), exit);
        self.state_dirty = true;
    }

    /// An exit ended as done and the whole position that is left is the rest it could not post:
    /// under the $10 a resting order needs. Hyperliquid takes an order under $10 only when it
    /// closes the whole position at once, so:
    /// * a Chase + IOC - the market was allowed for what the passive order leaves - closes the
    ///   rest by its reduce-only IOC, on a market the desk sees;
    /// * a CHASE EXIT or a reduce-only Smart Maker never goes to market: the rest is said at
    ///   once (`state.stuck_exits`, a critical alert) with the two ways out.
    fn stuck_tail(&mut self, coin: &str, tail: ExitTail, position: Decimal, now: u64) {
        let mut why = tail.why.clone();
        if tail.market && self.watchdog.hold.is_none() && self.staleness(coin, now).is_none() {
            let rest = position.abs();
            match self.send_ioc(Owner::Manual, coin, !tail.sells, rest, true) {
                Ok(()) => {
                    let text = format!(
                        "{}: Chase + IOC left {} that cannot rest (a resting order needs $10 on the exchange): the rest closes by a reduce-only IOC",
                        self.display_name(coin),
                        px::wire(rest)
                    );
                    self.alert(AlertLevel::Info, coin, text.clone());
                    self.log_exec(
                        Owner::Chase(tail.id).label(),
                        "close",
                        coin,
                        text,
                        "sent".into(),
                        true,
                        Timing::default(),
                    );
                    self.state_dirty = true;
                    return;
                }
                Err(error) => why = format!("{why}; the IOC for the rest did not go out: {error}"),
            }
        }
        self.stuck_raise(
            StuckExit {
                coin: coin.to_string(),
                what: tail.what,
                id: Some(tail.id),
                since_ms: tail.since_ms,
                why,
                auto: false,
                rest: Some(Decimal::ZERO),
                tail: Some((tail.rest, tail.sells)),
            },
            position,
        );
    }

    /// Once a tick: the closes that work passively (CHASE EXIT, Chase + IOC, a reduce-only Smart
    /// Maker) are watched for a stall of the network. A close in the dark is said at once
    /// (`state.stuck_exits`, a critical alert); when the link is back the engine acts at once
    /// instead of sitting out the back-off it took in the dark, and a Chase + IOC is judged on
    /// the book as it stands - and finished by its reduce-only IOC when the engine itself did not
    /// survive the stall. Nothing is left hanging in silence.
    pub(super) fn stuck_tick(&mut self, now: u64) {
        // the exit engines that work now
        let working: Vec<WorkingExit> = self
            .chases
            .iter()
            .filter(|(_, c)| !c.is_terminal() && c.config().reduce_only)
            .map(|(id, c)| {
                let escalation = self.escalations.get(id).map(|e| (e.target(), e.sells()));
                let what = if escalation.is_some() {
                    "Chase + IOC"
                } else if self.chase_exits.contains(id) {
                    "Chase Exit"
                } else {
                    "reduce-only close"
                };
                (*id, c.coin().to_string(), what, escalation)
            })
            .collect();
        if working.is_empty()
            && self.stuck.exits.is_empty()
            && self.stuck.watched.is_empty()
            && self.stuck.tails.is_empty()
        {
            return;
        }
        let mut live: HashSet<String> = HashSet::new();
        for (id, coin, what, escalation) in working {
            let position = self.held_now(&coin);
            let watched = self.stuck.watched.entry(id).or_insert(WatchedExit {
                coin: coin.clone(),
                what,
                escalation,
                stalled: false,
            });
            // an escalation that fired is the engine's to finish: the IOC follows the cancel
            if escalation.is_some() {
                watched.escalation = escalation;
            }
            if position.is_zero() {
                continue;
            }
            live.insert(coin.clone());
            match self.exit_dark_why(&coin, id, now) {
                Some((why, began)) => {
                    if let Some(watched) = self.stuck.watched.get_mut(&id) {
                        watched.stalled = true;
                    }
                    let since = *self.stuck.dark_since.entry(coin.clone()).or_insert(began);
                    if now.saturating_sub(since) >= STUCK_AFTER_MS
                        && !self.stuck.exits.contains_key(&coin)
                    {
                        self.stuck_raise(
                            StuckExit {
                                coin: coin.clone(),
                                what,
                                id: Some(id),
                                since_ms: since,
                                why,
                                auto: escalation.is_some(),
                                rest: None,
                                tail: None,
                            },
                            position,
                        );
                    }
                }
                None => {
                    self.stuck.dark_since.remove(&coin);
                    let over = self
                        .stuck
                        .exits
                        .get(&coin)
                        .is_some_and(|exit| exit.rest.is_none() || exit.id != Some(id));
                    if over {
                        // the link is back and an engine works on the close again
                        let exit = self.stuck.exits.remove(&coin);
                        if let Some(chase) = self.chases.get_mut(&id) {
                            chase.link_is_back(now);
                        }
                        if escalation.is_some() {
                            self.escalations_recheck(&coin, now);
                        }
                        let dark = exit.map_or(0, |e| now.saturating_sub(e.since_ms));
                        let text = format!(
                            "{}: {what} is working again after {:.1} s in the dark",
                            self.display_name(&coin),
                            dark as f64 / 1000.0
                        );
                        self.alert(AlertLevel::Info, &coin, text.clone());
                        self.log_exec(
                            "feed",
                            "exit",
                            &coin,
                            text,
                            "resumed".into(),
                            true,
                            Timing::default(),
                        );
                        self.state_dirty = true;
                    }
                }
            }
        }
        // the engines that ended since the last look
        let ended: Vec<u32> = self
            .stuck
            .watched
            .keys()
            .copied()
            .filter(|id| self.chases.get(id).is_none_or(|c| c.is_terminal()))
            .collect();
        for id in ended {
            let Some(watched) = self.stuck.watched.remove(&id) else {
                continue;
            };
            let chase = self.chases.get(&id);
            let failed = chase.is_some_and(|c| c.outcome() == Some(ChaseOutcome::Failed));
            let position = self.held_now(&watched.coin);
            // Done, but short of what it was asked to close: the rest is under the $10 a resting
            // order needs, so the engine could not post it. Judged below, once the account shows
            // what is left (`tails`).
            let short = chase
                .filter(|c| c.outcome() == Some(ChaseOutcome::Done))
                .map(|c| (c.total_sz() - c.filled(), c))
                .filter(|(rest, _)| *rest > Decimal::ZERO);
            if let Some((rest, chase)) = short {
                if !live.contains(&watched.coin) {
                    self.stuck.tails.insert(
                        watched.coin.clone(),
                        ExitTail {
                            what: watched.what,
                            id,
                            sells: !chase.config().is_buy,
                            rest,
                            market: watched.escalation.is_some(),
                            why: chase.reason().to_string(),
                            since_ms: now,
                        },
                    );
                }
                continue;
            }
            // an escalation that fired sends its own IOC (`escalations_tick`); a close the person
            // canceled, or one that is done, is over
            if !failed || position.is_zero() || live.contains(&watched.coin) {
                continue;
            }
            let filled = chase.map_or(Decimal::ZERO, |c| c.filled());
            let why = chase
                .map(|c| c.reason().to_string())
                .filter(|r| !r.is_empty())
                .unwrap_or_else(|| "the engine stopped".to_string());
            // a Chase + IOC that a stall killed is finished by its IOC: what is left of what was
            // asked, never more than is open, and only on the side that was being closed
            let rest = watched.escalation.and_then(|(target, sells)| {
                let same_side = if sells {
                    position > Decimal::ZERO
                } else {
                    position < Decimal::ZERO
                };
                let rest = (target - filled).min(position.abs());
                (same_side && rest > Decimal::ZERO).then_some(rest)
            });
            let since = self
                .stuck
                .exits
                .get(&watched.coin)
                .map_or(now, |e| e.since_ms);
            self.stuck.exits.remove(&watched.coin);
            self.stuck_raise(
                StuckExit {
                    coin: watched.coin.clone(),
                    what: watched.what,
                    id: Some(id),
                    since_ms: since,
                    why,
                    auto: rest.is_some() && watched.stalled,
                    rest: Some(rest.unwrap_or(Decimal::ZERO)),
                    tail: None,
                },
                position,
            );
        }
        // the exits that ended with a rest under the minimum of a resting order
        let coins: Vec<String> = self.stuck.tails.keys().cloned().collect();
        for coin in coins {
            let Some(tail) = self.stuck.tails.get(&coin).cloned() else {
                continue;
            };
            let position = self.held_now(&coin);
            let same_side = if tail.sells {
                position > Decimal::ZERO
            } else {
                position < Decimal::ZERO
            };
            // closed meanwhile, or another close works on it now
            if !same_side || live.contains(&coin) {
                self.stuck.tails.remove(&coin);
                continue;
            }
            // More is open than the engine left: the account has not shown its last fill yet -
            // or the exit was of a share, or the position grew, and then nothing hangs.
            if position.abs() > tail.rest {
                if now.saturating_sub(tail.since_ms) >= TAIL_WAIT_MS {
                    self.stuck.tails.remove(&coin);
                }
                continue;
            }
            self.stuck.tails.remove(&coin);
            self.stuck_tail(&coin, tail, position, now);
        }
        // what is over, and what the desk finishes by itself
        let coins: Vec<String> = self.stuck.exits.keys().cloned().collect();
        for coin in coins {
            let position = self.held_now(&coin);
            if position.is_zero() {
                self.stuck.exits.remove(&coin);
                self.stuck.dark_since.remove(&coin);
                self.state_dirty = true;
                continue;
            }
            let Some(exit) = self.stuck.exits.get(&coin).cloned() else {
                continue;
            };
            // a rest under the minimum that is no longer what is open (the position grew, or
            // turned): nothing of that exit hangs
            if exit.tail.is_some_and(|(rest, sells)| {
                position.abs() > rest || (position > Decimal::ZERO) != sells
            }) {
                self.stuck.exits.remove(&coin);
                self.state_dirty = true;
                continue;
            }
            let Some(rest) = exit.rest.filter(|rest| exit.auto && *rest > Decimal::ZERO) else {
                continue;
            };
            // only on a market the desk sees again
            if self.watchdog.hold.is_some() || self.staleness(&coin, now).is_some() {
                continue;
            }
            let is_buy = position < Decimal::ZERO;
            let rest = rest.min(position.abs());
            let (text, ok) = match self.send_ioc(Owner::Manual, &coin, is_buy, rest, true) {
                Ok(()) => (
                    format!(
                        "{}: Chase + IOC finished after the stall: the rest {} closes by a reduce-only IOC",
                        self.display_name(&coin),
                        px::wire(rest)
                    ),
                    true,
                ),
                Err(error) => (
                    format!(
                        "{}: Chase + IOC could not be finished after the stall, the IOC for the rest {} did not go out: {error}",
                        self.display_name(&coin),
                        px::wire(rest)
                    ),
                    false,
                ),
            };
            self.alert(
                if ok {
                    AlertLevel::Info
                } else {
                    AlertLevel::Critical
                },
                &coin,
                text.clone(),
            );
            self.log_exec(
                "feed",
                "exit",
                &coin,
                text,
                if ok { "sent" } else { "failed" }.into(),
                ok,
                Timing::default(),
            );
            if ok {
                self.stuck.exits.remove(&coin);
            } else if let Some(exit) = self.stuck.exits.get_mut(&coin) {
                // the person's to finish now: the banner stays
                exit.auto = false;
            }
            self.state_dirty = true;
        }
    }

    /// The exchange refused a spot sell for the balance ("Insufficient spot balance") although
    /// the desk counted the tokens free: the cancel that frees them was not applied there yet,
    /// or the balance read is a moment behind. That is not an attempt that failed on price: the
    /// engine is told the order was not placed and to try again shortly - no attempt is used up,
    /// nothing is widened - and the account and the open orders are read meanwhile. Three such
    /// answers in a row on one market are taken for the race; after that the refusal is passed
    /// on as it came.
    pub(super) fn spot_balance_race(&mut self, mut done: ExecDone, now: u64) -> ExecDone {
        if !self.universe.get(&done.coin).is_some_and(|m| m.is_spot()) {
            return done;
        }
        let raced = match &done.result {
            ExecResult::Rejected { kind, message } => {
                *kind != RejectKind::Blocked
                    && message
                        .to_ascii_lowercase()
                        .contains("insufficient spot balance")
            }
            // an order of this market that was taken ends the run of refusals
            _ => {
                self.spot_race.remove(&done.coin);
                false
            }
        };
        if !raced || self.exec_mode != ExecMode::Live {
            return done;
        }
        let count = self.spot_race.entry(done.coin.clone()).or_insert(0);
        *count += 1;
        if *count > spot_desk::SPOT_BALANCE_RETRIES {
            return done;
        }
        let said = match &done.result {
            ExecResult::Rejected { message, .. } => message.clone(),
            _ => String::new(),
        };
        done.result = ExecResult::blocked(format!("{} ({said})", spot_desk::SPOT_BALANCE_RACE));
        // what the exchange holds now: the balance, and the orders that hold tokens
        // the spot wallet is read with every snapshot, the cheap one too
        self.refresh_account_hot();
        self.resync_due_ms
            .get_or_insert(now + RESYNC_AFTER_ERROR_MS);
        done
    }

    /// Once a tick: a taker sell of spot that waited for FLATTEN ALL's cancels of the resting
    /// sells on its market goes the tick the stream has closed them (or the wait is over): the
    /// pair's close is tried now, not at the end of its back-off.
    pub(super) fn spot_cancel_wait_tick(&mut self, now: u64) {
        if self.spot_cancel_waits.is_empty() {
            return;
        }
        let freed: Vec<String> = self
            .spot_cancel_waits
            .iter()
            .filter(|coin| !self.spot_sells_leaving(coin))
            .cloned()
            .collect();
        for coin in freed {
            self.spot_cancel_waits.remove(&coin);
            let ids: Vec<u32> = self
                .pairs
                .iter()
                .filter(|(_, p)| !p.is_terminal() && p.config().leg_a == coin)
                .map(|(id, _)| *id)
                .collect();
            for id in ids {
                let commands = self
                    .pairs
                    .get_mut(&id)
                    .map(|p| p.retry_close_now(now))
                    .unwrap_or_default();
                self.run_cmds(Owner::Pair(id), commands);
            }
        }
    }

    /// The prices the exchange may measure an order of `coin` from: its mark and its oracle (a
    /// spot market has the mark alone).
    ///
    /// `live`: only from a context the stream delivered within `BAND_REF_FRESH_MS` - what the
    /// gate of an order that was not refused yet prices from. A reference of unknown age must
    /// not move a close away from the book: priced inside a corridor that is no longer there
    /// the order would reach nothing, and the exchange would not even say why. Without a live
    /// reference the order goes as it was priced; if the exchange then refuses it for the
    /// corridor, the answer is priced from whatever reference the desk has (`live == false`).
    fn band_refs(&self, coin: &str, live: bool, now: u64) -> (Option<f64>, Option<f64>) {
        let fresh = self
            .ctx_rx
            .get(coin)
            .is_some_and(|at| now.saturating_sub(*at) <= BAND_REF_FRESH_MS);
        let ctx = match (live, fresh) {
            (true, false) => None,
            (true, true) => self.ctxs.get(coin).copied(),
            (false, _) => self
                .ctxs
                .get(coin)
                .copied()
                .or_else(|| self.universe.get(coin).and_then(|m| m.ctx)),
        };
        let sane = |px: f64| (px.is_finite() && px > 0.0).then_some(px);
        match ctx {
            Some(ctx) => (sane(ctx.mark_px), sane(ctx.oracle_px)),
            None => (None, None),
        }
    }

    /// How far from its reference the exchange takes an order of `coin`, as far as the desk
    /// knows or guesses (a fraction): 80 %, or what a refusal taught it.
    fn band_of(&self, coin: &str, now: u64) -> f64 {
        let known = self.band.known.get(coin).copied().unwrap_or_default();
        let mut band = known.told.unwrap_or(EXCHANGE_BAND).min(EXCHANGE_BAND);
        if let Some((guess, at)) = known.guess {
            if now.saturating_sub(at) < BAND_GUESS_MS {
                band = band.min(guess);
            }
        }
        band
    }

    /// The most aggressive prices the exchange takes for an order on this side of `coin` - the
    /// highest for a buy, the lowest for a sell - as (the edge the desk is sure of, a narrower one
    /// it only guesses). Inside the corridor of the mark AND of the oracle (the exchange names
    /// "the reference price" and "the oracle" in two different refusals), each taken as if it had
    /// moved `BAND_DRIFT` against the order since the desk read it - but never giving up more
    /// than half of the corridor for that. `None` while the desk knows no reference price (a
    /// live one, when `live`: see [`Core::band_refs`]).
    fn band_edges(
        &self,
        coin: &str,
        is_buy: bool,
        live: bool,
        now: u64,
    ) -> Option<(f64, Option<f64>)> {
        let (mark, oracle) = self.band_refs(coin, live, now);
        let known = self.band.known.get(coin).copied().unwrap_or_default();
        let sure = known.told.unwrap_or(EXCHANGE_BAND).min(EXCHANGE_BAND);
        let guess = known
            .guess
            .filter(|(guess, at)| now.saturating_sub(*at) < BAND_GUESS_MS && *guess < sure)
            .map(|(guess, _)| guess);
        let edge_of = |band: f64| {
            let reach = if is_buy {
                ((1.0 + band) * (1.0 - BAND_DRIFT)).max(1.0 + band / 2.0)
            } else {
                ((1.0 - band) * (1.0 + BAND_DRIFT)).min(1.0 - band / 2.0)
            };
            let edges = [mark, oracle].into_iter().flatten().map(|px| px * reach);
            if is_buy {
                edges.reduce(f64::min)
            } else {
                edges.reduce(f64::max)
            }
        };
        let mut hard = edge_of(sure)?;
        // at its open interest cap the exchange takes nothing more aggressive than the oracle
        if let (true, Some(oracle)) = (now < known.oracle_cap_until, oracle) {
            hard = if is_buy {
                hard.min(oracle)
            } else {
                hard.max(oracle)
            };
        }
        let soft = guess.and_then(edge_of).map(|soft| {
            if is_buy {
                soft.min(hard)
            } else {
                soft.max(hard)
            }
        });
        Some((hard, soft))
    }

    /// The price an IOC on its way was sent at (tests).
    #[cfg(test)]
    pub(super) fn band_sent_px(&self, req_id: u64) -> Option<Decimal> {
        match self.band.sent.get(&req_id) {
            Some((_, ExecCmd::Place { px, .. }, _)) => Some(*px),
            _ => None,
        }
    }

    /// The edge of the corridor the desk is sure of (see [`Core::band_edges`]).
    #[cfg(test)]
    pub(super) fn band_edge(&self, coin: &str, is_buy: bool, live: bool, now: u64) -> Option<f64> {
        self.band_edges(coin, is_buy, live, now)
            .map(|(hard, _)| hard)
    }

    /// `px` of an order on this side of `coin`, brought inside the corridor: the price to send
    /// instead, when it has to move. Rounded INTO the corridor on the market's price grid.
    ///
    /// The edge the desk is sure of (the exchange's 80 %, a number the exchange named, the
    /// oracle at an open interest cap) is kept whatever it costs. An edge the desk only guessed
    /// (after a refusal that named no limit) must not price the order past the touch, where
    /// nothing can fill while the exchange's real limit may still take the touch: then the touch
    /// itself is the price.
    fn band_clamp(
        &self,
        coin: &str,
        is_buy: bool,
        px: Decimal,
        live: bool,
        now: u64,
    ) -> Option<Decimal> {
        let (hard, soft) = self.band_edges(coin, is_buy, live, now)?;
        let grid = self.universe.get(coin)?.grid();
        let on_grid = |edge: f64| {
            let edge = px::round_px(
                Decimal::from_f64_retain(edge)?,
                grid,
                if is_buy { Round::Down } else { Round::Up },
            );
            (edge > Decimal::ZERO).then_some(edge)
        };
        // the less aggressive of two prices on this side
        let tamer = |a: Decimal, b: Decimal| if is_buy { a.min(b) } else { a.max(b) };
        let hard = on_grid(hard)?;
        let mut inside = tamer(px, hard);
        if let Some(soft) = soft.and_then(on_grid) {
            if tamer(inside, soft) != inside {
                let mut target = soft;
                if let Ok(touch) = self.ioc_touch(coin, is_buy) {
                    let past_touch = if is_buy {
                        target < touch
                    } else {
                        target > touch
                    };
                    if past_touch {
                        target = tamer(tamer(inside, touch), hard);
                    }
                }
                inside = target;
            }
        }
        (inside != px).then_some(inside)
    }

    /// The gate of every IOC: priced outside the exchange's corridor it would be refused whole
    /// (in a flash crash: the close that mattered), so it goes out at the edge instead - a less
    /// aggressive price, the same size, reduce-only as it was, and still without a builder code
    /// where it had none. Answers the order to send and, when it moved, the price asked for.
    pub(super) fn band_gate(&mut self, mut cmd: ExecCmd) -> (ExecCmd, Option<Decimal>) {
        let now = now_ms();
        let moved = match &cmd {
            ExecCmd::Place {
                coin,
                is_buy,
                px,
                tif: Tif::Ioc,
                ..
            } => self
                .band_clamp(coin, *is_buy, *px, true, now)
                .map(|inside| (coin.clone(), *px, inside)),
            _ => None,
        };
        let Some((coin, asked, inside)) = moved else {
            return (cmd, None);
        };
        if let ExecCmd::Place { px, .. } = &mut cmd {
            *px = inside;
        }
        self.band.clamped += 1;
        let quiet = self
            .band
            .said_ms
            .get(&coin)
            .is_some_and(|at| now.saturating_sub(*at) < BAND_SAID_MS);
        if !quiet {
            self.band.said_ms.insert(coin.clone(), now);
            let text = format!(
                "{}: the IOC's price {} is outside Hyperliquid's price corridor ({}) - sent at {}, the furthest the exchange takes",
                self.display_name(&coin),
                px::wire(asked),
                self.band_words(&coin, true, now),
                px::wire(inside)
            );
            self.alert(AlertLevel::Info, &coin, text);
        }
        self.state_dirty = true;
        (cmd, Some(asked))
    }

    /// "80 % around mark 40.1 and oracle 40".
    fn band_words(&self, coin: &str, live: bool, now: u64) -> String {
        let (mark, oracle) = self.band_refs(coin, live, now);
        let pct = self.band_of(coin, now) * 100.0;
        let refs: Vec<String> = [("mark", mark), ("oracle", oracle)]
            .into_iter()
            .filter_map(|(name, px)| px.map(|px| format!("{name} {}", px::wire(px::from_f64(px)))))
            .collect();
        format!(
            "{} % around {}",
            (pct * 100.0).round() / 100.0,
            refs.join(" and ")
        )
    }

    /// Live: an IOC that goes to the exchange is remembered until its answer.
    pub(super) fn band_note_sent(&mut self, owner: Owner, cmd: &ExecCmd) {
        let ExecCmd::Place {
            req_id,
            tif: Tif::Ioc,
            ..
        } = cmd
        else {
            return;
        };
        if self.band.sent.len() >= BAND_SENT_MAX {
            // answers that never came
            self.band.sent.clear();
        }
        let tries = self.band.sent.get(req_id).map_or(0, |sent| sent.2);
        self.band.sent.insert(*req_id, (owner, cmd.clone(), tries));
    }

    /// What a corridor refusal of an order at `asked` teaches about the market: the limit the
    /// exchange named itself (its own number, or the oracle) is a fact; without one the desk
    /// guesses - a little inside the price that was refused.
    fn band_learn(
        &mut self,
        coin: &str,
        is_buy: bool,
        asked: Decimal,
        refusal: BandRefusal,
        now: u64,
    ) {
        let band = self.band_of(coin, now);
        let (mark, oracle) = self.band_refs(coin, false, now);
        // the reference whose corridor is the narrower one on this side
        let binding =
            [mark, oracle]
                .into_iter()
                .flatten()
                .reduce(if is_buy { f64::min } else { f64::max });
        let known = self.band.known.entry(coin.to_string()).or_default();
        match refusal {
            BandRefusal::Away(Some(pct)) if pct / 100.0 < band => {
                known.told = Some(pct / 100.0);
            }
            BandRefusal::PastOracle => known.oracle_cap_until = now + BAND_ORACLE_CAP_MS,
            // No number, or the very corridor the desk priced inside: the exchange measures from
            // a reference the desk does not have (a moment newer, or another one), or by a rule
            // it does not say. What is known is the price it refused: the desk stays a little
            // inside that distance.
            BandRefusal::Away(_) | BandRefusal::FarFromOracle => {
                let refused = binding
                    .map(|reference| (to_f64(asked) - reference).abs() / reference)
                    .filter(|away| away.is_finite() && *away > 0.0)
                    .unwrap_or(band);
                known.guess = Some((refused.min(band) * BAND_GUESS_STEP, now));
            }
        }
    }

    /// The exchange refused an IOC for its price: the corridor is narrower than the desk knew
    /// (or measured from a newer reference). The desk narrows its own and sends the same order
    /// again at once, inside it - before the order's owner hears of a failure, so a close does
    /// not stop on the refusal. `BAND_RESENDS` times at most; after that the refusal is the
    /// owner's. Answers whether the order went again.
    pub(super) fn band_resend(&mut self, done: &ExecDone, now: u64) -> bool {
        let Some((owner, cmd, tries)) = self.band.sent.remove(&done.req_id) else {
            return false;
        };
        let ExecResult::Rejected { message, .. } = &done.result else {
            return false;
        };
        let Some(refusal) = band_refusal(message) else {
            return false;
        };
        let ExecCmd::Place {
            coin, is_buy, px, ..
        } = &cmd
        else {
            return false;
        };
        let (coin, is_buy, asked) = (coin.clone(), *is_buy, *px);
        self.band_learn(&coin, is_buy, asked, refusal, now);
        self.state_dirty = true;
        let name = self.display_name(&coin);
        let inside = self.band_clamp(&coin, is_buy, asked, false, now);
        let (Some(inside), true) = (inside, tries < BAND_RESENDS) else {
            let why = if tries >= BAND_RESENDS {
                format!("after {BAND_RESENDS} narrower tries")
            } else {
                "and no narrower price could still fill".to_string()
            };
            self.alert(
                AlertLevel::Critical,
                &coin,
                format!("{name}: Hyperliquid still refuses the IOC's price {} for its price corridor {why} ({message}) - if this was a close, the position is STILL OPEN", px::wire(asked)),
            );
            return false;
        };
        let mut again = cmd;
        if let ExecCmd::Place { px, .. } = &mut again {
            *px = inside;
        }
        self.band.resent += 1;
        self.band
            .sent
            .insert(done.req_id, (owner, again.clone(), tries + 1));
        self.alert(
            AlertLevel::Info,
            &coin,
            format!(
                "{name}: Hyperliquid refused the IOC's price {} for its price corridor ({message}) - sent again at {} ({})",
                px::wire(asked),
                px::wire(inside),
                self.band_words(&coin, false, now)
            ),
        );
        self.exec(owner, again);
        true
    }

    /// `state.price_corridor`: the corridor the desk prices every IOC inside, what it had to
    /// narrow, and how often it acted.
    pub(super) fn band_view(&self, now: u64) -> Value {
        let narrowed: Vec<Value> = self
            .band
            .known
            .iter()
            .filter(|(coin, known)| {
                self.band_of(coin, now) < EXCHANGE_BAND || now < known.oracle_cap_until
            })
            .map(|(coin, known)| {
                json!({
                    "coin": coin,
                    "band_pct": self.band_of(coin, now) * 100.0,
                    "at_oracle": now < known.oracle_cap_until,
                })
            })
            .collect();
        json!({
            "band_pct": EXCHANGE_BAND * 100.0,
            "drift_pct": BAND_DRIFT * 100.0,
            "clamped": self.band.clamped,
            "resent": self.band.resent,
            "narrowed": narrowed,
        })
    }

    /// `state.stuck_exits`.
    pub(super) fn stuck_exits_view(&self, _now: u64) -> Value {
        let rows: Vec<Value> = self
            .stuck
            .exits
            .values()
            .map(|exit| {
                let position = self.held_now(&exit.coin);
                json!({
                    "coin": exit.coin,
                    "what": exit.what,
                    "id": exit.id,
                    "since_ms": exit.since_ms,
                    "szi": px::wire(position),
                    "why": exit.why,
                    "auto": exit.auto,
                    "text": self.shown(self.stuck_text(exit, position)),
                })
            })
            .collect();
        json!(rows)
    }

    /// The v1.2.0 fields of the state (the macro of `push_state` is at its recursion limit).
    pub(super) fn state_v120(&self, message: &mut Value, now: u64) {
        message["shield"] = serde_json::to_value(self.shield_view(now)).unwrap_or(Value::Null);
        message["rtt"] = self.rtt.view(now);
        message["exec_log_total"] = json!(self.exec_log.len());
        message["stuck_exits"] = self.stuck_exits_view(now);
        message["price_corridor"] = self.band_view(now);
        message["rest_polls"] = self.poll_view(now);
        if let Some(positions) = message["positions"].as_array_mut() {
            for position in positions {
                let be = position["coin"]
                    .as_str()
                    .map(|coin| self.position_be(coin))
                    .unwrap_or(Value::Null);
                position["be"] = be;
            }
        }
    }

    /// `positions[].be`: where BE would put the stop now, how far beyond the entry that is, and
    /// whether it can be set - the numbers of the stop itself ([`Core::breakeven_preview`]), so
    /// the button's tooltip can never show another level than the click sets.
    pub(super) fn position_be(&self, coin: &str) -> Value {
        match self.breakeven_preview(coin) {
            Ok(view) => json!({
                "stop_px": view["stop_px"].as_f64().filter(|px| *px > 0.0),
                "buffer_bps": view["buffer_bps"].as_f64().unwrap_or(0.0),
                "ok": view["ok"] == true,
                "problem": view["problem"],
            }),
            Err(problem) => json!({
                "stop_px": Value::Null,
                "buffer_bps": 0.0,
                "ok": false,
                "problem": problem,
            }),
        }
    }

    /// `GET /api/exec-log?limit=`: the newest rows first, as many as the desk keeps at most.
    pub(super) fn exec_log_view(&self, limit: usize) -> Value {
        let limit = limit.clamp(1, MAX_EXEC_LOG);
        json!({
            "rows": self.exec_log.iter().rev().take(limit).collect::<Vec<_>>(),
            "total": self.exec_log.len(),
        })
    }
}

// ---- 1.4: what the desk asks the exchange over REST, and how often ----
//
// Hyperliquid allows an address 1200 of weight a minute. Up to v1.1.4 the desk spent most of it
// before a person had done anything: the whole account every 5 s (11 dexes x 2, the address budget
// 20, the spot wallet 2: 528 a minute), the role and approvals every minute (two `userRole` reads
// at 60, two more at 20: 160), the open orders of every dex every minute while anything worked
// (11 x 20 + the fills: 240) - close to 1000 a minute, and a CANCEL ALL or FLATTEN ALL added 264
// for every look of its sweep. The meter was right; the spending was the fault. Now a dex is read
// often only while the account has something on it.

/// The dexes this account has nothing on are read with every snapshot only this often - and at
/// once whenever the desk has to know everything (the start, a reconnect, CANCEL ALL / FLATTEN
/// ALL, a change of the account's mode).
pub(super) const ACCOUNT_FULL_EVERY_MS: u64 = 30_000;
/// The address budget (`userRateLimit`, weight 20) is asked for this often while it has room;
/// the rate guard counts its own requests in between.
pub(super) const RATE_READ_EVERY_MS: u64 = 60_000;
/// In a minute the other reads have nearly filled it waits, and no longer than this.
pub(super) const RATE_READ_AT_LEAST_MS: u64 = 300_000;
/// A read of the budget that is not answered for this long is taken for lost.
pub(super) const RATE_LOST_MS: u64 = 75_000;
/// The whole account is read this often however crowded the minute: a dex at rest would grow old in the balance.
const ACCOUNT_FULL_AT_LEAST_MS: u64 = 300_000;
/// Until the budget is known it is asked for again this long after the last request for it.
pub(super) const RATE_FIRST_RETRY_MS: u64 = 5_000;
/// Reads that can wait do so while the REST weight this process sent to the exchange's host in
/// the last minute, with theirs, would pass this: two thirds of the IP address's 1200. The last
/// third is for what cannot wait - orders, the kill switch and its checks, the account. Held back
/// under it: at a start, the open orders of the dexes the desk does not work on (220 of weight on
/// mainnet's eleven dexes); the linked perps' funding history; the metadata refresh of every ten
/// minutes (220); the fee tier's numbers.
pub(super) const IP_SOFT_CEILING: u32 = 800;
/// The start's read of the open orders of every dex goes at once while, with it, the minute stays
/// at or under this, the part of it that they are read in (`READ_SHARE_PCT` of 1200): a
/// start on its own mostly does - on mainnet's eleven dexes it stands near 770 once this read is out -
/// and a start seconds after another one (the LIVE lock opened right after KERF was started) does not.
/// At 900, above that part, the read was sent whole and its last dexes waited for the minute to end:
/// for 55 s the desk knew no order at all (LIVE, 25.12).
pub(super) const START_RESYNC_CEILING: u32 = 754;
/// A dex of the start's read that has to wait longer than this for room in the minute is left for later: what is read
/// by then is shown at once.
pub(super) const START_ORDERS_WAIT_MS: u64 = 1_000;
/// A periodic re-sync reads the open orders of every dex only this often; in between, those of
/// the dexes the desk works on.
pub(super) const RESYNC_FULL_EVERY_MS: u64 = 600_000;
/// The account's role, its agent's approval and its builder fee do not change on their own: with
/// all three in order they are asked for again this often (and at once when an order is refused
/// for one of them).
pub(super) const ONBOARDING_SETTLED_EVERY_MS: u64 = 300_000;
/// A dex is read with every snapshot for this long after the last fill seen on it and the last
/// order this desk sent to it.
const HOT_AFTER_FILL_MS: u64 = 600_000;
/// For how long a whole read of the open orders stands for the dexes the desk lists nothing on,
/// while the order stream has been up since ([`Core::orders_known_ms`]).
pub(super) const ORDERS_KNOWN_MS: u64 = 60_000;

/// A read of the start's first look, given up after a while when `hurry` is on: what was read before it is waited for.
pub(super) async fn in_time<T>(
    hurry: bool,
    read: impl std::future::Future<Output = hl_core::Result<T>>,
) -> hl_core::Result<T> {
    if !hurry {
        return read.await;
    }
    match tokio::time::timeout(Duration::from_secs(5), read).await {
        Ok(answer) => answer,
        Err(_) => Err(hl_core::Error::Http("no answer in time".into())),
    }
}

#[derive(Default)]
pub(super) struct PollDesk {
    /// when every dex of the account was last asked for (0: never)
    full_account_ms: u64,
    /// the next snapshot reads every dex, whatever its turn
    pub(super) full_account_wanted: bool,
    /// the last state read of each dex and the request it came from: what a snapshot of the hot
    /// dexes adds the balance up with
    dex_states: HashMap<String, (u64, Value)>,
    rate_asked_ms: u64,
    /// the read of the address budget that is on its way
    pub(super) rate_flying_ms: Option<u64>,
    /// when the open orders of every dex were last read whole (the request's time; 0: never)
    orders_full_ms: u64,
    /// when a re-sync last asked for the open orders of every dex
    full_resync_ms: u64,
    /// the re-sync queued behind the one on its way reads every dex
    pub(super) resync_wanted_full: bool,
    /// the start read the open orders of the dexes the desk works on only (the minute was heavy):
    /// those of every dex are read as soon as the meter has room
    pub(super) full_resync_owed: bool,
    /// the dexes whose open orders this session has read, and when they were asked for, until it has those of every dex
    first_orders: HashMap<String, u64>,
    /// the next re-sync asks for the dexes not read yet only
    pub(super) unread_only: bool,
    /// the first look at the open orders did not wait for the fills since the start: they are read once there is room
    first_fills_owed: bool,
    /// the page was told which dexes the start left for later
    late_dexs_told: bool,
    first_fills_failed: u32,
    /// answers in a row that brought no further dex of them
    first_orders_failed: u32,
    /// when the account was last asked for with its spot wallet and every hot dex, not for a fill alone
    wide_look_ms: u64,
    /// looks in a row that were asked for what a fill changed and is not read yet
    unseen_looks: u32,
    /// the last spot fill whose balance is not read yet
    pub(super) spot_unseen_ms: Option<u64>,
    /// dexes a fill of this account was seen on or an order of this desk was sent to, and when
    touched: HashMap<String, u64>,
    /// this session: snapshots of every dex / of the hot dexes, re-syncs of every dex / of the
    /// working dexes, looks of the kill switch at every dex / at some
    counts: [u64; 6],
}

impl PollDesk {
    pub(super) fn touch(&mut self, dex: &str, now: u64) {
        match self.touched.get_mut(dex) {
            Some(at) => *at = now,
            None => {
                self.touched.insert(dex.to_string(), now);
            }
        }
    }

    /// Whether the open orders of every dex were read in this session.
    pub(super) fn every_dex_read(&self) -> bool {
        self.orders_full_ms != 0
    }

    /// Whether the open orders of some dexes were read in this session, and those of the others are owed.
    pub(super) fn some_dexs_read(&self) -> bool {
        !self.every_dex_read() && !self.first_orders.is_empty()
    }

    pub(super) fn orders_read_on(&self, dex: &str) -> bool {
        self.first_orders.contains_key(dex)
    }

    /// The open orders of every dex were read, asked for at `requested_ms`.
    pub(super) fn orders_read_whole(&mut self, requested_ms: u64) {
        self.orders_full_ms = self.orders_full_ms.max(requested_ms);
    }
}

impl Core {
    /// The dexes read with every account snapshot: the validator dex (its answer carries the
    /// account's equity, and spot orders are listed with it) and every dex the desk works on, has
    /// an order or a position on, watches with a guard, shows on the chart, sent an order to or
    /// saw a fill of in the last ten minutes. Whatever else this account does reaches the desk on
    /// the order and fill streams first - and makes its dex one of these.
    pub(super) fn hot_dexs(&self, now: u64) -> HashSet<String> {
        let mut hot: HashSet<String> = HashSet::from([String::new()]);
        let coins = self
            .followed_markets()
            .into_iter()
            .chain(self.brackets.values().map(|b| b.coin().to_string()))
            .chain(self.icebergs.values().map(|i| i.coin().to_string()))
            .chain(self.live_positions.iter().map(|p| p.coin.clone()))
            .chain(self.live_orders.values().map(|o| o.coin.clone()))
            .chain(self.placing.values().map(|o| o.coin.clone()))
            .chain(self.guard.watched());
        for coin in coins {
            hot.insert(hip3::split_coin(&coin).0.to_string());
        }
        hot.extend(
            self.poll
                .touched
                .iter()
                .filter(|(_, at)| now.saturating_sub(**at) < HOT_AFTER_FILL_MS)
                .map(|(dex, _)| dex.clone()),
        );
        hot
    }

    /// A LIVE desk in a minute the other reads have nearly filled: what can wait does, the room is for its positions.
    pub(super) fn live_minute_crowded(&self, now: u64) -> bool {
        self.exec_mode == ExecMode::Live
            && hl_core::client::ip_weight::crowded(&self.client.host_key(), now)
    }

    /// How long after one look at the account the next is due (a fill asks at once, whatever this says): the fuller the
    /// minute, the longer, but not for what a FLATTEN ALL left, nor before the positions of every dex are read once. A
    /// start on many dexes crowds the minute by itself, and the desk is not ready until they are. Once only
    /// the room of the positions is left, the looks by the clock leave it to those a fill asks for: two desks that looked
    /// every ten seconds used it up, and a stop took the size of a new fill 30 s later (25.12).
    pub(super) fn account_every_ms(&self, now: u64) -> u64 {
        use hl_core::client::ip_weight::{cap, LOOK_SHARE_PCT, READ_SHARE_PCT};
        let spare = self.live_minute_crowded(now)
            && !self.account_read_urgent()
            && self.dexs_never_read().is_empty();
        let past = |share: u32| self.client.ip_weight().0 >= cap() * share / 100;
        let every = ACCOUNT_EVERY_MS
            * match spare {
                false => 1,
                true if past(LOOK_SHARE_PCT) => 12,
                true if past(READ_SHARE_PCT) => 6,
                true => 2,
            };
        // the look a fill asked for failed, or the answer is from before that fill: again after 1 s, 2 s, ... 10 s
        match self.look_awaited() {
            true => every.min((SECOND_MS << self.poll.unseen_looks.min(4)).min(10 * SECOND_MS)),
            false => every,
        }
    }

    /// The dexes with a fill that the last state read of them does not hold yet, by the exchange's own clock.
    fn dexs_behind_fills(&self) -> HashSet<String> {
        let behind = |(coin, fill): (&String, &u64)| {
            let dex = hip3::split_coin(coin).0;
            let (_, state) = self.poll.dex_states.get(dex)?;
            (state["time"].as_u64()? <= *fill).then(|| dex.to_string())
        };
        self.fill_exchange_ms.iter().filter_map(behind).collect()
    }

    /// Whether something waits for an answer about the account: a fill it does not show yet, a stop that was refused, the
    /// close of a guard.
    fn look_awaited(&self) -> bool {
        self.poll.spot_unseen_ms.is_some()
            || !self.stop_checks.is_empty()
            || !self.guard_close_checks.is_empty()
            || !self.dexs_behind_fills().is_empty()
    }

    /// In a crowded minute a look for a fill reads the dex of that fill alone (2 of weight, not 6 or 24): a stop takes its
    /// size from it. When the last look at the spot wallet and the other dexes is 30 s old, a look for a fill reads them too;
    /// without fills they wait for the clock, a minute in the fullest one, and so does the balance on the page.
    fn look_for_a_fill(&self, now: u64) -> Option<HashSet<String>> {
        let dexs = self.dexs_behind_fills();
        let alone = self.live_minute_crowded(now)
            && !dexs.is_empty()
            && !self.account_read_urgent()
            && self.poll.spot_unseen_ms.is_none()
            && self.stop_checks.is_empty()
            && self.guard_close_checks.is_empty()
            && !self.copy_book.awaits_a_look()
            && now.saturating_sub(self.poll.wide_look_ms) < ACCOUNT_FULL_EVERY_MS;
        alone.then_some(dexs)
    }

    /// Whether a read of the whole account goes at once: always, but for a LIVE desk in a crowded minute without the room.
    pub(super) fn whole_account_fits(&self, now: u64) -> bool {
        let weight = 2 * (self.account_dexs().len() as u32 + 1);
        !self.live_minute_crowded(now)
            || self.account_read_urgent()
            || now.saturating_sub(self.poll.full_account_ms) >= ACCOUNT_FULL_AT_LEAST_MS
            || hl_core::client::ip_weight::fits(&self.client.host_key(), weight, now)
    }

    /// What an account snapshot asks: the dexes to read; for a snapshot of the hot dexes, the last
    /// state of every dex it leaves out (the balance adds every dex up); and whether it reads the
    /// whole account, and whether it reads the spot wallet. A dex that was never read is read now, whatever was asked.
    pub(super) fn account_scope(
        &mut self,
        full: bool,
        now: u64,
    ) -> (Vec<String>, Vec<(String, Value)>, bool, bool) {
        let all = self.account_dexs();
        self.poll.unseen_looks = match self.look_awaited() {
            true => self.poll.unseen_looks + 1,
            false => 0,
        };
        // in a crowded minute the dexes with nothing of this account wait longer for their turn
        let every = ACCOUNT_FULL_EVERY_MS * if self.live_minute_crowded(now) { 4 } else { 1 };
        let wanted = full
            || self.poll.full_account_wanted
            // until it has the whole account once: read whole for as long as it held, it used up the room of the positions
            || (self.watchdog.hold.is_some_and(|hold| !hold.account_ok) && !self.account_read_urgent())
            || now.saturating_sub(self.poll.full_account_ms) >= every;
        // one that has no room now would keep the look at the positions waiting behind it: it goes when there is
        let full = wanted && self.whole_account_fits(now);
        let alone = self.look_for_a_fill(now).filter(|_| !full);
        let spot = alone.is_none();
        let hot = match alone {
            Some(dexs) => dexs,
            None if full => HashSet::new(),
            None => self.hot_dexs(now),
        };
        if spot {
            self.poll.wide_look_ms = now;
        }
        let (mut ask, mut cold) = (Vec::new(), Vec::new());
        for dex in all {
            match self.poll.dex_states.get(&dex) {
                Some((_, state)) if !full && !hot.contains(&dex) => {
                    cold.push((dex, state.clone()));
                }
                _ => ask.push(dex),
            }
        }
        let full = cold.is_empty();
        if full {
            self.poll.full_account_ms = now;
            self.poll.full_account_wanted = false;
            self.poll.counts[0] += 1;
        } else {
            self.poll.full_account_wanted = wanted;
            self.poll.counts[1] += 1;
        }
        (ask, cold, full, spot)
    }

    /// Whether this snapshot asks for the address budget too: until it is known, once a minute
    /// while it has room, and with every snapshot while it is low or the exchange pushes back
    /// (the desk resumes on the answer that shows room again).
    pub(super) fn rate_read_due(&mut self, now: u64) -> bool {
        let asked_ago = now.saturating_sub(self.poll.rate_asked_ms);
        // one on its way is not joined by another: it may wait for room for most of a minute
        let flying = self.poll.rate_flying_ms;
        if flying.is_some_and(|at| now.saturating_sub(at) < RATE_LOST_MS) {
            return false;
        }
        // not known yet: asked with the first snapshot, and again only once that answer is
        // overdue (the snapshots of a start come within a second of each other, and each of
        // them used to ask: 20 of weight a time)
        let due = (self.rate_cap.is_none() && asked_ago >= RATE_FIRST_RETRY_MS)
            || !self.limiter.has_headroom(now)
            || (asked_ago >= RATE_READ_EVERY_MS && !self.live_minute_crowded(now))
            // another program on this address spends too, and a desk with bots can be crowded for hours
            || asked_ago >= RATE_READ_AT_LEAST_MS;
        if due {
            self.poll.rate_asked_ms = now;
        }
        due
    }

    /// An account snapshot came back: its states are kept for the snapshots that leave their dex
    /// out, and a read of the whole account that failed somewhere is asked again with the next.
    pub(super) fn account_read_noted(&mut self, update: &mut AccountUpdate) {
        let seq = update.seq;
        for (dex, state) in std::mem::take(&mut update.states) {
            if self
                .poll
                .dex_states
                .get(&dex)
                .is_none_or(|(at, _)| *at < seq)
            {
                self.poll.dex_states.insert(dex, (seq, state));
            }
        }
        if update.full && !update.complete {
            self.poll.full_account_wanted = true;
        }
        // (the spot wallet carries no time of the exchange's: a look asked for two seconds after the fill has it)
        let seen = |fill: u64| update.complete && update.requested_ms >= fill + 2 * SECOND_MS;
        self.poll.spot_unseen_ms = self.poll.spot_unseen_ms.filter(|fill| !seen(*fill));
        if !self.look_awaited() {
            self.poll.unseen_looks = 0;
        }
    }

    /// The account's role is known, its agent is approved and the builder fee it needs is
    /// authorized: nothing is left that a person waits to see change.
    pub(super) fn onboarding_settled(&self) -> bool {
        let agent_ok = self.agent.is_none() || self.agent_approved == Some(true);
        let fee_ok = !self.builder.is_active()
            || self.builder.address.is_none()
            || self
                .approved_tenths
                .is_some_and(|tenths| tenths >= u64::from(self.builder.max_tenths_bps()));
        self.account_role != AccountRole::Unknown && agent_ok && fee_ok
    }

    /// The markets an engine's orders are on.
    pub(super) fn owner_coins(&self, owner: Owner) -> Vec<String> {
        match owner {
            Owner::Chase(id) => self.chases.get(&id).map(|c| vec![c.coin().to_string()]),
            Owner::Pair(id) => self
                .pairs
                .get(&id)
                .map(|p| p.coins().map(String::from).to_vec()),
            Owner::Ladder(id) => self.ladders.get(&id).map(|l| vec![l.coin().to_string()]),
            Owner::Bracket(id) => self.brackets.get(&id).map(|b| vec![b.coin().to_string()]),
            Owner::Iceberg(id) => self.icebergs.get(&id).map(|i| vec![i.coin().to_string()]),
            Owner::Router(_) | Owner::Twap(_) => self.task_ref(owner).map(|task| {
                task.venues()
                    .into_iter()
                    .map(|(_, coin)| coin.to_string())
                    .collect()
            }),
            Owner::Entry(id) => self
                .entries
                .map
                .get(&id)
                .map(|e| vec![e.coin().to_string()]),
            _ => None,
        }
        .unwrap_or_default()
    }

    /// Whether every market of this engine is on a dex of `read`. An owner whose markets the desk
    /// cannot name is on none: a re-sync of some dexes judges nothing of it.
    pub(super) fn owner_on(&self, owner: Owner, read: &HashSet<String>) -> bool {
        let coins = self.owner_coins(owner);
        !coins.is_empty()
            && coins
                .iter()
                .all(|coin| read.contains(hip3::split_coin(coin).0))
    }

    /// The dexes a re-sync asks for their open orders, and - when they are not all of them - the
    /// same as the set its answer is read with. Every dex: when asked so, while a gap of the
    /// stream is open or the watchdog holds, and once in ten minutes. Otherwise the hot dexes and
    /// those of every engine that still lists a resting order, whatever its state.
    pub(super) fn resync_scope(
        &mut self,
        full: bool,
        now: u64,
    ) -> (Vec<String>, Option<HashSet<String>>) {
        let all = self.account_dexs();
        let full = full
            || self.gap_started_ms.is_some()
            || self.watchdog.hold.is_some()
            || now.saturating_sub(self.poll.full_resync_ms) >= RESYNC_FULL_EVERY_MS;
        if !full {
            let mut working = self.hot_dexs(now);
            for (owner, _) in self.engines_resting() {
                for coin in self.owner_coins(owner) {
                    working.insert(hip3::split_coin(&coin).0.to_string());
                }
            }
            let dexs: Vec<String> = all
                .iter()
                .filter(|dex| working.contains(*dex))
                .cloned()
                .collect();
            if dexs.len() < all.len() {
                self.poll.counts[3] += 1;
                let scope = dexs.iter().cloned().collect();
                return (dexs, Some(scope));
            }
        }
        self.poll.full_resync_ms = now;
        self.poll.full_resync_owed = false;
        self.poll.counts[2] += 1;
        (all, None)
    }

    /// Whether a read of `cost` that can wait may go now ([`IP_SOFT_CEILING`]).
    pub(super) fn ip_room_for(&self, cost: u32) -> bool {
        self.client.ip_weight().0.saturating_add(cost) <= IP_SOFT_CEILING
    }

    /// Whether the start's read of every dex may go now ([`START_RESYNC_CEILING`]).
    fn start_resync_room(&self) -> bool {
        self.client
            .ip_weight()
            .0
            .saturating_add(self.full_resync_cost())
            <= START_RESYNC_CEILING
    }

    /// What a re-sync of every dex costs: `frontendOpenOrders` of each (20); the page of fills waits for room to spare.
    fn full_resync_cost(&self) -> u32 {
        20 * self.account_dexs().len() as u32
    }

    /// The start's re-sync: the open orders of every dex and the recent fills, before anything
    /// else. When the minute is already heavy - the core before this one came up seconds ago:
    /// the LIVE lock was opened right after the desk started - the dexes the desk works on are
    /// read now and every dex as soon as the meter has room. Nothing of this desk rests on the
    /// others yet, and the kill switch reads every dex itself, whatever the meter says.
    pub(super) fn resync_at_start(&mut self) {
        if self.exec_mode != ExecMode::Live || self.offline || self.start_resync_room() {
            self.request_resync("start");
            return;
        }
        tracing::info!(
            "the minute is heavy ({} of {} of REST weight): the open orders of the dexes this desk works on are read now, those of every dex once the meter has room",
            self.client.ip_weight().0,
            self.client.ip_weight().1
        );
        self.poll.full_resync_owed = true;
        // the read of every dex is owed, not ten minutes overdue: the clock of the periodic
        // whole read starts here, and `orders_full_ms` (what was really read whole) stays unset
        self.poll.full_resync_ms = now_ms();
        self.request_resync_working("start");
    }

    /// Once a second: the dexes the start left for later, as many as the meter has room for (two and a page of fills at
    /// least); one a position turned up on goes before that, for its stop rests there.
    pub(super) fn owed_resync_tick(&mut self) {
        self.tell_late_dexs();
        // (a dex that never answers is asked once a minute in the end)
        let pause = SECOND_MS << self.poll.first_orders_failed.min(6);
        let since = now_ms().saturating_sub(self.last_resync_check_ms);
        if self.resync_inflight || since < pause {
            return;
        }
        let used = self.client.ip_weight().0;
        let room = used.saturating_add(60) <= START_RESYNC_CEILING;
        if !self.poll.full_resync_owed {
            let pause = (5 * SECOND_MS) << self.poll.first_fills_failed.min(4);
            if self.poll.first_fills_owed && room && since >= pause {
                self.request_resync_working("the fills left for later at the start");
            }
        } else if room {
            self.request_resync("the dexes left for later at the start");
        } else if !self.held_dexs_without_orders().is_empty() {
            self.poll.unread_only = true;
            self.request_resync_working("a position on a dex left for later at the start");
        }
    }

    /// Three seconds after a start the page says, once, on which dexes it does not know the open orders yet.
    fn tell_late_dexs(&mut self) {
        let early = now_ms().saturating_sub(self.started_ms) < 3 * SECOND_MS;
        if early || self.poll.late_dexs_told || !self.poll.full_resync_owed {
            return;
        }
        self.poll.late_dexs_told = true;
        let mut names = self.account_dexs();
        names.retain(|dex| !self.poll.orders_read_on(dex));
        for main in names.iter_mut().filter(|dex| dex.is_empty()) {
            *main = "Hyperliquid's own perps".to_string();
        }
        if names.is_empty() {
            return;
        }
        let text = format!(
            "KERF is still reading your open orders on {}: up to a minute. An order resting there is not listed yet.",
            names.join(", ")
        );
        self.alert(AlertLevel::Info, "", text);
    }

    /// An answer for some of the dexes (`requested_ms`: when it was asked for; none: it failed), while this session has
    /// not read the open orders of every dex: those of the others are owed.
    pub(super) fn first_orders_read(&mut self, read: &HashSet<String>, requested_ms: u64) {
        if self.poll.every_dex_read() {
            return;
        }
        let had = self.poll.first_orders.len();
        for dex in read {
            self.poll.first_orders.insert(dex.clone(), requested_ms);
        }
        self.poll.first_orders_failed = match self.poll.first_orders.len() > had {
            true => 0,
            false => self.poll.first_orders_failed + 1,
        };
        let all = self.account_dexs();
        let owed = all.iter().filter(|dex| !self.poll.orders_read_on(dex));
        let owed = owed.count() as u32;
        // (what can wait lets them go first, for a minute and a half)
        let until = self.started_ms + 90_000;
        hl_core::client::ip_weight::owe(&self.client.host_key(), 20 * owed, until);
        self.poll.full_resync_owed = owed > 0;
        if !self.poll.full_resync_owed {
            // as old as the oldest of them
            let oldest = self.poll.first_orders.values().min().copied();
            self.poll.orders_read_whole(oldest.unwrap_or(requested_ms));
            self.startup_check_of_the_rest();
        }
    }

    /// The open orders of every dex are read at once (after a gap): nothing of the start's is owed any more.
    pub(super) fn first_orders_paid(&mut self) {
        self.poll.full_resync_owed = false;
        hl_core::client::ip_weight::owe(&self.client.host_key(), 0, 0);
    }

    /// The page of fills of the start came, or it is owed: asked again after 5 s, 10 s, ... while there is room.
    pub(super) fn first_fills_read(&mut self, came: bool, orders: bool) {
        if came {
            self.poll.first_fills_owed = false;
        } else if orders && self.poll.first_fills_owed {
            self.poll.first_fills_failed += 1;
        } else if orders && !self.poll.every_dex_read() {
            self.poll.first_fills_owed = true;
        }
    }

    /// Whether a LIVE desk that has just started has left the open orders of some dexes for later: what can wait lets
    /// them go first, for a minute and a half.
    pub(super) fn first_orders_awaited(&self, now: u64) -> bool {
        self.exec_mode == ExecMode::Live
            && !self.offline
            && self.poll.some_dexs_read()
            && now.saturating_sub(self.started_ms) < 90_000
    }

    /// The main dex and those with a position of this account whose open orders this session has not read yet.
    pub(super) fn held_dexs_without_orders(&self) -> Vec<String> {
        if self.poll.every_dex_read() {
            return Vec::new();
        }
        let mut dexs: Vec<String> = self
            .live_positions
            .iter()
            .map(|p| hip3::split_coin(&p.coin).0.to_string())
            .chain([String::new()])
            .filter(|dex| !self.poll.orders_read_on(dex))
            .collect();
        dexs.sort_unstable();
        dexs.dedup();
        dexs
    }

    /// How long ago the open orders of every dex were read whole, while that read still stands
    /// for the dexes the desk lists nothing on: it is less than a minute old, and the order stream
    /// has been up without a gap since before it was asked for - an order placed on such a dex
    /// since then would have been seen arriving, and its dex would be a hot one.
    pub(super) fn orders_known_ms(&self, now: u64) -> Option<u64> {
        let read = self.poll.orders_full_ms;
        let age = now.saturating_sub(read);
        (read != 0
            && age < ORDERS_KNOWN_MS
            && self.ws_connected
            && self.connected_ms <= read
            && self.gap_started_ms.is_none()
            && self.watchdog.hold.is_none())
        .then_some(age)
    }

    /// The dexes a look of the kill switch reads, whether that is every dex, and - for a first
    /// look that is not - what the verdict's line says of the rest. A later look of a sweep reads
    /// where the look before it found something left. The first look reads every dex (220 of
    /// weight on mainnet's eleven), unless every dex was read within the last minute and the
    /// order stream has been up since: then the dexes this account has anything on, or had when
    /// the button was pressed (`pressed_on`).
    pub(super) fn sweep_scope(
        &mut self,
        todo: Option<Vec<String>>,
        pressed_on: &HashSet<String>,
        now: u64,
    ) -> (Vec<String>, bool, Option<String>) {
        let all = self.account_dexs();
        if let Some(todo) = todo {
            let dexs: Vec<String> = all
                .iter()
                .filter(|dex| todo.contains(dex))
                .cloned()
                .collect();
            if !dexs.is_empty() && dexs.len() < all.len() {
                self.poll.counts[5] += 1;
                return (dexs, false, None);
            }
            // something left on every dex, or on one the desk no longer lists: all of them again
            self.poll.counts[4] += 1;
            return (all, true, None);
        }
        if let Some(age) = self.orders_known_ms(now) {
            // what the account has something on now, and had when the button was pressed: the
            // orders the press canceled are checked where they were
            let mut hot = self.hot_dexs(now);
            hot.extend(pressed_on.iter().cloned());
            let dexs: Vec<String> = all
                .iter()
                .filter(|dex| hot.contains(*dex))
                .cloned()
                .collect();
            if dexs.len() < all.len() {
                self.poll.counts[5] += 1;
                let reach = format!(
                    "{} of {} dexes asked: the others were read {} s ago and the order stream has been up since",
                    dexs.len(),
                    all.len(),
                    age / 1_000
                );
                return (dexs, false, Some(reach));
            }
        }
        self.poll.counts[4] += 1;
        (all, true, None)
    }

    /// `state.rest_polls`: what the desk reads often and what in turns, for the page's rate card
    /// and a bug report.
    pub(super) fn poll_view(&self, now: u64) -> Value {
        let mut hot: Vec<String> = self.hot_dexs(now).into_iter().collect();
        hot.sort();
        let [account_full, account_hot, resync_full, resync_working, sweep_full, sweep_some] =
            self.poll.counts;
        json!({
            "dexs": self.account_dexs().len(),
            "hot_dexs": hot,
            "account_full_every_ms": ACCOUNT_FULL_EVERY_MS,
            "account_reads": { "full": account_full, "hot": account_hot },
            "resyncs": { "full": resync_full, "working": resync_working },
            "sweep_looks": { "full": sweep_full, "scoped": sweep_some },
            "orders_known_s": self.orders_known_ms(now).map(|ms| ms / 1_000),
            "onboarding_settled": self.onboarding_settled(),
        })
    }
}
