// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The mock's `userFills` of accounts other than the desk's own, as Top traders streams them: an
//! acknowledgement, a snapshot of `isSnapshot: true`, then the fills as they are made (by
//! [`MockExchange::taker_as`], which moves the trader's position too, or pushed by hand), and the
//! exchange's limit of unique users across user-specific subscriptions, answered with an `error`
//! frame as the exchange answers a subscription it will not take.
//!
//! The wording of that error is the mock's own: the exchange's text is not documented and the desk
//! treats any `error` frame that follows a subscription as a refusal.

use super::*;

/// What the mock keeps for the watched accounts.
pub(super) struct WatchState {
    /// the most unique users the exchange tracks across every connection (10)
    pub(super) cap: usize,
    /// subscriptions answered with an error for want of room
    pub(super) refused: u64,
    /// every (un)subscription of another account's fills: (address, true for subscribe)
    pub(super) log: Vec<(String, bool)>,
    /// what a new subscriber to an address gets first (wire rows)
    pub(super) snapshots: HashMap<String, Vec<Value>>,
    /// the position of a trader moves without a fill being pushed (a lost frame)
    pub(super) muted: bool,
}

impl Default for WatchState {
    fn default() -> Self {
        WatchState {
            cap: 10,
            refused: 0,
            log: Vec::new(),
            snapshots: HashMap::new(),
            muted: false,
        }
    }
}

impl Exchange {
    /// The unique users the exchange tracks now: the account for its own streams, every address
    /// somebody follows.
    fn tracked_users(&self) -> HashSet<String> {
        let mut users = HashSet::new();
        for conn in &self.conns {
            for sub in &conn.subs {
                match sub {
                    Sub::Watch(user) => {
                        users.insert(user.clone());
                    }
                    Sub::OrderUpdates | Sub::UserFills | Sub::UserFundings => {
                        users.insert(self.user.clone());
                    }
                    _ => {}
                }
            }
        }
        users
    }

    /// Whether subscribing to `sub` would pass the limit of unique users.
    pub(super) fn watch_refuses(&self, sub: &Sub) -> bool {
        let user = match sub {
            Sub::Watch(user) => user.clone(),
            Sub::OrderUpdates | Sub::UserFills | Sub::UserFundings => self.user.clone(),
            _ => return false,
        };
        let users = self.tracked_users();
        !users.contains(&user) && users.len() >= self.watch.cap
    }

    pub(super) fn watch_refusal(&mut self, subscription: &Value) -> Value {
        self.watch.refused += 1;
        json!({
            "channel": "error",
            "data": format!("Cannot track more than {} total users: {subscription}", self.watch.cap),
        })
    }

    /// Notes a subscription to another account's fills.
    pub(super) fn watch_note(&mut self, sub: &Sub, subscribe: bool) {
        if let Sub::Watch(user) = sub {
            self.watch.log.push((user.clone(), subscribe));
        }
    }

    pub(super) fn watch_snapshot(&self, user: &str) -> Value {
        let fills = self.watch.snapshots.get(user).cloned().unwrap_or_default();
        json!({ "channel": "userFills", "data": { "isSnapshot": true, "user": user, "fills": fills } })
    }

    /// Pushes the fills a request made for other accounts, one frame per account.
    pub(super) fn watch_flush(&mut self, watched: &[(String, Value)]) {
        let mut users: Vec<&String> = Vec::new();
        for (user, _) in watched {
            if !users.contains(&user) {
                users.push(user);
            }
        }
        for user in users {
            let fills: Vec<&Value> = watched
                .iter()
                .filter(|(u, _)| u == user)
                .map(|(_, fill)| fill)
                .collect();
            let frame = json!({ "channel": "userFills", "data": { "user": user, "fills": fills } });
            self.broadcast(&Sub::Watch(user.clone()), &frame);
        }
    }

    /// The wire row of a fill of another account: `start` is its position on the market just
    /// before it, `signed` the size it bought (positive) or sold.
    pub(super) fn watched_fill(
        coin: &str,
        px: Decimal,
        signed: Decimal,
        start: Decimal,
        tid: u64,
        time: u64,
    ) -> Value {
        wire_fill(
            coin,
            signed > Decimal::ZERO,
            px,
            signed.abs(),
            start,
            tid,
            time,
        )
    }
}

/// The row `userFills` carries for a fill (`WsFill`), with the `dir` the exchange would show.
pub(crate) fn wire_fill(
    coin: &str,
    buy: bool,
    px: Decimal,
    sz: Decimal,
    start: Decimal,
    tid: u64,
    time: u64,
) -> Value {
    let end = start + if buy { sz } else { -sz };
    let zero = Decimal::ZERO;
    let dir = if start.is_zero() {
        if buy {
            "Open Long"
        } else {
            "Open Short"
        }
    } else if (start > zero) == (end > zero) && !end.is_zero() {
        match (start > zero, end.abs() > start.abs()) {
            (true, true) => "Open Long",
            (true, false) => "Close Long",
            (false, true) => "Open Short",
            (false, false) => "Close Short",
        }
    } else if end.is_zero() {
        if start > zero {
            "Close Long"
        } else {
            "Close Short"
        }
    } else if start > zero {
        "Long > Short"
    } else {
        "Short > Long"
    };
    json!({
        "coin": coin, "px": text(px), "sz": text(sz), "side": if buy { "B" } else { "A" },
        "time": time, "startPosition": text(start), "dir": dir, "closedPnl": "0.0",
        "hash": hash(tid), "oid": tid, "crossed": true, "fee": "0.0", "tid": tid, "feeToken": "USDC",
    })
}

/// A `wire_fill` row from the texts a test writes; the fill's time is now.
pub(crate) fn watched_row(
    coin: &str,
    buy: bool,
    px: &str,
    sz: &str,
    start: &str,
    tid: u64,
) -> Value {
    wire_fill(coin, buy, dec(px), dec(sz), dec(start), tid, now_ms())
}

impl MockExchange {
    /// The addresses whose fills somebody follows now (lowercase, sorted).
    pub(crate) fn watchers(&self) -> Vec<String> {
        let exchange = lock(&self.shared);
        let mut users: Vec<String> = exchange
            .conns
            .iter()
            .flat_map(|c| c.subs.iter())
            .filter_map(|sub| match sub {
                Sub::Watch(user) => Some(user.clone()),
                _ => None,
            })
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        users.sort();
        users
    }

    /// Every subscription to another account's fills and every unsubscription, in order.
    pub(crate) fn watch_log(&self) -> Vec<(String, bool)> {
        lock(&self.shared).watch.log.clone()
    }

    /// Subscriptions the mock answered with an error for want of room.
    pub(crate) fn watch_refusals(&self) -> u64 {
        lock(&self.shared).watch.refused
    }

    /// The exchange tracks at most `cap` unique users (it is 10; a test may make it smaller to
    /// see a refusal).
    pub(crate) fn set_user_cap(&self, cap: usize) {
        lock(&self.shared).watch.cap = cap;
    }

    /// What a new subscriber to `user`'s fills is sent first (wire rows).
    pub(crate) fn set_watch_snapshot(&self, user: &str, rows: Vec<Value>) {
        lock(&self.shared)
            .watch
            .snapshots
            .insert(user.to_ascii_lowercase(), rows);
    }

    /// While muted, [`MockExchange::taker_as`] moves a trader's position and pushes no fill.
    pub(crate) fn mute_watch(&self, muted: bool) {
        lock(&self.shared).watch.muted = muted;
    }

    /// Pushes these fills (wire rows) to the followers of `user` as a streaming message.
    pub(crate) fn push_watch(&self, user: &str, fills: Vec<Value>) {
        let user = user.to_ascii_lowercase();
        let mut exchange = lock(&self.shared);
        let frame = json!({ "channel": "userFills", "data": { "user": user, "fills": fills } });
        exchange.broadcast(&Sub::Watch(user), &frame);
    }

    /// The server closes every connection that follows another account's fills.
    pub(crate) fn kick_watchers(&self) {
        let exchange = lock(&self.shared);
        for conn in &exchange.conns {
            if conn.subs.iter().any(|s| matches!(s, Sub::Watch(_))) {
                let _ = conn.tx.send((0, KICK.to_string()));
            }
        }
    }

    /// WebSocket connections open now.
    pub(crate) fn connections(&self) -> usize {
        lock(&self.shared).conns.len()
    }
}
