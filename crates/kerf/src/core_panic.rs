// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The kill switch's barrier and its check against the exchange, and the watchdog of a market data
//! connection that stays open and says nothing.
//!
//! * The panic epoch. CANCEL ALL, FLATTEN ALL and an Anti-Snipe action each start a new epoch (a
//!   counter that only grows, shared with the API layer). Whatever was decided in an older epoch and
//!   has not reached the exchange yet is dropped where orders are sent:
//!   - a command of an engine that existed when CANCEL ALL or FLATTEN ALL was pressed, if it could
//!     add exposure (cancels, reduce-only orders, a pair's hedge and a pair's close always pass);
//!   - a request of the automation API, a script or the copier that was stamped with an older epoch
//!     when it was admitted (`ApiRequest::Stamped`): a bot's intent, or a copied order, that was on
//!     its way while the switch was pressed never opens what the switch just took off. What only
//!     reduces risk passes, and a copied order keeps the part that closes.
//!
//!   CANCEL ALL and FLATTEN ALL also put the automation API on PAUSE BOTS: a bot that sends its next
//!   intent a moment later is refused until the person presses RESUME BOTS.
//! * The sweep. A cancel can lose a race the desk cannot see (an order modified or placed in the
//!   same instant). So after CANCEL ALL or FLATTEN ALL the desk asks the exchange itself - the open
//!   orders over REST, with a fresh account snapshot beside it - and cancels again whatever the
//!   switch should have removed, until an answer shows nothing left. Exchange stops and take-profits
//!   stay, as they do in CANCEL ALL. The outcome is in the log and in `state.panic`.
//! * The watchdog (`STALE_FEED`). A socket can stay connected and stop delivering. The engines are
//!   already held when the trading socket has been silent for five seconds; here the connection is
//!   dropped and opened again at that moment instead of waiting for the transport's own timeout,
//!   and in live mode the engines stay held until the open orders and the account have been read
//!   over REST after the reconnect.
//!
//!   It has two contours. The transport one: no frame at all, not even the protocol's pong. And
//!   the beacon ([`Beacon`]): the trading socket also carries the best bid / offer of BTC
//!   (`bbo`), which on a live exchange speaks several times a second whatever the followed
//!   markets do (mainnet: about 11 frames of 145 bytes a second, the longest gap under a second).
//!   A connection whose pongs come back while that stream has stopped is the exchange's fan-out
//!   stalled behind a healthy socket - a quiet pair cannot explain it - and it is treated the same
//!   way: `STALE_FEED`, the sockets opened again, orders and account re-read over REST.
//!
//!   The beacon used to be `allMids`. That stream sends every mid of the exchange in one frame
//!   of about 26 KB: parsed on the one connection that also carries `orderUpdates` and
//!   `userFills`, it stood in front of them (head-of-line), and on mainnet it pauses for more
//!   than ten seconds by itself. BTC's `bbo` is a few hundred bytes a second and never rests.

use super::*;
use std::sync::atomic::Ordering as AtomicOrdering;

/// The refusal of a request or a command an older epoch decided.
pub(crate) const PANIC_BARRIER: &str = "panic_barrier";
/// The reason the stale-data guard gives while the watchdog holds the engines.
pub(super) const STALE_FEED: &str = "STALE_FEED";

/// The first look at the exchange: this long after the exchange answered the last cancel of the
/// press (or after the press itself, when it had nothing to cancel). No fixed wait for the answers.
const SWEEP_FIRST_MS: u64 = 200;
/// The cancels of the press are waited for at most this long before the first look goes anyway.
const SWEEP_ACK_WAIT_MS: u64 = 1_500;
/// The next looks, only when leftovers were found and canceled again: a short wait that grows
/// with every look.
const SWEEP_NEXT_MS: [u64; 5] = [250, 400, 650, 1_000, 1_500];
/// A read that failed is asked again after this.
const SWEEP_RETRY_MS: u64 = 500;
/// The whole check takes at most this long: then it ends with what it knows, never silently.
const SWEEP_CEILING_MS: u64 = 8_000;
/// A dex has this long to answer a look (less when the check ends sooner), then it counts as not
/// read in it: two looks fit into the check.
const SWEEP_READ_MS: u64 = 4_000;
/// A look asked at the very end of the check still waits this long for its answers.
const SWEEP_READ_LEAST_MS: u64 = 250;
/// What a dex answered is acted on this long after it came at the latest, whoever is still silent:
/// answers that come together are canceled together.
const SWEEP_GATHER_MS: u64 = 100;
/// Looks at most. A book that is still not clean after these is the person's to see.
const SWEEP_ROUNDS: u32 = 6;
/// The exchange's clock against ours: an order this much newer than the press still counts as one
/// the switch was meant to remove.
const SWEEP_SKEW_MS: u64 = 1_500;
/// The silent connection is dropped again if it is still silent this long after the last drop.
const WATCHDOG_AGAIN_MS: u64 = 15_000;
/// The pause before the socket is opened again.
const WATCHDOG_REOPEN_MS: u64 = 250;
/// The account snapshot the watchdog waits for is asked again after this.
const WATCHDOG_ACCOUNT_RETRY_MS: u64 = 3_000;

/// What the exchange holds, read for the sweep.
pub struct PanicSnapshot {
    /// the press whose sweep asked: the answer to an older press's look says nothing of this one
    pub(super) epoch: u64,
    pub(super) requested_ms: u64,
    /// the orders of the dexes that answered; `None`: none did, nothing is known
    pub(super) orders: Option<Vec<OrderView>>,
    /// the dexes asked that did not answer: what is left there is unknown
    pub(super) unread: Vec<String>,
    /// the dexes of the orders that had no answer yet when the look was asked
    /// ([`Core::panic_unanswered`]): one may reach the book after it
    pub(super) unanswered: Vec<String>,
    /// every dex of the account was asked (a later look of a sweep asks where its leftovers were)
    pub(super) whole: bool,
    /// the look is over: every dex asked has answered or run out of its time. `false`: what has
    /// come so far, to be canceled without waiting for the rest
    pub(super) last: bool,
}

struct Sweep {
    epoch: u64,
    reason: &'static str,
    started_ms: u64,
    /// the exchange's clock less this machine's at the press, by the frames of the last seconds
    clock_ms: Option<i64>,
    /// looks answered so far
    rounds: u32,
    /// those of them that found nothing and waited for the answer to an order on its way: they are
    /// no sign of a book that does not come clean
    waited: u32,
    due_ms: u64,
    inflight: bool,
    /// orders canceled again by the sweep
    canceled: u32,
    failed_reads: u32,
    /// cancels sent since the press whose answer has not come yet
    awaiting: HashSet<(Owner, u64)>,
    /// when the exchange answered the last of them
    acked_ms: Option<u64>,
    /// the dexes the next look reads: where the last look found something left, was not answered,
    /// or an order may still come to rest. `None`: the first look, whose reach
    /// [`Core::sweep_scope`] decides
    todo: Option<Vec<String>>,
    /// how the first look reached the dexes it did not ask (for the verdict's line)
    reach: Option<String>,
    /// the dexes the account had anything on when the button was pressed
    pressed_on: HashSet<String>,
    /// canceled in this look already, on the answers that came before the last one
    taken: HashSet<u64>,
    /// canceled by any look of this check
    tried: HashSet<u64>,
    /// the dexes this look asked
    asked: Vec<String>,
}

pub(super) struct PanicDesk {
    /// the epoch, shared with the API layer (it stamps what it admits)
    pub(super) epoch: Arc<AtomicU64>,
    /// engines numbered below this existed at the last CANCEL ALL / FLATTEN ALL
    floor_id: u32,
    last_reason: Option<&'static str>,
    last_ms: Option<u64>,
    /// commands and requests the barrier dropped this session
    dropped: u64,
    /// engines whose first dropped command is in the log
    logged: HashSet<u32>,
    sweep: Option<Sweep>,
    /// how long a check may take: `SWEEP_CEILING_MS`, more in a test of what a check finds
    ceiling_ms: u64,
    /// how the last sweep ended
    last_sweep: Option<Value>,
    /// the dexes on which the check of the last press found no order of before it, and when: a
    /// position that opens there later is not of such an order. `None`: nothing was pressed
    checked: Option<HashMap<String, u64>>,
    /// Live: orders that CANCEL ALL caught on their way, by client id, once their requests are over
    pub(super) caught: HashMap<Cloid, Caught>,
}

/// An order that CANCEL ALL caught on its way to the exchange.
pub(super) struct Caught {
    coin: String,
    /// when its request was over: answered, or its answer lost
    at_ms: u64,
    /// the answer was lost, and nothing has said since what became of the order
    lost: bool,
}

/// What was caught on its way is remembered this long after its request was over.
const CAUGHT_MS: u64 = 30_000;

impl PanicDesk {
    pub(super) fn new(epoch: Arc<AtomicU64>) -> PanicDesk {
        PanicDesk {
            epoch,
            floor_id: 0,
            last_reason: None,
            last_ms: None,
            dropped: 0,
            logged: HashSet::new(),
            sweep: None,
            ceiling_ms: SWEEP_CEILING_MS,
            last_sweep: None,
            checked: None,
            caught: HashMap::new(),
        }
    }

    /// Since when no order from before the last press can open a position on `dex`. `None`: it is
    /// not known that none can.
    pub(super) fn no_older_orders_since(&self, dex: &str) -> Option<u64> {
        match &self.checked {
            Some(checked) => checked.get(dex).copied(),
            None => Some(0),
        }
    }

    /// Whether a CANCEL ALL / FLATTEN ALL is sweeping now: the account reads it waits on go at
    /// once ([`hl_core::client::HlClient::info_urgent`]).
    pub(super) fn sweeping(&self) -> bool {
        self.sweep.is_some()
    }

    pub(super) fn epoch(&self) -> u64 {
        self.epoch.load(AtomicOrdering::SeqCst)
    }

    pub(super) fn view(&self) -> Value {
        let verify = match &self.sweep {
            Some(sweep) => json!({
                "state": if sweep.canceled > 0 { "retrying" } else { "checking" },
                "reason": sweep.reason,
                "started_ms": sweep.started_ms,
                "rounds": sweep.rounds,
                "canceled": sweep.canceled,
            }),
            None => self.last_sweep.clone().unwrap_or(Value::Null),
        };
        json!({
            "epoch": self.epoch(),
            "last": self.last_reason,
            "last_ms": self.last_ms,
            "dropped": self.dropped,
            "verify": verify,
        })
    }
}

/// The watchdog's hold: the feed went silent on an open socket, and the engines wait for the REST
/// re-sync that follows the reconnect.
#[derive(Debug, Clone, Copy)]
pub(super) struct StaleHold {
    pub(super) since_ms: u64,
    /// the open orders (and the fills of the gap) were read after the reconnect
    orders_ok: bool,
    /// the account (`clearinghouseState`) was read after the reconnect
    pub(super) account_ok: bool,
    last_account_ask_ms: u64,
}

/// The market whose best bid / offer is the beacon of the trading socket.
pub(crate) const BEACON_COIN: &str = "BTC";
/// The beacon stream (`bbo` of [`BEACON_COIN`]) is taken for dead after this long without a
/// frame...
pub(super) const BEACON_STALE_MS: u64 = 10_000;
/// ...or after this many times the longest gap it has shown while healthy, whichever is longer: a
/// network where the stream is naturally slow is not judged by the mainnet's pace.
const BEACON_GAP_FACTOR: u64 = 3;
/// Frames seen before the beacon is trusted to keep speaking.
const BEACON_ARMED_AFTER: u32 = 3;

/// The liveness of the beacon stream on the trading socket.
#[derive(Debug, Default, Clone, Copy)]
pub(super) struct Beacon {
    /// when it last spoke on this connection (0: not yet)
    pub(super) last_ms: u64,
    /// frames since the desk started (every connection)
    frames: u32,
    /// the longest silence between two frames that was not a stall
    max_gap_ms: u64,
}

impl Beacon {
    fn limit_ms(&self) -> u64 {
        BEACON_STALE_MS.max(self.max_gap_ms.saturating_mul(BEACON_GAP_FACTOR))
    }

    pub(super) fn on_frame(&mut self, now: u64) {
        if self.last_ms > 0 {
            let gap = now.saturating_sub(self.last_ms);
            if gap <= self.limit_ms() {
                self.max_gap_ms = self.max_gap_ms.max(gap);
            }
        }
        self.last_ms = now;
        self.frames = self.frames.saturating_add(1);
    }

    /// The socket was opened (again). A beacon that was speaking before is expected to speak on
    /// the new connection too, from now; one never heard stays unarmed.
    pub(super) fn on_connected(&mut self, now: u64) {
        self.last_ms = if self.armed() { now } else { 0 };
    }

    fn armed(&self) -> bool {
        self.frames >= BEACON_ARMED_AFTER
    }

    /// How long the beacon has been silent, when that is longer than a live stream can be.
    pub(super) fn silent_ms(&self, now: u64) -> Option<u64> {
        let silent = now.saturating_sub(self.last_ms);
        (self.armed() && self.last_ms > 0 && silent > self.limit_ms()).then_some(silent)
    }

    /// `state.feed_watchdog.beacon`: what the stream is and how it has been speaking.
    fn view(&self, now: u64) -> Value {
        json!({
            "stream": "bbo",
            "coin": BEACON_COIN,
            "frames": self.frames,
            "armed": self.armed(),
            "since_last_ms": (self.last_ms > 0).then(|| now.saturating_sub(self.last_ms)),
            "max_gap_ms": self.max_gap_ms,
            "stale_after_ms": self.limit_ms(),
        })
    }
}

/// The `bbo` streams to drop when the desk stops following markets: what is subscribed and no
/// longer wanted, except the beacon's own stream, which stays whatever the desk follows.
pub(super) fn bbo_to_drop(subscribed: &HashSet<String>, wanted: &HashSet<String>) -> Vec<String> {
    subscribed
        .difference(wanted)
        .filter(|coin| coin.as_str() != BEACON_COIN)
        .cloned()
        .collect()
}

#[derive(Default)]
pub(super) struct FeedWatchdog {
    /// the silence it last acted on began here (`last_ws_rx_ms` at that moment)
    acted_on_rx_ms: u64,
    last_drop_ms: u64,
    pub(super) hold: Option<StaleHold>,
    /// silent stalls met this session
    pub(super) trips: u32,
    last_trip_ms: Option<u64>,
    /// how long the last hold lasted, from the stall to the re-sync
    last_recovery_ms: Option<u64>,
    /// of the trips, those raised by the beacon behind a socket whose pongs were alive
    pub(super) beacon_trips: u32,
}

impl FeedWatchdog {
    pub(super) fn view(&self, now: u64, beacon: &Beacon) -> Value {
        json!({
            "beacon": beacon.view(now),
            "state": if self.hold.is_some() { STALE_FEED } else { "ok" },
            "held_ms": self.hold.map(|h| now.saturating_sub(h.since_ms)),
            "waiting_for": self.hold.map(|h| {
                let mut parts = Vec::new();
                if !h.orders_ok { parts.push("open orders"); }
                if !h.account_ok { parts.push("account"); }
                parts
            }),
            "trips": self.trips,
            "beacon_trips": self.beacon_trips,
            "last_trip_ms": self.last_trip_ms,
            "last_recovery_ms": self.last_recovery_ms,
        })
    }
}

/// The orders of a REST answer the kill switch pressed at `panic_ms` was meant to remove and that
/// are still there: everything but exchange stops and take-profits, placed before the press (or by
/// an engine of that generation, whatever the order's time says: a modify can renew it).
pub(super) fn sweep_leftovers(
    orders: &[OrderView],
    panic_ms: u64,
    floor_id: u32,
) -> Vec<(String, u64)> {
    orders
        .iter()
        .filter(|o| canceled_by_the_press(o))
        .filter(|o| {
            let old_engine = o
                .cloid
                .as_ref()
                .and_then(parse_cloid)
                .is_some_and(|(engine_id, _, _)| engine_id != 0 && engine_id < floor_id);
            old_engine || o.t_ms <= panic_ms + SWEEP_SKEW_MS
        })
        .map(|o| (o.coin.clone(), o.oid))
        .collect()
}

/// An order caught on its way is one of before the press, however late it came to rest.
fn date_caught(caught: &HashMap<Cloid, Caught>, open: &mut [OrderView], pressed_ms: u64) {
    for order in open {
        if order.cloid.is_some_and(|cloid| caught.contains_key(&cloid)) {
            order.t_ms = order.t_ms.min(pressed_ms);
        }
    }
}

impl Core {
    /// A new epoch. `hard` is CANCEL ALL / FLATTEN ALL: the engines that exist now never add
    /// exposure again, the automation API is put on PAUSE BOTS, and the exchange is asked what is
    /// left. An Anti-Snipe action only starts the epoch: its engines go on when its hold is over.
    pub(super) fn panic_begin(&mut self, reason: &'static str, hard: bool, now: u64) -> u64 {
        let epoch = self.panic.epoch.fetch_add(1, AtomicOrdering::SeqCst) + 1;
        self.panic.last_reason = Some(reason);
        self.panic.last_ms = Some(now);
        // a bot's order whose answer was lost comes off too when it turns out to rest
        self.bot_doubts_take_off(None, &[], true);
        if hard {
            let pressed_on = self.hot_dexs(now);
            self.panic.floor_id = self.next_engine_id;
            self.panic.logged.clear();
            self.panic.checked = Some(HashMap::new());
            // what the kill switch holds: the automation API, and the proposal bus of a desk where
            // an agent may propose (MCP on, Read-only off); the person lets both in again with the
            // one RESUME BOTS
            let held = match (
                self.ext_flags.is_api_on(),
                self.ext_flags.agents_may_propose(),
            ) {
                (true, true) => Some("the automation API and the agents' proposals"),
                (true, false) => Some("the automation API"),
                (false, true) => Some("the agents' proposals"),
                (false, false) => None,
            };
            if let Some(held) = held.filter(|_| !self.ext_flags.is_paused()) {
                self.ext_pause_because(
                    "kill_switch",
                    format!("{reason} was pressed: the kill switch holds {held} until RESUME BOTS"),
                    now,
                );
                self.alert(
                    AlertLevel::Info,
                    "",
                    format!("{reason}: PAUSE BOTS is on, holding {held} - press RESUME BOTS to let them work again"),
                );
            }
            if self.ext_flags.is_paused() {
                // whoever set the hold, the kill switch has been pressed on it: from here on a person lets the
                // bots go on, not a token (`Core::ext_resume_by_token`). The reason it was given stays as it is
                self.ext_flags.kill_pressed();
                self.ext_flags.keep_asked(now);
            }
            self.panic.sweep = Some(Sweep {
                epoch,
                reason,
                started_ms: now,
                clock_ms: self.expiry.offset(now),
                rounds: 0,
                waited: 0,
                due_ms: now + SWEEP_FIRST_MS,
                inflight: false,
                canceled: 0,
                failed_reads: 0,
                awaiting: HashSet::new(),
                acked_ms: None,
                todo: None,
                reach: None,
                pressed_on,
                taken: HashSet::new(),
                tried: HashSet::new(),
                asked: Vec::new(),
            });
        }
        self.state_dirty = true;
        epoch
    }

    /// Why a command is not sent: an engine from before the kill switch asks for something that
    /// could add exposure. `None` for everything else.
    pub(super) fn panic_barrier(&mut self, owner: Owner, cmd: &ExecCmd) -> Option<String> {
        if self.panic.floor_id == 0 || !cmd.can_add_exposure() {
            return None;
        }
        let id = match owner {
            Owner::Chase(id)
            | Owner::Ladder(id)
            | Owner::Router(id)
            | Owner::Twap(id)
            | Owner::Entry(id)
            | Owner::Iceberg(id)
            | Owner::Reverse(id) => id,
            Owner::Pair(id) => {
                // The hedge of a fill that already happened and a pair's own close are never held:
                // only the passive entry of a pair that was still opening.
                let opening = self
                    .pairs
                    .get(&id)
                    .is_some_and(|p| p.state() == PairState::Opening);
                let ioc = matches!(cmd, ExecCmd::Place { tif: Tif::Ioc, .. });
                if !opening || ioc {
                    return None;
                }
                id
            }
            _ => return None,
        };
        if id >= self.panic.floor_id {
            return None;
        }
        self.panic.dropped += 1;
        let why = format!(
            "{PANIC_BARRIER}: {} was running when {} was pressed (epoch {}) - it places nothing new",
            owner.label(),
            self.panic.last_reason.unwrap_or("the kill switch"),
            self.panic.epoch()
        );
        if self.panic.logged.insert(id) {
            tracing::warn!("{why}");
        }
        Some(why)
    }

    /// A request stamped with the epoch it was admitted in. `Ok` gives it back to run; `Err` is the
    /// refusal of one an older epoch decided. A copied order comes back with `close_only` set.
    pub(super) fn panic_stamp(
        &mut self,
        epoch: u64,
        request: ApiRequest,
    ) -> Result<(ApiRequest, bool), String> {
        let current = self.panic.epoch();
        if epoch >= current {
            return Ok((request, false));
        }
        let inner = match &request {
            ApiRequest::Ext { inner, .. } | ApiRequest::ExtIntent { inner, .. } => inner.as_ref(),
            other => other,
        };
        if matches!(inner, ApiRequest::CopyOrder(_) | ApiRequest::CopyFollow(_)) {
            return Ok((request, true));
        }
        if crate::api::reduces_risk(inner) || harmless_when_stale(inner) {
            return Ok((request, false));
        }
        self.panic.dropped += 1;
        let why = format!(
            "{PANIC_BARRIER}: {} was pressed while this request was on its way (it was admitted in epoch {epoch}, the desk is in epoch {current}) - nothing was sent; send it again if it is still wanted",
            self.panic.last_reason.unwrap_or("the kill switch"),
        );
        self.log_exec(
            "panic",
            "kill",
            "",
            "a request from before the kill switch was dropped".into(),
            why.clone(),
            false,
            Timing::default(),
        );
        Err(why)
    }

    /// LIVE: a press that is still at work holds a switch of account, network or mode up: this desk
    /// would end with its closes and its check undone, and nobody would say so.
    pub(super) fn panic_blockers(&self) -> Option<String> {
        if self.exec_mode != ExecMode::Live {
            return None;
        }
        let run = self.flatten.as_ref().map(|run| run.reason);
        let check = self.panic.sweep.as_ref().map(|sweep| sweep.reason);
        run.or(check).map(|reason| {
            format!("{reason} still at work (a few seconds, up to a minute when Hyperliquid does not answer: try again when it has ended)")
        })
    }

    /// Whether cancels of the last CANCEL ALL / FLATTEN ALL are still waiting for the exchange's
    /// answer (never longer than `SWEEP_ACK_WAIT_MS` after the press).
    pub(super) fn panic_cancels_pending(&self) -> bool {
        self.panic
            .sweep
            .as_ref()
            .is_some_and(|s| !s.awaiting.is_empty() && now_ms() < s.started_ms + SWEEP_ACK_WAIT_MS)
    }

    /// A cancel goes out while the check has not looked yet: the first look waits for its answer.
    pub(super) fn panic_note_cancel(&mut self, owner: Owner, req_id: u64) {
        if let Some(sweep) = self.panic.sweep.as_mut().filter(|s| s.rounds == 0) {
            sweep.awaiting.insert((owner, req_id));
        }
    }

    /// The exchange answered a command: when it was the last cancel of the press, the first look
    /// is due a moment later.
    pub(super) fn panic_cancel_answered(&mut self, asked: (Owner, u64), now: u64) {
        let Some(sweep) = self.panic.sweep.as_mut() else {
            return;
        };
        if sweep.awaiting.remove(&asked) && sweep.awaiting.is_empty() && sweep.rounds == 0 {
            sweep.acked_ms = Some(now);
            sweep.due_ms = now + SWEEP_FIRST_MS;
        }
    }

    /// The request of these orders is over, and CANCEL ALL had caught it on its way. Whenever they come
    /// to rest, the check takes them for orders of before the press.
    pub(super) fn panic_caught(&mut self, orders: &[OrderView], result: &ExecResult) {
        let (at_ms, lost) = (now_ms(), self.bot_answer_lost(result));
        for order in orders.iter().filter(|o| canceled_by_the_press(o)) {
            let coin = order.coin.clone();
            if let Some(cloid) = order.cloid {
                let caught = Caught { coin, at_ms, lost };
                self.panic.caught.insert(cloid, caught);
            }
        }
    }

    /// Once a tick: an order caught on its way whose answer was lost is canceled when it turns out to
    /// rest. The order stream says so, or the account read after a lost answer.
    pub(super) fn caught_tick(&mut self, now: u64) {
        let caught = &mut self.panic.caught;
        if caught.is_empty() {
            return;
        }
        caught.retain(|_, c| now.saturating_sub(c.at_ms) < CAUGHT_MS);
        let mut rest = Vec::new();
        for order in self.live_orders.values() {
            let of_it = order.cloid.and_then(|cloid| caught.get_mut(&cloid));
            if let Some(one) = of_it.filter(|c| c.lost) {
                one.lost = false;
                rest.push(order.clone());
            }
        }
        for order in rest {
            self.cancel_on_arrival(order.oid, &order);
        }
    }

    /// LIVE: the dexes of the orders sent before the press at `started_ms` that the exchange has not
    /// answered yet, or whose answer was lost. The book a look reads may be from before they arrive,
    /// so an empty one is no proof that nothing of them is left.
    pub(super) fn panic_unanswered(&self, started_ms: u64) -> Vec<String> {
        let more = self.placing_more.values().flat_map(|(_, orders)| orders);
        let lost = self.panic.caught.values().filter(|c| c.lost);
        let mut dexs: Vec<String> = self
            .placing
            .values()
            .chain(more)
            .filter(|o| o.t_ms <= started_ms && canceled_by_the_press(o))
            .map(|o| &o.coin)
            .chain(lost.map(|c| &c.coin))
            .map(|coin| hip3::split_coin(coin).0.to_string())
            .collect();
        dexs.sort();
        dexs.dedup();
        dexs
    }

    /// Once a tick: the sweep's next look at the exchange, when it is due. It never blocks the
    /// desk: a look is a task of its own, its answer comes back as a message, and clicks, engines
    /// and the page go on meanwhile.
    pub(super) fn panic_tick(&mut self, now: u64) {
        let Some(sweep) = self.panic.sweep.as_mut() else {
            return;
        };
        if sweep.inflight || now < sweep.due_ms {
            return;
        }
        // the cancels of the press are still on their way: looking now would only find them
        if !sweep.awaiting.is_empty() && now < sweep.started_ms + SWEEP_ACK_WAIT_MS {
            return;
        }
        let (epoch, started_ms) = (sweep.epoch, sweep.started_ms);
        match self.exec_mode {
            ExecMode::Paper => {
                // the simulator is the exchange: its book is read where it stands
                let orders: Vec<OrderView> = self.orders_view();
                self.on_panic_sweep(PanicSnapshot {
                    epoch,
                    requested_ms: now,
                    orders: Some(orders),
                    unread: Vec::new(),
                    unanswered: Vec::new(),
                    whole: true,
                    last: true,
                });
            }
            ExecMode::Live => {
                let Some(user) = self.user.filter(|_| !self.offline) else {
                    self.panic.sweep = None;
                    return;
                };
                sweep.inflight = true;
                // a little past the end of the check, so that this look is its last
                let left_ms = (started_ms + self.panic.ceiling_ms + 50).saturating_sub(now);
                let limit = left_ms.clamp(SWEEP_READ_LEAST_MS, SWEEP_READ_MS);
                let limit = Duration::from_millis(limit);
                let (todo, pressed_on) = (sweep.todo.clone(), sweep.pressed_on.clone());
                let (dexs, whole, reach) = self.sweep_scope(todo, &pressed_on, now);
                if let Some(sweep) = self.panic.sweep.as_mut() {
                    if sweep.reach.is_none() {
                        sweep.reach = reach;
                    }
                    sweep.asked = dexs.clone();
                }
                let unanswered = self.panic_unanswered(started_ms);
                let (client, tx) = (self.client.clone(), self.tx.clone());
                // the account beside the orders: positions and margin as the exchange has them now
                if whole {
                    self.refresh_account();
                } else {
                    self.refresh_account_hot();
                }
                tokio::spawn(async move {
                    // every dex at once: the look takes one round trip, not one per dex
                    let mut reads = tokio::task::JoinSet::new();
                    let mut unread = Vec::new();
                    for dex in dexs {
                        let client = client.clone();
                        let request = json!({ "type": "frontendOpenOrders", "user": user.to_hex(), "dex": dex });
                        unread.push(dex.clone());
                        reads.spawn(async move {
                            let read = client.info_urgent::<Value>(request);
                            (dex, tokio::time::timeout(limit, read).await)
                        });
                    }
                    let mut orders: Option<Vec<OrderView>> = None;
                    let tell = |orders, unread, last| {
                        let _ = tx.send(CoreMsg::PanicSweep(PanicSnapshot {
                            epoch,
                            requested_ms: now,
                            orders,
                            unread,
                            unanswered: unanswered.clone(),
                            whole,
                            last,
                        }));
                    };
                    // when the orders that came and were not told of yet are, at the latest
                    let mut due: Option<tokio::time::Instant> = None;
                    loop {
                        let read = match due {
                            None => reads.join_next().await,
                            Some(at) => {
                                match tokio::time::timeout_at(at, reads.join_next()).await {
                                    Ok(read) => read,
                                    Err(_) => {
                                        due = None;
                                        tell(orders.clone(), unread.clone(), false);
                                        continue;
                                    }
                                }
                            }
                        };
                        let Some(read) = read else {
                            break;
                        };
                        // a dex that fails or is silent is asked again by the next look
                        if let Ok((dex, Ok(Ok(Value::Array(list))))) = read {
                            unread.retain(|asked| *asked != dex);
                            if !list.is_empty() {
                                let wait = Duration::from_millis(SWEEP_GATHER_MS);
                                due.get_or_insert_with(|| tokio::time::Instant::now() + wait);
                            }
                            let read = list.iter().map(order_view_from_wire);
                            orders.get_or_insert_with(Vec::new).extend(read);
                        }
                    }
                    tell(orders, unread, true);
                });
            }
        }
    }

    /// The exchange's answer to a look of the sweep: clean, or canceled again and looked at again.
    /// Clean is a look that every dex asked has answered, that found nothing, and that was asked
    /// when no order from before the press was still on its way.
    pub(super) fn on_panic_sweep(&mut self, snapshot: PanicSnapshot) {
        let now = now_ms();
        let floor_id = self.panic.floor_id;
        let Some(sweep) = self.panic.sweep.as_ref() else {
            return;
        };
        let (pressed_here, clock_ms) = (sweep.started_ms, sweep.clock_ms);
        // the orders of a look carry the exchange's time, those of the simulator this machine's:
        // the press is taken by the same clock. The reading of the start is old when this machine
        // has been synchronized since; of the two the later press is taken, so that no order from
        // before it is left. With no fresh frame to go by, this machine's clock is taken as right
        let pressed_ms = match self.exec_mode {
            ExecMode::Paper => pressed_here,
            ExecMode::Live => self
                .exchange_clock(pressed_here)
                .max(clock_ms.map_or(pressed_here, |ms| pressed_here.saturating_add_signed(ms))),
        };
        let Some(sweep) = self.panic.sweep.as_mut() else {
            return;
        };
        // asked by a press before this one: the look of this one is still to come
        if snapshot.epoch != sweep.epoch {
            return;
        }
        if !snapshot.last {
            self.panic_look_so_far(snapshot, pressed_ms);
            return;
        }
        sweep.inflight = false;
        let taken = std::mem::take(&mut sweep.taken);
        let (unread, unanswered) = (snapshot.unread, snapshot.unanswered);
        sweep.failed_reads += u32::from(!unread.is_empty());
        sweep.rounds += u32::from(snapshot.orders.is_some());
        if snapshot.whole && unread.is_empty() {
            self.poll.orders_read_whole(snapshot.requested_ms);
        }
        // an order the stream saw closed is gone, whatever the answer says (`listed_but_closed`)
        let (closed, went_on) = (&self.closed_oids, &self.went_on);
        let mut open: Vec<OrderView> = snapshot
            .orders
            .into_iter()
            .flatten()
            .filter(|o| !listed_but_closed(closed, went_on, o.oid, snapshot.requested_ms))
            .collect();
        date_caught(&self.panic.caught, &mut open, pressed_ms);
        let leftovers = sweep_leftovers(&open, pressed_ms, floor_id);
        let (reason, rounds, canceled) = (sweep.reason, sweep.rounds, sweep.canceled);
        // where something is left, or may be, the next look reads again
        let mut again: Vec<String> = leftovers
            .iter()
            .map(|(coin, _)| hip3::split_coin(coin).0.to_string())
            .chain(unread.iter().cloned())
            .chain(unanswered.iter().cloned())
            .collect();
        again.sort();
        again.dedup();
        if let Some(checked) = self.panic.checked.as_mut() {
            for dex in &sweep.asked {
                if again.contains(dex) {
                    checked.remove(dex);
                } else {
                    checked.insert(dex.clone(), now);
                }
            }
        }
        sweep.todo = (!again.is_empty()).then_some(again);
        let reach = sweep
            .reach
            .as_ref()
            .map(|reach| format!("; {reach}"))
            .unwrap_or_default();
        if leftovers.is_empty() && unread.is_empty() && unanswered.is_empty() {
            // PAPER reads its own simulated book: no exchange was asked, and the line does not say one was
            let text = if self.exec_mode == ExecMode::Paper {
                if canceled == 0 {
                    format!("{reason} checked, simulated: nothing of it is left")
                } else {
                    format!("{reason} checked, simulated: {canceled} order(s) were canceled again, nothing of it is left")
                }
            } else if canceled == 0 {
                format!("{reason} verified on the exchange: nothing of it is left (REST, look {rounds}{reach})")
            } else {
                format!("{reason} verified on the exchange after {canceled} order(s) were canceled again (REST, look {rounds}{reach})")
            };
            self.finish_sweep("clean", 0, text, now);
            return;
        }
        sweep.waited += u32::from(leftovers.is_empty() && unread.is_empty());
        let over = now.saturating_sub(sweep.started_ms) >= self.panic.ceiling_ms
            || (!leftovers.is_empty() && rounds.saturating_sub(sweep.waited) >= SWEEP_ROUNDS)
            || (!unread.is_empty() && sweep.failed_reads >= SWEEP_ROUNDS);
        let step = (rounds as usize)
            .saturating_sub(1)
            .min(SWEEP_NEXT_MS.len() - 1);
        sweep.due_ms = now
            + if leftovers.is_empty() && !unread.is_empty() {
                SWEEP_RETRY_MS
            } else {
                SWEEP_NEXT_MS[step]
            };
        // what was seen is taken off at once, whatever the look could not read
        let mut standing = leftovers.clone();
        standing.retain(|(_, oid)| !taken.contains(oid));
        // the last look takes off only what no look has tried: the rest stood through its cancels
        if over && unread.is_empty() {
            standing.retain(|(_, oid)| !sweep.tried.contains(oid));
        }
        if !standing.is_empty() {
            self.panic_cancel_again(&standing, reason, rounds);
        }
        if !over {
            return;
        }
        let mut told = Vec::new();
        if !leftovers.is_empty() {
            told.push(format!(
                "{} order(s) are still {} after {rounds} looks - cancel them by hand",
                leftovers.len(),
                if self.exec_mode == ExecMode::Paper {
                    "in the simulated book"
                } else {
                    "on the exchange"
                }
            ));
        }
        if !unread.is_empty() {
            told.push(format!(
                "the exchange could not be asked what is left on {} (its reads failed) - check the open orders",
                v121::dexs_words(&unread)
            ));
        }
        if !unanswered.is_empty() {
            told.push(format!(
                "an order sent to {} before the press has not been answered, so it may still come to rest - check the open orders",
                v121::dexs_words(&unanswered)
            ));
        }
        let state = if leftovers.is_empty() {
            "unverified"
        } else {
            "leftovers"
        };
        let text = format!("{reason}: {}", told.join("; "));
        self.finish_sweep(state, leftovers.len(), text, now);
    }

    /// The answers of a look that has not heard from every dex yet: what they show is canceled now.
    /// Nothing is concluded from them, that is for the end of the look.
    fn panic_look_so_far(&mut self, snapshot: PanicSnapshot, pressed_ms: u64) {
        let (closed, went_on) = (&self.closed_oids, &self.went_on);
        let mut open = snapshot.orders.unwrap_or_default();
        open.retain(|o| !listed_but_closed(closed, went_on, o.oid, snapshot.requested_ms));
        date_caught(&self.panic.caught, &mut open, pressed_ms);
        let mut found = sweep_leftovers(&open, pressed_ms, self.panic.floor_id);
        let Some(sweep) = self.panic.sweep.as_ref() else {
            return;
        };
        found.retain(|(_, oid)| !sweep.taken.contains(oid));
        let (reason, look) = (sweep.reason, sweep.rounds + 1);
        if found.is_empty() {
            return;
        }
        self.panic_cancel_again(&found, reason, look);
        if let Some(sweep) = self.panic.sweep.as_mut() {
            sweep.taken.extend(found.iter().map(|(_, oid)| *oid));
        }
    }

    /// Cancels what a look of the sweep found.
    fn panic_cancel_again(&mut self, leftovers: &[(String, u64)], reason: &str, rounds: u32) {
        let cancels: Vec<(u32, u64)> = leftovers
            .iter()
            .filter_map(|(coin, oid)| self.universe.get(coin).map(|m| (m.asset_id, *oid)))
            .collect();
        let count = cancels.len() as u32;
        if let Some(sweep) = self.panic.sweep.as_mut() {
            sweep.canceled += count;
            sweep.tried.extend(leftovers.iter().map(|(_, oid)| *oid));
        }
        self.log_exec(
            "panic",
            "kill",
            "",
            format!("{reason}: {count} order(s) survived it (look {rounds})"),
            "canceling again".into(),
            true,
            Timing::default(),
        );
        if !cancels.is_empty() {
            let req_id = self.next_manual_req();
            self.exec(
                Owner::Resync,
                ExecCmd::CancelBatch {
                    req_id,
                    coin: "*".into(),
                    cancels,
                },
            );
            // the first look waits for the cancels of the press, this is not one of them
            if let Some(sweep) = self.panic.sweep.as_mut() {
                sweep.awaiting.remove(&(Owner::Resync, req_id));
            }
        }
        self.state_dirty = true;
    }

    fn finish_sweep(&mut self, state: &'static str, left: usize, text: String, now: u64) {
        let Some(sweep) = self.panic.sweep.take() else {
            return;
        };
        let took_ms = now.saturating_sub(sweep.started_ms);
        // the check itself: from the exchange's answer to the last cancel of the press (the press,
        // when it had nothing to cancel) to the verdict
        let check_ms = now.saturating_sub(sweep.acked_ms.unwrap_or(sweep.started_ms));
        self.panic.last_sweep = Some(json!({
            "check_ms": check_ms,
            "state": state,
            "reason": sweep.reason,
            "started_ms": sweep.started_ms,
            "rounds": sweep.rounds,
            "canceled": sweep.canceled,
            "left": left,
            "took_ms": took_ms,
        }));
        let clean = state == "clean";
        self.log_exec(
            "panic",
            "kill",
            "",
            text.clone(),
            format!("{state} in {took_ms} ms from the press, {check_ms} ms after the last cancel was answered"),
            clean,
            Timing::default(),
        );
        if !clean {
            self.alert(AlertLevel::Critical, "", text);
        }
        self.state_dirty = true;
    }

    /// The beacon's silence on a connected socket, when it is one no live stream can have.
    pub(super) fn beacon_silent_ms(&self, now: u64) -> Option<u64> {
        if self.offline || !self.ws_connected {
            return None;
        }
        self.beacon.silent_ms(now)
    }

    /// Once a tick, when the trading socket has been silent past the stale mark - no frame at all,
    /// or pongs only while the beacon stream is dead: the connection that is open and delivers
    /// nothing is dropped and opened again, and in live mode the engines are held until the
    /// account has been read over REST.
    pub(super) fn feed_watchdog(&mut self, now: u64) {
        if self.offline || !self.ws_connected {
            return;
        }
        let socket_silent = now.saturating_sub(self.last_ws_rx_ms) > STALE_SOCKET_MS;
        // what went silent, and since when: the whole socket, or the beacon behind live pongs
        let (since, by_beacon) = if socket_silent {
            (self.last_ws_rx_ms, false)
        } else if self.beacon_silent_ms(now).is_some() {
            (self.beacon.last_ms, true)
        } else {
            return;
        };
        let dog = &mut self.watchdog;
        let new_silence = dog.acted_on_rx_ms != since;
        if !new_silence && now.saturating_sub(dog.last_drop_ms) < WATCHDOG_AGAIN_MS {
            return;
        }
        // Something must be at stake: a market followed, a position, an order, an engine.
        let at_stake = !self.followed_markets().is_empty()
            || !self.live_positions.is_empty()
            || !self.live_orders.is_empty()
            || self.active_engine_count() > 0;
        if !at_stake {
            return;
        }
        let silent_ms = now.saturating_sub(since);
        let dog = &mut self.watchdog;
        dog.acted_on_rx_ms = since;
        dog.last_drop_ms = now;
        if new_silence {
            dog.trips += 1;
            dog.beacon_trips += u32::from(by_beacon);
            dog.last_trip_ms = Some(now);
            self.alert(
                AlertLevel::Critical,
                "",
                format!(
                    "{STALE_FEED}: the market data connection {} for {} s - engines held, reconnecting{}",
                    if by_beacon {
                        "still answers pings, but its market stream (the BTC bbo beacon) has been silent"
                    } else {
                        "is open but has said nothing"
                    },
                    silent_ms / 1000,
                    if self.exec_mode == ExecMode::Live {
                        ", then re-reading orders and account over REST"
                    } else {
                        ""
                    }
                ),
            );
        }
        if self.exec_mode == ExecMode::Live && self.user.is_some() {
            self.watchdog.hold.get_or_insert(StaleHold {
                since_ms: since,
                orders_ok: false,
                account_ok: false,
                last_account_ask_ms: 0,
            });
            // the gap begins with the silence: the re-sync after the reconnect covers it
            self.gap_started_ms.get_or_insert(since);
            self.fills_snapshot_seen = false;
        }
        self.ws.reconnect(Duration::from_millis(WATCHDOG_REOPEN_MS));
        if new_silence {
            // The display sockets (wide book, radar) go to the same host, and a stall of the route
            // takes them too: left alone they would stay frozen until the transport's own timeout
            // (45 s), long after the header says the feed is back. Nothing trades from them.
            self.ws_coarse
                .reconnect(Duration::from_millis(WATCHDOG_REOPEN_MS));
            self.ws_radar
                .reconnect(Duration::from_millis(WATCHDOG_REOPEN_MS));
        }
        self.refresh_stale(now);
        self.state_dirty = true;
    }

    /// The watchdog's hold, kept up once a second: the account is asked for again until it answers.
    pub(super) fn watchdog_tick(&mut self, now: u64) {
        let Some(hold) = self.watchdog.hold.as_mut() else {
            return;
        };
        // only an answer asked for after the socket came back counts
        if !self.ws_connected || hold.account_ok || self.connected_ms <= hold.since_ms {
            return;
        }
        if now.saturating_sub(hold.last_account_ask_ms) >= WATCHDOG_ACCOUNT_RETRY_MS {
            // one that waits for room is not joined by another: they would keep each other waiting. And only the whole
            // account ends the hold: without the room for it the looks at the positions go on by themselves. FLATTEN ALL
            // reads it whole by itself, past the queue, and that answer counts here: twice is what its room has not
            if self.account_read_spared(now)
                || self.account_read_urgent()
                || !self.whole_account_fits(now)
            {
                return;
            }
            if let Some(hold) = self.watchdog.hold.as_mut() {
                hold.last_account_ask_ms = now;
            }
            self.refresh_account();
        }
    }

    /// Why the watchdog holds the engines, while it does.
    pub(super) fn watchdog_refusal(&self) -> Option<String> {
        let hold = self.watchdog.hold?;
        let mut waiting = Vec::new();
        if !hold.orders_ok {
            waiting.push("open orders");
        }
        if !hold.account_ok {
            waiting.push("account");
        }
        Some(format!(
            "{STALE_FEED}: waiting for the REST re-sync after a silent market data stall ({})",
            waiting.join(", ")
        ))
    }

    /// A part of the REST re-sync answered, asked for at `requested_ms`: it counts if it was asked
    /// after the socket came back and the socket is still up. Both parts in: the hold ends.
    pub(super) fn watchdog_synced(&mut self, orders: bool, requested_ms: u64, now: u64) {
        let (connected, connected_ms) = (self.ws_connected, self.connected_ms);
        let Some(hold) = self.watchdog.hold.as_mut() else {
            return;
        };
        // the socket must have been opened again since the stall, and the answer asked for after
        if !connected || connected_ms <= hold.since_ms || requested_ms < connected_ms {
            return;
        }
        if orders {
            hold.orders_ok = true;
        } else {
            hold.account_ok = true;
        }
        if !(hold.orders_ok && hold.account_ok) {
            return;
        }
        let took = now.saturating_sub(hold.since_ms);
        self.watchdog.hold = None;
        self.watchdog.last_recovery_ms = Some(took);
        self.log_exec(
            "feed",
            "resync",
            "",
            format!(
                "{STALE_FEED} over: open orders and account re-read over REST after the reconnect"
            ),
            format!("engines released after {took} ms"),
            true,
            Timing::default(),
        );
        self.refresh_stale(now);
        self.state_dirty = true;
    }
}

/// A stamped request (only the automation API, the scripts and the copier stamp theirs) that an
/// older epoch may still run besides what reduces risk: a read, a protective stop, a guard watch,
/// the API's own bookkeeping. Everything else could open or add to a position and is dropped.
fn harmless_when_stale(request: &ApiRequest) -> bool {
    matches!(
        request,
        ApiRequest::GuardWatch { .. }
            | ApiRequest::PositionStop { .. }
            | ApiRequest::PositionStopCover { .. }
            | ApiRequest::DeskSummary
            | ApiRequest::MarketResult { .. }
            | ApiRequest::StrategyStop { .. }
            | ApiRequest::ExtTasks { .. }
            | ApiRequest::ExtTask { .. }
            | ApiRequest::ExtCancel { .. }
            | ApiRequest::ExtPause { .. }
            | ApiRequest::ExtResumeByToken
            | ApiRequest::ExtPosition { .. }
            | ApiRequest::ExtState
            | ApiRequest::FlattenProgress
            | ApiRequest::CopyPreview(_)
            | ApiRequest::CopyFollowPreview(_)
    )
}

#[cfg(test)]
#[path = "core_panic_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "core_exits_tests.rs"]
mod exits_tests;

#[cfg(test)]
#[path = "core_exits_review_tests.rs"]
mod exits_review_tests;
