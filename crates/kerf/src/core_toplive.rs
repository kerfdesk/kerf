// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Top traders, live: the `userFills` stream of a few of the followed traders, on a connection of
//! its own (see `hl_core::watch` for the frames and `hl_engines::toptraders::live` for what the
//! engine does with them). Polling stays the baseline: it reads every trader, confirms what the
//! stream said and finds what it missed; the stream makes the changes of a few traders known
//! within a fraction of a second instead of up to a minute.
//!
//! **A connection of its own.** The desk's trading socket carries the account's own orders and
//! fills and the book on screen, and a storm of fills from eight whales must never stand in front
//! of them. So the streams use a fourth connection, opened only while there is something to
//! stream and closed when there is not, and counted against the nine connections the desks may
//! use (`ip_slots`): with three desks running there is none to spare and the traders are polled.
//! Its frames go through a bounded queue that drops the oldest and counts (`WatchQueue`), and to
//! the core as one message at a time in the market-data lane of the inbox (`CoreMsg::TopLive`,
//! `crash_desk::is_bulk`), so a CANCEL ALL, an answer of the exchange or a fill of the account
//! goes before any of it, and a flood is bounded work: at most [`DRAIN_FILLS`] fills a message.
//!
//! **A budget the desk's own streams always win, and a share kept for others.** The exchange
//! allows one IP address "10 unique users across user-specific websocket subscriptions". The
//! desk's accounts take theirs (every desk of the process follows one: `ip_slots`); a trader's own
//! bot or another program behind the same address needs places too and is invisible from here,
//! so a reserve of three stays free by default: `room = min(live_max, 10 - accounts the desks use
//! minus reserve)`, with `live_max` the setting (4 unless the person chose, 0 to [`LIVE_MAX`]) and the
//! reserve 3 up to the default and 1 above it, where the person asked for more and is told what
//! that leaves the others (`warning` in the view). The room is worked out again every tick
//! (50 ms). When a desk starts - a copier's follower, an account switch - the room shrinks at
//! that tick and the worst-placed streams are given up at once; one desk that starts finds its
//! place in the reserve even before that. Other desks on the same address are invisible from
//! here: a subscription the exchange refuses is "no room", the streams are all given up, the
//! traders stay polled and the next try is 10 minutes later (then 20, 40, 60), with the
//! exchange's words in the state. The same for a 429 on the handshake and for a stream that keeps
//! dropping.
//!
//! Streams cost no request weight: the polling budget (40 weight a minute) is the same with
//! them as without them. Nothing here starts unless Top traders is on, the desk is on mainnet and
//! on screen, and the settings `live_fills` (on by default once the feature is on) is on and
//! `live_max` is not 0.

use super::*;
use crate::ip_slots::{ledger_for, DeskSlot, Ledger};
use hl_core::watch::{WatchFrame, WatchQueue};
use hl_core::ws::{Subscription, WsEvent, WsMessage};
use hl_engines::toptraders::live::{
    choose_watch, others_left, others_warning, reserve, room, ALLOWANCE, LIVE_MAX,
};

/// Fills taken off the queue by one message of the core: the work a flood makes is bounded.
pub(super) const DRAIN_FILLS: usize = 256;
/// After a refusal the streams stay off this long, doubling each time up to [`FALLBACK_MAX_MS`].
pub(super) const FALLBACK_FIRST_MS: u64 = 10 * 60_000;
pub(super) const FALLBACK_MAX_MS: u64 = 60 * 60_000;
/// With nothing to stream, the connection stays open this long before it is closed.
const IDLE_CLOSE_MS: u64 = 60_000;
/// Who is streamed is looked at this often (the room is looked at every tick).
const PLAN_EVERY_MS: u64 = 500;
/// A subscription the exchange has not answered within this long counts as refused.
const ACK_WAIT_MS: u64 = 15_000;
/// A connection that drops this many times within [`FLAP_WINDOW_MS`] is given up.
const FLAP_LIMIT: usize = 6;
const FLAP_WINDOW_MS: u64 = 10 * 60_000;

/// Where the watch connection goes.
#[derive(Clone, Default)]
pub(super) enum Endpoint {
    /// the network's own WebSocket
    #[default]
    Network,
    /// a mock exchange (tests)
    #[cfg(test)]
    Loopback(String),
}

/// One stream in use.
struct Stream {
    address: Address,
    /// when its place was taken (the reader's clock)
    since_ms: u64,
    /// when it was last asked for (again after a reconnect)
    asked_ms: u64,
    acked: bool,
}

#[derive(Default)]
struct Counters {
    /// connections opened and closed by the desk
    opened: u64,
    closed: u64,
    /// connections that came up (the first one included) and that went away
    connects: u64,
    disconnects: u64,
    subscribed: u64,
    unsubscribed: u64,
    /// times the streams were given up for a refusal, a 429 or a flapping connection
    fallbacks: u64,
    /// frames of every kind taken off the queue
    frames: u64,
    /// fills taken off the queue and handed to the engine
    handled_fills: u64,
}

/// The live part of one desk's Top traders.
pub(super) struct LiveLink {
    endpoint: Endpoint,
    /// the exchange's allowance as the desks of the process share it
    ledger: Arc<Ledger>,
    /// this desk's place in it
    slot: Option<DeskSlot>,
    queue: Arc<WatchQueue>,
    client: Option<WsClient>,
    streams: Vec<Stream>,
    /// `off`, `idle`, `connecting`, `on`, `fallback` or `unavailable`
    state: &'static str,
    reason: Option<String>,
    fallback_until: u64,
    cooldown_ms: u64,
    last_swap_ms: u64,
    last_plan_ms: u64,
    /// nothing to stream since
    empty_since: Option<u64>,
    /// streams have been on since
    on_since: Option<u64>,
    connected: bool,
    drops: VecDeque<u64>,
    counters: Counters,
}

impl Default for LiveLink {
    fn default() -> Self {
        LiveLink {
            endpoint: Endpoint::Network,
            ledger: Ledger::new(),
            slot: None,
            queue: Arc::new(WatchQueue::default()),
            client: None,
            streams: Vec::new(),
            state: "off",
            reason: None,
            fallback_until: 0,
            cooldown_ms: 0,
            last_swap_ms: 0,
            last_plan_ms: 0,
            empty_since: None,
            on_since: None,
            connected: false,
            drops: VecDeque::new(),
            counters: Counters::default(),
        }
    }
}

impl LiveLink {
    /// The desk joins the ledger of the exchange at `url` with its account.
    pub(super) fn join(&mut self, url: &str, user: Option<Address>) {
        self.ledger = ledger_for(url);
        self.slot = Some(self.ledger.join(user));
    }

    /// Tests only: its own ledger and a mock exchange to stream from.
    #[cfg(test)]
    pub(super) fn for_test(&mut self, url: String, ledger: Arc<Ledger>, user: Option<Address>) {
        self.endpoint = Endpoint::Loopback(url);
        self.slot = Some(ledger.join(user));
        self.ledger = ledger;
    }

    #[cfg(test)]
    pub(super) fn queue(&self) -> Arc<WatchQueue> {
        self.queue.clone()
    }

    #[cfg(test)]
    pub(super) fn set_queue(&mut self, queue: Arc<WatchQueue>) {
        self.queue = queue;
    }
}

/// What the connection task hands the core: a closure for [`WsClient::spawn_watch`] that puts
/// every frame into `queue` and wakes the core once when it was empty.
pub(super) fn live_sink(
    queue: Arc<WatchQueue>,
    tx: mpsc::UnboundedSender<CoreMsg>,
) -> impl Fn(WsMessage) + Send + Sync + 'static {
    move |message| {
        let frame = match message.event {
            WsEvent::Watch(frame) => frame,
            WsEvent::Connected => WatchFrame::Connected,
            WsEvent::Disconnected(reason) => WatchFrame::Disconnected(reason),
            _ => return,
        };
        if queue.push(frame) {
            let _ = tx.send(CoreMsg::TopLive);
        }
    }
}

impl Core {
    fn live_url(&self) -> String {
        match &self.top.live.endpoint {
            Endpoint::Network => self.network.ws_url().to_string(),
            #[cfg(test)]
            Endpoint::Loopback(url) => url.clone(),
        }
    }

    fn live_connect(&self) -> Result<WsClient, String> {
        let sink = live_sink(self.top.live.queue.clone(), self.tx.clone());
        let url = self.live_url();
        match &self.top.live.endpoint {
            Endpoint::Network => WsClient::spawn_watch(url, sink),
            #[cfg(test)]
            Endpoint::Loopback(_) => WsClient::spawn_watch_test_endpoint(url, sink),
        }
        .map_err(|e| e.to_string())
    }

    /// Everything given up: the connection closed (its subscriptions go with it), the place in
    /// the ledger's connection budget released, the engine told that nobody is streamed.
    fn live_release(&mut self, state: &'static str, reason: Option<String>) {
        let live = &mut self.top.live;
        if let Some(client) = live.client.take() {
            for stream in &live.streams {
                client.unsubscribe(Subscription::UserFills {
                    user: stream.address.to_hex(),
                });
                live.counters.unsubscribed += 1;
            }
            live.counters.closed += 1;
            drop(client);
        }
        if let Some(slot) = &live.slot {
            live.ledger.release_connection(slot.id());
        }
        let had = !live.streams.is_empty();
        live.streams.clear();
        live.queue.clear();
        live.connected = false;
        live.empty_since = None;
        live.on_since = None;
        if live.state != state || live.reason != reason || had {
            self.top.engine.mark_dirty();
        }
        live.state = state;
        live.reason = reason;
        if had {
            self.top.engine.set_live(&[]);
        }
    }

    /// Top traders went off, or the desk left the screen: nothing of the live part stays.
    pub(super) fn top_live_stop(&mut self) {
        let live = &self.top.live;
        if live.client.is_none() && live.streams.is_empty() && live.state == "off" {
            return;
        }
        self.live_release("off", None);
        self.top.live.cooldown_ms = 0;
        self.top.live.fallback_until = 0;
    }

    /// The streams are given up for `reason` and polling carries on alone; the next try is later
    /// each time.
    fn live_fallback(&mut self, now: u64, reason: String) {
        let live = &mut self.top.live;
        live.cooldown_ms = if live.cooldown_ms == 0 {
            FALLBACK_FIRST_MS
        } else {
            (live.cooldown_ms * 2).min(FALLBACK_MAX_MS)
        };
        live.fallback_until = now + live.cooldown_ms;
        live.counters.fallbacks += 1;
        let minutes = live.cooldown_ms / 60_000;
        tracing::warn!(
            "Top traders: live fills given up for {minutes} min, the traders are polled: {reason}"
        );
        self.live_release("fallback", Some(reason));
    }

    /// Once a tick while Top traders is on: which traders are streamed, within the room the
    /// desks leave.
    pub(super) fn top_live_tick(&mut self, now: u64) {
        let settings = self.top.engine.settings();
        if !settings.live_fills || settings.live_max == 0 {
            if self.top.live.state != "off" || self.top.live.client.is_some() {
                self.live_release("off", None);
            }
            return;
        }
        if now < self.top.live.fallback_until {
            return;
        }
        if self.top.live.state == "fallback" {
            // the wait is over: a fresh start
            self.top.live.state = "idle";
            self.top.live.reason = None;
        }
        // streams that have been well for a while earn back a short wait next time
        if let Some(since) = self.top.live.on_since {
            if now.saturating_sub(since) >= FALLBACK_FIRST_MS {
                self.top.live.cooldown_ms = 0;
            }
        }
        // a subscription the exchange does not answer is a refusal
        let unanswered = {
            let live = &self.top.live;
            live.connected
                && live
                    .streams
                    .iter()
                    .any(|s| !s.acked && now.saturating_sub(s.asked_ms) >= ACK_WAIT_MS)
        };
        if unanswered {
            self.live_fallback(
                now,
                format!(
                    "Hyperliquid did not answer a subscription within {} s: treated as no room",
                    ACK_WAIT_MS / 1_000
                ),
            );
            return;
        }

        let share = self.top.live.ledger.share();
        let room = room(share.desk_users, settings.live_max);
        if room == 0 {
            self.live_release(
                "unavailable",
                Some(format!(
                    "no room for streams: the exchange allows {ALLOWANCE} streamed accounts per IP and the desks use {}",
                    share.desk_users
                )),
            );
            return;
        }
        // the room is looked at every tick, who gets it only a few times a second (and at once when
        // the room has shrunk below what is in use)
        let urgent = self.top.live.streams.len() > room;
        if !urgent && now.saturating_sub(self.top.live.last_plan_ms) < PLAN_EVERY_MS {
            self.live_state_update(now);
            return;
        }
        self.top.live.last_plan_ms = now;
        let mut shown: Vec<String> = self.followed_markets().into_iter().collect();
        shown.sort();
        let candidates = self.top.engine.watch_candidates(&shown);
        let held: Vec<(Address, u64)> = self
            .top
            .live
            .streams
            .iter()
            .map(|s| (s.address, s.since_ms))
            .collect();
        let plan = choose_watch(&candidates, &held, room, now, self.top.live.last_swap_ms);

        if plan.keep.is_empty() {
            let live = &mut self.top.live;
            if live.client.is_none() {
                live.state = "idle";
                live.reason = Some("no followed trader holds a position yet".into());
                return;
            }
            let since = *live.empty_since.get_or_insert(now);
            if now.saturating_sub(since) >= IDLE_CLOSE_MS {
                self.live_release("idle", Some("no followed trader holds a position".into()));
            }
            return;
        }
        self.top.live.empty_since = None;

        // places first given up, then taken: the unique users never pass the room
        if let Some(client) = &self.top.live.client {
            for address in &plan.drop {
                client.unsubscribe(Subscription::UserFills {
                    user: address.to_hex(),
                });
                self.top.live.counters.unsubscribed += 1;
            }
        }
        self.top
            .live
            .streams
            .retain(|s| !plan.drop.contains(&s.address));

        if !plan.add.is_empty() {
            if self.top.live.client.is_none() {
                let claimed = match &self.top.live.slot {
                    Some(slot) => self.top.live.ledger.claim_connection(slot.id()),
                    None => true,
                };
                if !claimed {
                    let share = self.top.live.ledger.share();
                    self.live_release(
                        "unavailable",
                        Some(format!(
                            "no connection to spare: the desks hold {} of the exchange's 10 WebSocket connections",
                            share.connections
                        )),
                    );
                    return;
                }
                match self.live_connect() {
                    Ok(client) => {
                        self.top.live.client = Some(client);
                        self.top.live.counters.opened += 1;
                    }
                    Err(reason) => {
                        if let Some(slot) = &self.top.live.slot {
                            self.top.live.ledger.release_connection(slot.id());
                        }
                        self.live_fallback(
                            now,
                            format!("the stream could not be opened: {reason}"),
                        );
                        return;
                    }
                }
            }
            if let Some(client) = &self.top.live.client {
                for address in &plan.add {
                    client.subscribe(Subscription::UserFills {
                        user: address.to_hex(),
                    });
                    self.top.live.counters.subscribed += 1;
                }
            }
            for address in &plan.add {
                self.top.live.streams.push(Stream {
                    address: *address,
                    since_ms: now,
                    asked_ms: now,
                    acked: false,
                });
            }
        }
        if plan.swapped {
            self.top.live.last_swap_ms = now;
        }
        if !plan.add.is_empty() || !plan.drop.is_empty() {
            self.top.engine.set_live(&plan.keep);
        }
        self.live_state_update(now);
    }

    /// `on` once the exchange has answered a subscription, `connecting` until then.
    fn live_state_update(&mut self, now: u64) {
        let live = &mut self.top.live;
        if live.client.is_none() || live.streams.is_empty() {
            return;
        }
        let state = if live.streams.iter().any(|s| s.acked) {
            "on"
        } else {
            "connecting"
        };
        if state == "on" {
            live.on_since.get_or_insert(now);
        } else {
            live.on_since = None;
        }
        if live.state != state || live.reason.is_some() {
            self.top.engine.mark_dirty();
        }
        live.state = state;
        live.reason = None;
    }

    /// A message of the core: the stream's frames are waiting. Takes at most [`DRAIN_FILLS`] fills
    /// and asks to be called again when more are left.
    pub(super) fn on_top_live(&mut self) {
        let queue = self.top.live.queue.clone();
        queue.take_wake();
        let now = self.top.clock(now_ms());
        if !self.top.is_on() {
            queue.clear();
            return;
        }
        for frame in queue.drain(DRAIN_FILLS) {
            self.live_frame(frame, now);
        }
        if !queue.is_empty() && queue.rewake() {
            let _ = self.tx.send(CoreMsg::TopLive);
        }
    }

    fn live_frame(&mut self, frame: WatchFrame, now: u64) {
        // what the connection said before it was given up is not about anything any more
        if self.top.live.client.is_none()
            && matches!(
                frame,
                WatchFrame::Ack { .. }
                    | WatchFrame::Refused { .. }
                    | WatchFrame::Connected
                    | WatchFrame::Disconnected(_)
            )
        {
            return;
        }
        self.top.live.counters.frames += 1;
        match frame {
            WatchFrame::Fills {
                user,
                fills,
                recv_ms,
            } => {
                self.top.live.counters.handled_fills += fills.len() as u64;
                self.top.engine.on_live_fills(user, &fills, recv_ms, now);
                self.top_announce(now);
            }
            WatchFrame::Snapshot { user, tids, .. } => {
                // a snapshot is what follows an acknowledgement
                if let Some(stream) = self.top.live.streams.iter_mut().find(|s| s.address == user) {
                    stream.acked = true;
                }
                self.top.engine.on_live_snapshot(user, &tids, now);
            }
            WatchFrame::Ack { user } => {
                let streams = &mut self.top.live.streams;
                let found = match user {
                    Some(user) => streams.iter_mut().find(|s| s.address == user),
                    None => streams.iter_mut().find(|s| !s.acked),
                };
                if let Some(stream) = found {
                    stream.acked = true;
                }
                self.top.engine.mark_dirty();
            }
            WatchFrame::Refused { user, message } => {
                let who = user
                    .map(|u| format!(" for {}", short_address(&u)))
                    .unwrap_or_default();
                self.live_fallback(
                    now,
                    format!(
                        "Hyperliquid refused a subscription{who} ({message}): treated as no room, the traders are polled"
                    ),
                );
            }
            WatchFrame::Connected => {
                let live = &mut self.top.live;
                live.counters.connects += 1;
                live.connected = true;
                // the client asks again for everything it held: the answers are awaited again
                for stream in &mut live.streams {
                    stream.acked = false;
                    stream.asked_ms = now;
                }
                self.top.engine.mark_dirty();
            }
            WatchFrame::Disconnected(reason) => {
                let live = &mut self.top.live;
                live.counters.disconnects += 1;
                live.connected = false;
                live.drops.push_back(now);
                while live
                    .drops
                    .front()
                    .is_some_and(|at| now.saturating_sub(*at) > FLAP_WINDOW_MS)
                {
                    live.drops.pop_front();
                }
                let flapping = live.drops.len() >= FLAP_LIMIT;
                self.top.engine.mark_dirty();
                if reason.contains("429") {
                    self.live_fallback(
                        now,
                        format!("Hyperliquid answered 429 to the stream's connection ({reason}): treated as no room"),
                    );
                } else if flapping {
                    self.live_fallback(
                        now,
                        format!(
                            "the stream dropped {FLAP_LIMIT} times in 10 minutes (last: {reason})"
                        ),
                    );
                }
            }
        }
        // the word of the state follows the frame that changed it (an answer, a reconnect), not the
        // next tick: a view never says "connecting" beside streams the exchange has answered
        self.live_state_update(now);
    }

    /// One sentence for the panel.
    fn live_summary(&self) -> String {
        let live = &self.top.live;
        let period = self.top.engine.period_ms() / 1_000;
        let traders = self.top.engine.trader_count();
        let share = live.ledger.share();
        let streams = live.streams.len();
        let used = share.desk_users + streams;
        let why = live.reason.clone().unwrap_or_default();
        let setting = self.top.engine.settings();
        let live_max = setting.live_max.min(LIVE_MAX);
        match live.state {
            "off" if setting.live_fills && live_max == 0 => format!(
                "No trader is followed live (the setting is 0): every trader is read every {period} s."
            ),
            "off" => format!(
                "Live fills are off: every trader is read every {period} s."
            ),
            "fallback" => format!(
                "Live fills are paused, every trader is read every {period} s: {why}. Next try in {} min.",
                live.fallback_until.saturating_sub(self.top.clock(now_ms())).div_ceil(60_000)
            ),
            "unavailable" => format!(
                "None live, every trader is read every {period} s: {why}."
            ),
            "idle" => format!(
                "None live yet, every trader is read every {period} s: {why}."
            ),
            _ if traders > 0 && streams >= traders => format!(
                "All {streams} followed traders are live; their positions are still read every {period} s to confirm them. The exchange allows {ALLOWANCE} streamed accounts per IP and this desk uses {used}."
            ),
            // the setting is named when it is what holds the number down
            _ => format!(
                "{streams} of {} live{}; the rest are read every {period} s: the exchange allows {ALLOWANCE} streamed accounts per IP and this desk uses {used}.",
                live_max.min(traders),
                if streams >= live_max { " (the setting)" } else { "" }
            ),
        }
    }

    /// The `live` part of the Top traders view (docs/api-spec.md 3.31).
    pub(super) fn top_live_view(&self) -> Value {
        let live = &self.top.live;
        let share = live.ledger.share();
        let settings = self.top.engine.settings();
        let stats = self.top.engine.live_stats();
        let told: HashMap<Address, (usize, u64, u64, Option<u64>)> = self
            .top
            .engine
            .live_traders()
            .into_iter()
            .map(|(address, rank, messages, fills, last)| (address, (rank, messages, fills, last)))
            .collect();
        let streams: Vec<Value> = live
            .streams
            .iter()
            .map(|s| {
                let (rank, messages, fills, last) =
                    told.get(&s.address).copied().unwrap_or_default();
                json!({
                    "rank": rank,
                    "address": s.address,
                    "since_ms": s.since_ms,
                    "acked": s.acked,
                    "messages": messages,
                    "fills": fills,
                    "last_message_ms": last,
                })
            })
            .collect();
        let queue = &live.queue;
        let live_max = settings.live_max.min(LIVE_MAX);
        let room = room(share.desk_users, live_max);
        json!({
            "enabled": settings.live_fills,
            "state": live.state,
            "reason": live.reason,
            "summary": self.live_summary(),
            "streams": live.streams.len(),
            "acked": live.streams.iter().filter(|s| s.acked).count(),
            "max": LIVE_MAX,
            "max_setting": settings.live_max,
            "room": room,
            "allowance": ALLOWANCE,
            "reserve": reserve(live_max),
            "others_left": others_left(share.desk_users, live_max),
            "warning": others_warning(share.desk_users, live_max),
            "desk_users": share.desk_users,
            "desk_connections": share.connections,
            "used": share.desk_users + live.streams.len(),
            "connection_open": live.client.is_some(),
            "connected": live.connected,
            "last_rx_ms": live.client.as_ref().map(|c| c.last_rx_ms()).filter(|ms| *ms > 0),
            "retry_at_ms": (live.state == "fallback").then_some(live.fallback_until),
            "dropped": queue.dropped_fills(),
            "queue": {
                "frames": queue.len(),
                "fills": queue.held_fills(),
                "cap_fills": queue.cap_fills(),
                "pushed_fills": queue.pushed_fills(),
                "dropped_fills": queue.dropped_fills(),
                "dropped_control": queue.dropped_control(),
            },
            "counters": {
                "connections_opened": live.counters.opened,
                "connections_closed": live.counters.closed,
                "connects": live.counters.connects,
                "disconnects": live.counters.disconnects,
                "subscribed": live.counters.subscribed,
                "unsubscribed": live.counters.unsubscribed,
                "fallbacks": live.counters.fallbacks,
                "frames": live.counters.frames,
                "handled_fills": live.counters.handled_fills,
                "fills": stats.fills,
                "events": stats.events,
                "snapshots": stats.snapshots,
                "repeated": stats.repeated,
                "told_by_poll": stats.told_by_poll,
                "told_by_stream": stats.told_by_stream,
                "unattributed": stats.unattributed,
            },
            "traders": streams,
        })
    }

    /// The tail of the diagnostics line: how the streams stand, no address.
    pub(super) fn top_live_diagnostic(&self) -> String {
        let live = &self.top.live;
        let queue = &live.queue;
        format!(
            "live {} ({} streams, {} messages, {} dropped)",
            live.state,
            live.streams.len(),
            live.counters.frames,
            queue.dropped_fills()
        )
    }
}

/// `0xabcd..1234`.
fn short_address(address: &Address) -> String {
    let hex = address.to_hex();
    format!("{}..{}", &hex[..6], &hex[hex.len() - 4..])
}
