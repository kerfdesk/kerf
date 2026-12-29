// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! REST client for the `/info` (public, unsigned) and `/exchange` (signed) endpoints.

use crate::actions::Action;
use crate::px;
use crate::signing::{sign_l1_action, Address, Signature, Wallet};
use crate::{now_ms, Error, Network, Result};
use rust_decimal::Decimal;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::str::FromStr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, Default, PartialEq, serde::Serialize)]
pub struct ExecTiming {
    /// microseconds spent hashing and signing locally
    pub sign_us: u64,
    /// milliseconds from sending the request to receiving the exchange's answer
    pub ack_ms: f64,
    /// microseconds from the start of the signing to the request leaving
    pub send_us: u64,
    /// the nonce the action was signed with
    pub nonce: u64,
}

/// The outcome of one element of an `order` / `batchModify` / `cancel` action.
#[derive(Debug, Clone, PartialEq)]
pub enum OrderStatus {
    Resting {
        oid: u64,
    },
    Filled {
        oid: u64,
        total_sz: Decimal,
        avg_px: Decimal,
    },
    /// Cancel succeeded.
    Success,
    Error(String),
    Other(Value),
}

#[derive(Debug, Clone, PartialEq)]
pub struct ExchangeResponse {
    pub statuses: Vec<OrderStatus>,
    pub raw: Value,
}

/// Request body for `/exchange`, signed.
#[derive(Debug, Clone)]
pub struct SignedAction {
    pub body: Value,
    pub nonce: u64,
    pub sign_us: u64,
}

/// Hyperliquid wants nonces that are unique per signer and close to the current time in
/// milliseconds; a strictly increasing clock gives both, also under concurrency.
#[derive(Debug, Default)]
pub struct NonceSource(AtomicU64);

/// The nonces of one signer, shared by everything in this process that signs with its key: the
/// core of each account (a switch starts a new one while the old one still cancels), the master's
/// sub-accounts traded by the same agent, the paper core's throw-away key and the command-line
/// checks. Hyperliquid refuses a nonce it has seen from that signer, and one below the lowest of
/// the 100 highest it keeps; two sources for one key could hand out the same millisecond twice.
pub fn nonces_for(signer: &Address) -> Arc<NonceSource> {
    static POOL: OnceLock<Mutex<HashMap<Address, Arc<NonceSource>>>> = OnceLock::new();
    POOL.get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .entry(*signer)
        .or_default()
        .clone()
}

impl NonceSource {
    pub fn next(&self) -> u64 {
        let now = now_ms();
        let mut last = self.0.load(Ordering::Relaxed);
        loop {
            let candidate = now.max(last + 1);
            match self
                .0
                .compare_exchange_weak(last, candidate, Ordering::SeqCst, Ordering::Relaxed)
            {
                Ok(_) => return candidate,
                Err(actual) => last = actual,
            }
        }
    }
}

/// Signs an L1 action and assembles the `/exchange` request body. Pure CPU work, no I/O. The
/// action has no expiry: see [`sign_action_expiring`].
pub fn sign_action(
    wallet: &Wallet,
    action: &Action,
    vault_address: Option<&Address>,
    nonce: u64,
    network: Network,
) -> Result<SignedAction> {
    sign_action_expiring(wallet, action, vault_address, nonce, None, network)
}

/// [`sign_action`] with `expires_after` (ms, the exchange's clock): the exchange rejects the
/// action if it arrives after that time, and its documentation says that actions "consume 5x the
/// usual address-based rate limit when canceled due to a stale `expiresAfter` field" (exchange
/// endpoint, "Expires After"). The expiry is part of what is signed and is sent next to `nonce` as
/// `expiresAfter`, as the official SDK does; without one the key is absent from the body.
pub fn sign_action_expiring(
    wallet: &Wallet,
    action: &Action,
    vault_address: Option<&Address>,
    nonce: u64,
    expires_after: Option<u64>,
    network: Network,
) -> Result<SignedAction> {
    // The last gate before a signature: an order whose price or size is zero (a missing or
    // non-finite number reads as zero) is never signed, whoever built it.
    if let Some(bad) = action.bad_number() {
        return Err(Error::Invalid(format!("order not signed: {bad}")));
    }
    let started = Instant::now();
    let signature = sign_l1_action(wallet, action, vault_address, nonce, expires_after, network)?;
    let sign_us = started.elapsed().as_micros() as u64;
    let mut body = json!({
        "action": action,
        "nonce": nonce,
        "signature": signature,
        "vaultAddress": vault_address.map(|a| a.to_hex()),
    });
    if let Some(expires_after) = expires_after {
        body["expiresAfter"] = json!(expires_after);
    }
    Ok(SignedAction {
        body,
        nonce,
        sign_us,
    })
}

/// The REST weight this process has spent on each API host in the last minute. Hyperliquid
/// limits it per IP address (1200 a minute), not per wallet: every desk of a Multi-Account Desk
/// that runs in this process draws on the same allowance, so it is counted in one place.
/// The exchange's last answer of the reads that change slowly, whoever in the program asked: a bot that starts reads the
/// lists of markets the desk has just read itself.
pub mod kept {
    use serde_json::Value;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex, OnceLock, PoisonError};

    pub const KINDS: [&str; 7] = [
        "meta",
        "spotMeta",
        "perpDexs",
        "exchangeStatus",
        "metaAndAssetCtxs",
        "spotMetaAndAssetCtxs",
        "allMids",
    ];

    type Answers = Mutex<HashMap<String, (u64, Arc<str>)>>;
    fn answers() -> &'static Answers {
        static KEPT: OnceLock<Answers> = OnceLock::new();
        KEPT.get_or_init(Default::default)
    }

    /// `"dex": ""` is the main exchange, as no `dex` at all.
    pub(super) fn key(host: &str, body: &Value) -> Option<String> {
        let kind = body.get("type")?.as_str()?;
        let dex = body.get("dex").and_then(Value::as_str).unwrap_or("");
        KINDS
            .contains(&kind)
            .then(|| format!("{host}|{kind}|{dex}"))
    }

    pub(super) fn note(host: &str, body: &Value, text: &str, now: u64) {
        if let Some(key) = key(host, body) {
            let mut kept = answers().lock().unwrap_or_else(PoisonError::into_inner);
            if kept.len() > 256 {
                kept.clear();
            }
            kept.insert(key, (now, Arc::from(text)));
        }
    }

    /// The last answer, when it is not older than `max_ms`.
    pub fn last(host: &str, body: &Value, max_ms: u64, now: u64) -> Option<Value> {
        let (_, text) = answers()
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&key(host, body)?)
            .filter(|(at, _)| now.saturating_sub(*at) < max_ms)
            .cloned()?;
        serde_json::from_str(&text).ok()
    }
}

/// One read of a kind the desk keeps ([`kept`]) on its way: whoever asks the same meanwhile (the desk's own start, a
/// bot loading its markets) waits for its answer instead of sending it again. The exchange sees it once, its weight once.
mod shared {
    use serde_json::Value;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex, OnceLock, PoisonError};

    /// The answer, or the error's words (`None`: a 429).
    pub(super) type Answer = Result<Value, Option<String>>;
    pub(super) type Cell = Arc<tokio::sync::OnceCell<Answer>>;

    fn cells() -> &'static Mutex<HashMap<String, Cell>> {
        static CELLS: OnceLock<Mutex<HashMap<String, Cell>>> = OnceLock::new();
        CELLS.get_or_init(Default::default)
    }

    pub(super) fn cell(key: &str) -> Cell {
        cells()
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(key.to_string())
            .or_default()
            .clone()
    }

    /// The read answered: the next one goes out again.
    pub(super) fn done(key: &str, cell: &Cell) {
        let mut all = cells().lock().unwrap_or_else(PoisonError::into_inner);
        if all.get(key).is_some_and(|c| Arc::ptr_eq(c, cell)) {
            all.remove(key);
        }
    }

    pub(super) fn on_its_way(key: &str) -> bool {
        cells()
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .contains_key(key)
    }
}

/// How old an answer of the lists of markets (`metaAndAssetCtxs`, `perpDexs`) a discovery takes from the copy: the core
/// started again on the move to LIVE read every dex again seconds after the first core had (RC7, 20.12: 11 reads of 20).
/// The prices in it are replaced by the contexts' stream within the second.
pub const DISCOVERY_KEPT_MS: u64 = 15_000;

fn handed_over() -> &'static std::sync::Mutex<std::collections::HashMap<String, u64>> {
    static UNTIL: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, u64>>> =
        std::sync::OnceLock::new();
    UNTIL.get_or_init(Default::default)
}

/// How long the exchange has to answer the history of a chart, from the moment it was asked.
pub const CHART_ANSWER: std::time::Duration = std::time::Duration::from_secs(8);

/// An answer slower than this is a poor measure of the exchange's clock.
const CLOCK_ANSWER_MS: f64 = 5_000.0;

/// The words for a request that got no answer.
fn unanswered(e: &reqwest::Error, kind: &str, haste: Haste) -> Error {
    if haste == Haste::Chart && e.is_timeout() {
        let secs = CHART_ANSWER.as_secs();
        return Error::Http(format!("Hyperliquid did not answer {kind} within {secs} s"));
    }
    Error::Http(e.to_string())
}

/// How a request goes to the door of the reads.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Haste {
    /// waits for room in the share of the minute the reads may fill
    Read,
    /// the history of a chart on the screen: the same share as the other reads, and the first of them
    Chart,
    /// the orders and the fills of a LIVE desk: they have room the other reads leave
    Money,
    /// the open orders a LIVE desk does not know yet (a start, a gap of the stream), on the dexes it trades on: past all
    /// of these, and short of the looks at the positions
    Look,
    /// a person waits for it: a larger share
    Awaited,
    /// a stop or a bot's way out waits for it, and it is small: past the other reads, as far as FLATTEN ALL keeps its room
    Position,
    /// an exit waits for it: does not wait
    Exit,
}

pub mod ip_weight {
    use std::collections::{HashMap, VecDeque};
    use std::sync::atomic::AtomicU64;
    use std::sync::{Mutex, OnceLock, PoisonError};

    /// Hyperliquid's REST allowance of one IP address, in weight per minute.
    pub const CAP_PER_MIN: u32 = 1_200;

    static CAP: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(CAP_PER_MIN);

    /// This process's share of the allowance: all of it, unless another process of KERF on the
    /// same address (a sandbox) reads too.
    pub fn cap() -> u32 {
        CAP.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn set_cap(cap: u32) {
        CAP.store(
            cap.clamp(60, CAP_PER_MIN),
            std::sync::atomic::Ordering::Relaxed,
        );
    }
    const WINDOW_MS: u64 = 60_000;

    /// (when it left, its weight, what it was: its place in `Meters::kinds`, with [`EXTRA`] set
    /// on what an answer added to its request)
    type Spent = VecDeque<(u64, u32, u16)>;
    /// Marks the weight an answer added: it counts for its request's kind and is no request.
    const EXTRA: u16 = 0x8000;

    /// What a request is counted as when nothing names it (and past [`MAX_KINDS`]).
    pub const OTHER: &str = "other";
    /// The kinds are the `type` of the desk's own requests: a few dozen. The bound is for a body
    /// that is not the desk's.
    const MAX_KINDS: usize = 256;

    struct Meters {
        hosts: HashMap<String, Spent>,
        /// every kind of request seen so far; `kinds[0]` is [`OTHER`]
        kinds: Vec<String>,
    }

    impl Meters {
        fn kind_id(&mut self, kind: &str) -> u16 {
            if let Some(at) = self.kinds.iter().position(|known| known == kind) {
                return at as u16;
            }
            if self.kinds.len() >= MAX_KINDS {
                return 0;
            }
            self.kinds.push(kind.to_string());
            (self.kinds.len() - 1) as u16
        }
    }

    fn meters() -> &'static Mutex<Meters> {
        static METERS: OnceLock<Mutex<Meters>> = OnceLock::new();
        METERS.get_or_init(|| {
            Mutex::new(Meters {
                hosts: HashMap::new(),
                kinds: vec![OTHER.to_string()],
            })
        })
    }

    fn trim(spent: &mut Spent, now: u64) {
        while spent
            .front()
            .is_some_and(|(at, _, _)| at + WINDOW_MS <= now)
        {
            spent.pop_front();
        }
    }

    /// A request of `weight` goes to `host` now.
    pub fn note(host: &str, weight: u32, now: u64) {
        note_kind(host, OTHER, weight, now);
    }

    /// A request of `weight` goes to `host` now; `kind` says what it is ([`kind_of`]).
    pub fn note_kind(host: &str, kind: &str, weight: u32, now: u64) {
        note_sample(host, kind, weight, now, 0);
    }

    /// The answer to a request of `kind` was long ([`extra_weight_of`]): `weight` more for the
    /// request already counted.
    pub fn note_extra(host: &str, kind: &str, weight: u32, now: u64) {
        note_sample(host, kind, weight, now, EXTRA);
    }

    fn note_sample(host: &str, kind: &str, weight: u32, now: u64, mark: u16) {
        let mut meters = meters().lock().unwrap_or_else(PoisonError::into_inner);
        let kind = meters.kind_id(kind) | mark;
        let spent = meters.hosts.entry(host.to_string()).or_default();
        trim(spent, now);
        // `now` was read before the lock: two threads may come here a millisecond out of order, and
        // `trim` takes samples off the front only
        let place = spent.partition_point(|(at, _, _)| *at <= now);
        spent.insert(place, (now, weight, kind));
    }

    /// (owner 20.12, broker (a)) A request counted at `estimate` when it left at `at` cost `actual`:
    /// less, and its sample is made `actual` (the minute's room comes back); more, and the
    /// difference is weight its answer added ([`note_extra`]). A sample already out of the window
    /// is left alone.
    pub fn settle(host: &str, kind: &str, at: u64, estimate: u32, actual: u32, now: u64) {
        if actual > estimate {
            note_extra(host, kind, actual - estimate, now);
            return;
        }
        if actual == estimate {
            return;
        }
        let mut meters = meters().lock().unwrap_or_else(PoisonError::into_inner);
        let id = meters.kind_id(kind);
        let Some(spent) = meters.hosts.get_mut(host) else {
            return;
        };
        trim(spent, now);
        if let Some(sample) = spent
            .iter_mut()
            .find(|(when, weight, k)| *when == at && *weight == estimate && *k == id)
        {
            sample.1 = actual;
        }
    }

    /// The weight sent to `host` in the last minute, by every client of this process.
    pub fn used(host: &str, now: u64) -> u32 {
        let mut meters = meters().lock().unwrap_or_else(PoisonError::into_inner);
        let Some(spent) = meters.hosts.get_mut(host) else {
            return 0;
        };
        trim(spent, now);
        spent.iter().map(|(_, weight, _)| weight).sum()
    }

    /// What the last minute's weight on `host` went to: (kind, weight, requests), the heaviest
    /// first. What an answer added to its request ([`extra_weight_of`]) is weight of that kind
    /// and no request of its own.
    pub fn by_kind(host: &str, now: u64) -> Vec<(String, u32, u32)> {
        let mut meters = meters().lock().unwrap_or_else(PoisonError::into_inner);
        let Meters { hosts, kinds } = &mut *meters;
        let Some(spent) = hosts.get_mut(host) else {
            return Vec::new();
        };
        trim(spent, now);
        // (weight, requests, anything counted)
        let mut sums: Vec<(u32, u32, bool)> = vec![(0, 0, false); kinds.len()];
        for (_, weight, kind) in spent.iter() {
            let sum = &mut sums[(*kind & !EXTRA) as usize];
            sum.0 += weight;
            sum.1 += u32::from(*kind & EXTRA == 0);
            sum.2 = true;
        }
        let mut out: Vec<(String, u32, u32)> = kinds
            .iter()
            .zip(sums)
            .filter(|(_, (_, _, counted))| *counted)
            .map(|(kind, (weight, requests, _))| (kind.clone(), weight, requests))
            .collect();
        out.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        out
    }

    /// The requests still counted for `host`: (when it left, its weight), oldest first (tests).
    #[cfg(any(test, feature = "test-endpoints"))]
    pub fn samples(host: &str) -> Vec<(u64, u32)> {
        let meters = meters().lock().unwrap_or_else(PoisonError::into_inner);
        meters
            .hosts
            .get(host)
            .map(|spent| spent.iter().map(|(at, weight, _)| (*at, *weight)).collect())
            .unwrap_or_default()
    }

    /// What a request is, for [`by_kind`]: the `type` of an `/info` read, the action's of an
    /// `/exchange` request (the two never share a name).
    pub fn kind_of<'a>(path: &str, body: &'a serde_json::Value) -> &'a str {
        let kind = if path.contains("exchange") {
            body["action"]["type"].as_str()
        } else {
            body["type"].as_str()
        };
        kind.unwrap_or(OTHER)
    }

    /// The share of the allowance that reads may fill, the desk's and a bot's alike (a bot has
    /// its own, lower share as well): the rest of the minute is kept for orders and cancels, which
    /// never wait, so the address stays under Hyperliquid's allowance with room for an exit.
    /// What is above it, up to `POSITIONS_SHARE_PCT`, is for the smallest reads that guard money: the positions of a desk
    /// that starts (28 on eleven dexes), its open orders on the main dex (20) and the looks of a desk beside it.
    pub const READ_SHARE_PCT: u32 = 63;

    /// The share of the reads that are not about money while a LIVE desk lives. What is between it and `READ_SHARE_PCT` is
    /// for its orders and its fills after a gap: they waited half a minute behind charts and funding (25.12).
    pub const LIVE_SHARE_PCT: u32 = 59;

    /// The share that the reads a person waits for may fill: an account and its approvals cost 160, and waited a minute
    /// behind the lists of markets when a wallet was connected. A PAPER desk only: it has no exit to make on the exchange,
    /// and a LIVE one keeps all that the reads leave.
    pub const AWAITED_SHARE_PCT: u32 = 90;

    /// The share of a LIVE desk's looks at its positions (a stop takes its size from them, 4 of weight on one dex) and at
    /// what is left of a bot on its way out (22 on one dex): a start fills the minute to `READ_SHARE_PCT` by itself, and
    /// both waited until it was over (LIVE, 25.12). Nothing goes higher: FLATTEN ALL asks up to 300 on eleven dexes.
    pub const POSITIONS_SHARE_PCT: u32 = 75;

    /// How far the first look at the open orders goes after a start or a gap of the stream. The room above it is the positions' alone, a dozen
    /// looks: when that look went as far as they do, a second LIVE desk that started in a full minute took it all, and the
    /// first one saw its own fill 50 s later, and so did its stop (25.12).
    pub const LOOK_SHARE_PCT: u32 = 73;

    /// A read that waits for room; it leaves the list when it goes or is given up.
    pub(super) struct Waits(u64);

    /// (which read, where to, when it goes)
    fn queue() -> &'static Mutex<Vec<(u64, String, u64)>> {
        static QUEUE: OnceLock<Mutex<Vec<(u64, String, u64)>>> = OnceLock::new();
        QUEUE.get_or_init(Default::default)
    }

    impl Drop for Waits {
        fn drop(&mut self) {
            let mut queue = queue().lock().unwrap_or_else(PoisonError::into_inner);
            queue.retain(|(id, _, _)| *id != self.0);
        }
    }

    /// The read waits until `until`; `had`: its place from before.
    pub(super) fn waits(host: &str, until: u64, had: Option<Waits>) -> Waits {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        drop(had);
        let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let mut queue = queue().lock().unwrap_or_else(PoisonError::into_inner);
        queue.push((id, host.to_string(), until));
        Waits(id)
    }

    /// How many reads to `host` wait, and in how many ms the first of them goes.
    pub fn waiting(host: &str, now: u64) -> Option<(usize, u64)> {
        let queue = queue().lock().unwrap_or_else(PoisonError::into_inner);
        let mine = queue.iter().filter(|(_, to, _)| to == host);
        let next = mine.clone().map(|(_, _, until)| *until).min()?;
        Some((mine.count(), next.saturating_sub(now)))
    }

    /// When the log last said that reads wait, and that the exchange refused a request.
    pub(super) static SAID_WAITS: AtomicU64 = AtomicU64::new(0);
    pub(super) static SAID_REFUSED: AtomicU64 = AtomicU64::new(0);

    /// Whether the log says it now: once in ten seconds, however many reads wait or are refused.
    pub(super) fn say_now(last: &AtomicU64, now: u64) -> bool {
        let relaxed = std::sync::atomic::Ordering::Relaxed;
        let said = last.load(relaxed);
        now.saturating_sub(said) >= 10_000
            && last.compare_exchange(said, now, relaxed, relaxed).is_ok()
    }

    tokio::task_local! {
        /// whether the read of this scope waits for room, so that it has not been sent
        static QUEUED: std::cell::Cell<bool>;
        /// when the read of this scope left the desk
        static LEFT: std::cell::Cell<Option<(std::time::Instant, u64)>>;
    }

    /// `read` (one read) and when it left the desk, by both clocks: what it waited for room before is not the exchange's.
    pub(super) async fn timed<F: std::future::Future>(
        read: F,
    ) -> (F::Output, Option<(std::time::Instant, u64)>) {
        let watched = async {
            let ended = read.await;
            (ended, LEFT.with(std::cell::Cell::get))
        };
        LEFT.scope(std::cell::Cell::new(None), watched).await
    }

    pub(super) fn note_left(at_ms: u64) {
        let _ = LEFT.try_with(|left| left.set(Some((std::time::Instant::now(), at_ms))));
    }

    /// `read` (one read, with its deadline) and whether it was still waiting for room when it ended: then Hyperliquid was
    /// not asked, and its silence is not to be told.
    pub async fn or_queued<F: std::future::Future>(read: F) -> (F::Output, bool) {
        let watched = async {
            let ended = read.await;
            (ended, QUEUED.with(std::cell::Cell::get))
        };
        QUEUED.scope(std::cell::Cell::new(false), watched).await
    }

    pub(super) fn note_queued(waits: bool) {
        let _ = QUEUED.try_with(|queued| queued.set(waits));
    }

    /// The LIVE desks of this process that trade on each host, those in the background with them.
    fn live_desks() -> &'static Mutex<HashMap<String, usize>> {
        static DESKS: OnceLock<Mutex<HashMap<String, usize>>> = OnceLock::new();
        DESKS.get_or_init(Default::default)
    }

    /// A LIVE desk lives: until it is gone nobody takes the room its exits go through, a PAPER desk on the screen while
    /// it trades in the background neither. The meter is one for the whole process.
    pub struct ExitRoom(String);

    impl ExitRoom {
        pub fn keep(host: &str) -> ExitRoom {
            let mut desks = live_desks().lock().unwrap_or_else(PoisonError::into_inner);
            *desks.entry(host.to_string()).or_default() += 1;
            ExitRoom(host.to_string())
        }
    }

    impl Drop for ExitRoom {
        fn drop(&mut self) {
            let mut desks = live_desks().lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(count) = desks.get_mut(&self.0) {
                *count = count.saturating_sub(1);
            }
        }
    }

    fn live(host: &str) -> bool {
        let desks = live_desks().lock().unwrap_or_else(PoisonError::into_inner);
        desks.get(host).is_some_and(|count| *count > 0)
    }

    /// The share of the minute a read a person waits for may fill now.
    pub(super) fn awaited_share(host: &str) -> u32 {
        if live(host) {
            LIVE_SHARE_PCT
        } else {
            AWAITED_SHARE_PCT
        }
    }

    /// The share of the minute the other reads may fill now.
    pub fn read_share(host: &str) -> u32 {
        if live(host) {
            LIVE_SHARE_PCT
        } else {
            READ_SHARE_PCT
        }
    }

    /// (host, the weight kept, until when)
    fn debts() -> &'static Mutex<HashMap<String, (u32, u64)>> {
        static DEBTS: OnceLock<Mutex<HashMap<String, (u32, u64)>>> = OnceLock::new();
        DEBTS.get_or_init(Default::default)
    }

    /// Reads of this weight that matter are owed until then (a LIVE desk left some of its open orders for later): when
    /// the minute has room again the other reads leave them that much of it. Two dozen of those that waited took it all
    /// at once, and the orders waited for one more minute. A weight of 0: the debt is paid.
    pub fn owe(host: &str, weight: u32, until: u64) {
        let mut debts = debts().lock().unwrap_or_else(PoisonError::into_inner);
        match weight {
            0 => debts.remove(host),
            _ => debts.insert(host.to_string(), (weight, until)),
        };
    }

    pub(super) fn owed(host: &str, now: u64) -> u32 {
        let debts = debts().lock().unwrap_or_else(PoisonError::into_inner);
        let debt = debts.get(host).filter(|(_, until)| now < *until);
        debt.map_or(0, |(weight, _)| *weight)
    }

    /// (which read, where to, its weight)
    fn charts() -> &'static Mutex<Vec<(u64, String, u32)>> {
        static CHARTS: OnceLock<Mutex<Vec<(u64, String, u32)>>> = OnceLock::new();
        CHARTS.get_or_init(Default::default)
    }

    /// The history of a chart on the screen waits for room: until it has gone (or is given up) the other reads leave it
    /// that much of their share. It takes nothing from the reads about money, whose shares are higher.
    pub struct ChartFirst(u64);

    impl ChartFirst {
        pub(super) fn keep(host: &str, weight: u32) -> ChartFirst {
            static NEXT: AtomicU64 = AtomicU64::new(1);
            let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let mut charts = charts().lock().unwrap_or_else(PoisonError::into_inner);
            charts.push((id, host.to_string(), weight));
            ChartFirst(id)
        }
    }

    impl Drop for ChartFirst {
        fn drop(&mut self) {
            let mut charts = charts().lock().unwrap_or_else(PoisonError::into_inner);
            charts.retain(|(id, _, _)| *id != self.0);
        }
    }

    /// What the other reads leave for the charts that wait: a few of them at most, however many tabs are open.
    pub(super) fn charts_wait(host: &str) -> u32 {
        let charts = charts().lock().unwrap_or_else(PoisonError::into_inner);
        let mine = charts.iter().filter(|(_, to, _)| to == host);
        mine.map(|(_, _, weight)| weight).sum::<u32>().min(80)
    }

    /// Whether reads of this weight fit now below the share of the reads (`READ_SHARE_PCT`).
    pub fn fits(host: &str, weight: u32, now: u64) -> bool {
        used(host, now) + weight <= cap() * READ_SHARE_PCT / 100
    }

    /// Whether the minute is so far spent that a desk is to spare its own reads.
    pub fn crowded(host: &str, now: u64) -> bool {
        used(host, now) >= cap() * 60 / 100
    }

    /// Loopback hosts whose reads a test wants paced as the exchange's.
    fn paced_hosts() -> &'static Mutex<Vec<String>> {
        static HOSTS: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
        HOSTS.get_or_init(|| Mutex::new(Vec::new()))
    }

    /// Whether reads to `host` wait for room: a loopback host (a mock exchange of the tests) has
    /// no allowance to run out of, unless a test asks for the pacing on it.
    pub fn paced(host: &str) -> bool {
        let loopback = host.contains("://127.0.0.1") || host.contains("://localhost");
        !loopback
            || paced_hosts()
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .iter()
                .any(|h| h == host)
    }

    /// Tests: pace reads to this loopback host (a mock exchange) as to the exchange.
    #[cfg(any(test, feature = "test-endpoints"))]
    pub fn pace_host(host: &str) {
        paced_hosts()
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(host.trim_end_matches('/').to_string());
    }

    /// A read of `weight` and `kind` to `host`, if it fits under `limit` now: then it is counted
    /// (`None`), in the same step as the look, so two reads at once cannot both take the last room.
    /// Else nothing is counted and the answer is the milliseconds to wait. A read heavier than
    /// `limit` goes when the minute is empty.
    pub fn take(host: &str, kind: &str, weight: u32, limit: u32, now: u64) -> Option<u64> {
        let mut meters = meters().lock().unwrap_or_else(PoisonError::into_inner);
        let id = meters.kind_id(kind);
        let spent = meters.hosts.entry(host.to_string()).or_default();
        trim(spent, now);
        let mut total: u32 = spent.iter().map(|(_, w, _)| w).sum();
        if total == 0 || total + weight <= limit {
            let place = spent.partition_point(|(at, _, _)| *at <= now);
            spent.insert(place, (now, weight, id));
            return None;
        }
        for (at, w, _) in spent.iter() {
            total = total.saturating_sub(*w);
            if total == 0 || total + weight <= limit {
                return Some((at + WINDOW_MS).saturating_sub(now).max(50));
            }
        }
        Some(WINDOW_MS)
    }

    /// How long until a request of `weight` fits under `limit` (a share of the allowance) on
    /// `host`: `None` if it fits now, else the milliseconds until enough of the last minute's
    /// weight has left the window.
    pub fn wait_for(host: &str, weight: u32, limit: u32, now: u64) -> Option<u64> {
        let mut meters = meters().lock().unwrap_or_else(PoisonError::into_inner);
        let spent = meters.hosts.get_mut(host)?;
        trim(spent, now);
        let mut total: u32 = spent.iter().map(|(_, w, _)| w).sum();
        if total + weight <= limit {
            return None;
        }
        for (at, w, _) in spent.iter() {
            total = total.saturating_sub(*w);
            if total + weight <= limit {
                return Some((at + WINDOW_MS).saturating_sub(now).max(50));
            }
        }
        Some(WINDOW_MS)
    }

    /// The same for the exchange host this process has asked most: all desks of a process share
    /// one address whatever the host. A loopback host (a mock exchange of the tests) is no
    /// exchange and has no allowance to run out of.
    pub fn busiest(now: u64) -> u32 {
        let mut meters = meters().lock().unwrap_or_else(PoisonError::into_inner);
        meters
            .hosts
            .iter_mut()
            .filter(|(host, _)| !host.contains("://127.0.0.1") && !host.contains("://localhost"))
            .map(|(_, spent)| {
                trim(spent, now);
                spent.iter().map(|(_, weight, _)| weight).sum::<u32>()
            })
            .max()
            .unwrap_or(0)
    }

    /// What Hyperliquid charges the address for a request when it is sent: an `/exchange` action
    /// 1 + one per 40 orders, cancels or modifies of its batch; an `/info` read 2 for the light
    /// ones, 60 for `userRole`, 20 for the rest. What the answer adds is [`extra_weight_of`].
    pub fn weight_of(path: &str, body: &serde_json::Value) -> u32 {
        if path.contains("exchange") {
            let action = &body["action"];
            let batch = ["orders", "cancels", "modifies"]
                .iter()
                .filter_map(|key| action[*key].as_array().map(Vec::len))
                .max()
                .unwrap_or(0);
            return 1 + (batch / 40) as u32;
        }
        match body["type"].as_str() {
            Some(
                "l2Book"
                | "allMids"
                | "clearinghouseState"
                | "orderStatus"
                | "spotClearinghouseState"
                | "exchangeStatus",
            ) => 2,
            Some("userRole") => 60,
            // (owner 20.12) counted before it goes: 20 and one for every 60 candles of the range asked
            Some("candleSnapshot") => 20 + candles_asked(body) / 60,
            _ => 20,
        }
    }

    /// The length of a candle interval of Hyperliquid (`1m` ... `1M`), in ms.
    pub fn interval_ms(interval: &str) -> Option<u64> {
        const M: u64 = 60_000;
        Some(match interval {
            "1m" => M,
            "3m" => 3 * M,
            "5m" => 5 * M,
            "15m" => 15 * M,
            "30m" => 30 * M,
            "1h" => 60 * M,
            "2h" => 120 * M,
            "4h" => 240 * M,
            "8h" => 480 * M,
            "12h" => 720 * M,
            "1d" => 1_440 * M,
            "3d" => 4_320 * M,
            "1w" => 10_080 * M,
            "1M" => 43_200 * M,
            _ => return None,
        })
    }

    /// The candles a `candleSnapshot` can return: its range over its interval (the last one open included), 5000 at most.
    /// A range that reaches past now (a library asks `since + limit` candles) has none there yet: it ends now.
    pub fn candles_asked(body: &serde_json::Value) -> u32 {
        let req = &body["req"];
        let Some(step) = req["interval"].as_str().and_then(interval_ms) else {
            return 0;
        };
        let start = req["startTime"].as_u64().unwrap_or(0);
        let now = crate::now_ms();
        let end = req["endTime"].as_u64().map_or(now, |end| end.min(now));
        (end.saturating_sub(start) / step + 1).min(5_000) as u32
    }

    /// (owner 20.12, broker (a)) What a request cost once its answer is here: what it was counted at
    /// ([`weight_of`]) and what the answer added; a `candleSnapshot` 20 and one for every 60 candles
    /// it returned, which may be fewer than its estimate (a range before the market's first candle).
    pub fn actual_weight_of(
        path: &str,
        body: &serde_json::Value,
        answer: &serde_json::Value,
    ) -> u32 {
        if !path.contains("exchange") && body["type"].as_str() == Some("candleSnapshot") {
            return 20 + answer.as_array().map_or(0, Vec::len) as u32 / 60;
        }
        weight_of(path, body) + extra_weight_of(path, body, answer)
    }

    /// What the answer of an `/info` read adds to its weight: one for every 20 items it returns
    /// (fills, funding rows, trades, historical orders, TWAP slices, staking history), one for
    /// every 60 candles. Known only once the answer is here, and charged then.
    pub fn extra_weight_of(
        path: &str,
        body: &serde_json::Value,
        answer: &serde_json::Value,
    ) -> u32 {
        if path.contains("exchange") {
            return 0;
        }
        let per = match body["type"].as_str() {
            Some(
                "recentTrades"
                | "historicalOrders"
                | "userFills"
                | "userFillsByTime"
                | "fundingHistory"
                | "userFunding"
                | "nonUserFundingUpdates"
                | "twapHistory"
                | "userTwapSliceFills"
                | "userTwapSliceFillsByTime"
                | "delegatorHistory"
                | "delegatorRewards"
                | "validatorStats",
            ) => 20,
            // counted before it went (weight_of): only what came past the estimate
            Some("candleSnapshot") => {
                let got = answer.as_array().map_or(0, Vec::len) as u32 / 60;
                return got.saturating_sub(candles_asked(body) / 60);
            }
            _ => return 0,
        };
        answer
            .as_array()
            .map_or(0, |items| (items.len() / per) as u32)
    }
}

/// Whether new clients of this process connect over IPv4 only (`prefer_ipv4` of kerf.toml, or the
/// variable `KERF_PREFER_IPV4=1`). On a machine whose IPv6 route is broken or slower the system
/// resolver's order can put a dead address first, and every new connection then waits for it.
static PREFER_IPV4: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Sets [`PREFER_IPV4`] for the clients built from now on.
pub fn set_prefer_ipv4(on: bool) {
    PREFER_IPV4.store(on, Ordering::Relaxed);
}

/// Whether clients built now connect over IPv4 only.
pub fn prefers_ipv4() -> bool {
    PREFER_IPV4.load(Ordering::Relaxed)
        || std::env::var("KERF_PREFER_IPV4")
            .is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
}

/// Idle connections one client keeps per host. The exchange's API host answers HTTP/1.1 only (it
/// does not take up HTTP/2 when offered, checked 2026-12-11) and this client does not offer it, so
/// every read in flight at the same moment is a connection of its own, with its own TCP and TLS
/// handshake. A start reads a dozen things at once (the clock, the dex list, the main dex, up to
/// eight more dexes, the fee rates), and an overview of ten accounts twenty; without a bound the
/// client kept every one of them open until the pool's idle sweep (it runs once per idle timeout,
/// 90 seconds: a connection went 90 to 180 seconds after its last use) for each desk (an account
/// each) of the process. The steady state of a desk needs three or four at most (the
/// account read of every five seconds, a chart's candles, the keep-warm read), so that many stay
/// warm and the rest of a burst is given up when it comes back.
pub const IDLE_CONNECTIONS_PER_HOST: usize = 4;

pub struct HlClient {
    http: reqwest::Client,
    network: Network,
    /// when this client last sent a request (0: never): what keeps the connection warm
    last_request_ms: AtomicU64,
    /// when a request of this client last got HTTP 429 (0: never)
    rate_limited_at: AtomicU64,
    /// HTTP 429 answers this session, to `/info` reads and to `/exchange` actions
    info_429: AtomicU64,
    exchange_429: AtomicU64,
    /// Tests only: the mock exchange (`http://127.0.0.1:<port>`) asked instead of the network's host.
    #[cfg(feature = "test-endpoints")]
    test_base: Option<String>,
}

impl HlClient {
    pub fn new(network: Network) -> Result<Self> {
        let http = Self::http_builder()
            .build()
            .map_err(|e| Error::Http(e.to_string()))?;
        Ok(HlClient {
            http,
            network,
            rate_limited_at: AtomicU64::new(0),
            last_request_ms: AtomicU64::new(0),
            info_429: AtomicU64::new(0),
            exchange_429: AtomicU64::new(0),
            #[cfg(feature = "test-endpoints")]
            test_base: None,
        })
    }

    fn http_builder() -> reqwest::ClientBuilder {
        let builder = reqwest::Client::builder();
        // IPv4 only, when asked for: the socket is bound to the IPv4 wildcard, so no IPv6
        // address is ever tried
        let builder = if prefers_ipv4() {
            builder.local_address(std::net::IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED))
        } else {
            builder
        };
        builder
            .tcp_nodelay(true)
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(IDLE_CONNECTIONS_PER_HOST)
            .tcp_keepalive(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(15))
            .user_agent(concat!("kerf/", env!("CARGO_PKG_VERSION")))
            // A redirect could point anywhere; the allow-list must hold for the final hop too.
            .redirect(reqwest::redirect::Policy::none())
    }

    /// Tests only (feature `test-endpoints`): a client for `network` that sends everything to a
    /// mock exchange at `base` (`http://127.0.0.1:<port>`), never through a proxy. Signing is
    /// unchanged; [`crate::endpoints::check_loopback_url`] refuses any other host.
    #[cfg(feature = "test-endpoints")]
    pub fn with_test_endpoint(network: Network, base: &str) -> Result<Self> {
        crate::endpoints::check_loopback_url(base)?;
        let http = Self::http_builder()
            .no_proxy()
            .build()
            .map_err(|e| Error::Http(e.to_string()))?;
        Ok(HlClient {
            http,
            network,
            rate_limited_at: AtomicU64::new(0),
            last_request_ms: AtomicU64::new(0),
            info_429: AtomicU64::new(0),
            exchange_429: AtomicU64::new(0),
            test_base: Some(base.trim_end_matches('/').to_string()),
        })
    }

    /// `path` on the network's API host, refused unless the host is on the allow-list.
    fn url(&self, path: &str) -> Result<String> {
        #[cfg(feature = "test-endpoints")]
        if let Some(base) = &self.test_base {
            let url = format!("{base}{path}");
            crate::endpoints::check_loopback_url(&url)?;
            return Ok(url);
        }
        let url = format!("{}{}", self.network.api_url(), path);
        crate::endpoints::check_url(&url)?;
        Ok(url)
    }

    pub fn network(&self) -> Network {
        self.network
    }

    /// When a request of this client last got HTTP 429 (0: never): background readers such as
    /// X-Ray yield to trading after one, whichever request it was.
    pub fn last_rate_limited_ms(&self) -> u64 {
        self.rate_limited_at.load(Ordering::Relaxed)
    }

    /// HTTP 429 answers this session: (to `/info` reads, to `/exchange` actions). The limit is
    /// the IP address's, not the wallet's: on a shared address it can be somebody else's traffic.
    pub fn ip_429_counts(&self) -> (u64, u64) {
        (
            self.info_429.load(Ordering::Relaxed),
            self.exchange_429.load(Ordering::Relaxed),
        )
    }

    /// How long this client has sent nothing (`None`: it never has). An idle connection is closed
    /// by the far side sooner or later, and the next request - it may be CANCEL ALL - then pays a
    /// TCP and a TLS handshake first: the desk keeps it warm (see `Core::keep_warm`).
    pub fn idle_ms(&self, now: u64) -> Option<u64> {
        match self.last_request_ms.load(Ordering::Relaxed) {
            0 => None,
            at => Some(now.saturating_sub(at)),
        }
    }

    /// The next nonce of `signer` (see [`nonces_for`]).
    pub fn next_nonce(&self, signer: &Address) -> u64 {
        nonces_for(signer).next()
    }

    /// The API host this client asks: the key of its share of [`ip_weight`] and of the kept answers.
    pub fn host_key(&self) -> String {
        #[cfg(feature = "test-endpoints")]
        if let Some(base) = &self.test_base {
            return base.clone();
        }
        self.network.api_url().to_string()
    }

    /// The API host this client asks (`https://api.hyperliquid.xyz`; a mock exchange's address
    /// in the tests): what reads kept for a later client of the process are kept under.
    pub fn host(&self) -> String {
        self.host_key()
    }

    /// (weight sent to this client's host in the last minute by every client of the process,
    /// the IP address's allowance per minute).
    pub fn ip_weight(&self) -> (u32, u32) {
        (
            ip_weight::used(&self.host_key(), now_ms()),
            ip_weight::cap(),
        )
    }

    /// Whether a read of `weight` fits under `limit` of the allowance now: `None`, or the
    /// milliseconds to wait. The desk's own exits are not asked: this is for a bot's reads.
    pub fn read_room(&self, weight: u32, limit: u32) -> Option<u64> {
        ip_weight::wait_for(&self.host_key(), weight, limit, now_ms())
    }

    /// Whether the same read of a kind the desk keeps is on its way now: one more asking it costs nothing.
    pub fn on_its_way(&self, body: &Value) -> bool {
        kept::key(&self.host_key(), body).is_some_and(|key| shared::on_its_way(&key))
    }

    /// The exchange's last answer to a read that changes slowly ([`kept`]).
    pub fn kept(&self, body: &Value, max_ms: u64) -> Option<Value> {
        kept::last(&self.host_key(), body, max_ms, now_ms())
    }

    /// What that minute's weight went to: (kind of request, weight, requests), heaviest first.
    pub fn ip_weight_by_kind(&self) -> Vec<(String, u32, u32)> {
        ip_weight::by_kind(&self.host_key(), now_ms())
    }

    async fn post_json(&self, path: &str, body: &Value) -> Result<Value> {
        self.post_json_as(path, body, Haste::Read).await
    }

    /// `urgent`: a read of an exit (FLATTEN ALL's look at the orders and the account) goes at
    /// once, as an order does, instead of waiting at the door of the reads.
    async fn post_json_as(&self, path: &str, body: &Value, haste: Haste) -> Result<Value> {
        if path == "/info" && haste == Haste::Read {
            if let Some(key) = kept::key(&self.host_key(), body) {
                let cell = shared::cell(&key);
                let answer = cell
                    .get_or_init(|| async {
                        self.post_json_once(path, body, haste)
                            .await
                            .map_err(|e| match e {
                                Error::RateLimited => None,
                                e => Some(e.to_string()),
                            })
                    })
                    .await
                    .clone();
                shared::done(&key, &cell);
                return answer.map_err(|e| e.map_or(Error::RateLimited, Error::Http));
            }
        }
        self.post_json_once(path, body, haste).await
    }

    async fn post_json_once(&self, path: &str, body: &Value, haste: Haste) -> Result<Value> {
        let url = self.url(path)?;
        let (host, kind) = (self.host_key(), ip_weight::kind_of(path, body));
        let weight = ip_weight::weight_of(path, body);
        let mut sent_at = now_ms();
        if haste == Haste::Exit || path.contains("exchange") || !ip_weight::paced(&host) {
            // orders and cancels never wait: the room the reads leave is theirs
            ip_weight::note_kind(&host, kind, weight, sent_at);
        } else {
            // every read goes through one door: a burst (the account at the switch to LIVE, a
            // bot loading its markets) spreads over seconds instead of passing the allowance
            let mut place = None;
            loop {
                // looked at on every turn: a desk may have gone LIVE while this read waited
                let share = match haste {
                    Haste::Awaited => ip_weight::awaited_share(&host),
                    Haste::Money => ip_weight::READ_SHARE_PCT,
                    Haste::Position => ip_weight::POSITIONS_SHARE_PCT,
                    Haste::Look => ip_weight::LOOK_SHARE_PCT,
                    _ => ip_weight::read_share(&host),
                };
                let mut limit = ip_weight::cap() * share / 100;
                if matches!(haste, Haste::Read | Haste::Awaited | Haste::Chart) {
                    limit = limit.saturating_sub(ip_weight::owed(&host, sent_at));
                }
                if matches!(haste, Haste::Read | Haste::Awaited) {
                    limit = limit.saturating_sub(ip_weight::charts_wait(&host));
                }
                let Some(wait) = ip_weight::take(&host, kind, weight, limit, sent_at) else {
                    ip_weight::note_queued(false);
                    break;
                };
                ip_weight::note_queued(true);
                place = Some(ip_weight::waits(&host, sent_at + wait, place.take()));
                if wait >= 1_000 && ip_weight::say_now(&ip_weight::SAID_WAITS, sent_at) {
                    tracing::info!(
                        "KERF's own reads wait: {} of the {} of request weight they may use a minute is spent; `{kind}` goes in {} s",
                        ip_weight::used(&host, sent_at),
                        limit,
                        wait.div_ceil(1_000)
                    );
                }
                tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
                sent_at = now_ms();
            }
        }
        self.last_request_ms.fetch_max(now_ms(), Ordering::Relaxed);
        ip_weight::note_left(now_ms());
        let mut request = self.http.post(&url).json(body);
        if haste == Haste::Chart {
            // from the moment it is sent: what it waited for room before is not the exchange's silence
            request = request.timeout(CHART_ANSWER);
        }
        let sent = request.send().await;
        let response = sent.map_err(|e| {
            if e.is_connect() {
                // it never left this machine, and Hyperliquid counted nothing: a minute without a link leaves the
                // whole allowance for the look at the account that comes first when the link is back
                ip_weight::settle(&host, kind, sent_at, weight, 0, now_ms());
            }
            unanswered(&e, kind, haste)
        })?;
        let status = response.status();
        let text = response
            .text()
            .await
            .map_err(|e| unanswered(&e, kind, haste))?;
        if status.as_u16() == 429 {
            self.rate_limited_at.fetch_max(now_ms(), Ordering::Relaxed);
            let counter = if path.contains("exchange") {
                &self.exchange_429
            } else {
                &self.info_429
            };
            let refused = counter.fetch_add(1, Ordering::Relaxed) + 1;
            if ip_weight::say_now(&ip_weight::SAID_REFUSED, now_ms()) {
                tracing::warn!(
                    "Hyperliquid refused `{kind}`: too many requests from this IP address (HTTP 429), {refused} so far"
                );
            }
            return Err(Error::RateLimited);
        }
        if !status.is_success() {
            return Err(Error::Http(format!("{status}: {}", truncate(&text, 300))));
        }
        let answer: Value = serde_json::from_str(&text)
            .map_err(|e| Error::Decode(format!("{e}: {}", truncate(&text, 300))))?;
        if path == "/info" {
            // (left out or read as zero, a position nobody can have would be a flat account)
            if let Some(number) = impossible(&answer) {
                let number = truncate(number, 40);
                return Err(Error::Decode(format!(
                    "{kind}: {number} is no price and no size"
                )));
            }
            kept::note(&host, body, &text, now_ms());
        }
        // a long answer (fills, candles, funding rows) costs more than the request did; a short
        // candle answer less (owner 20.12, broker (a): the minute holds what was spent)
        let actual = ip_weight::actual_weight_of(path, body, &answer);
        ip_weight::settle(&host, kind, sent_at, weight, actual, now_ms());
        Ok(answer)
    }

    /// Public market / account data. `body` is e.g. `{"type": "perpDexs"}`.
    pub async fn info<T: DeserializeOwned>(&self, body: Value) -> Result<T> {
        let value = self.post_json("/info", &body).await?;
        serde_json::from_value(value).map_err(|e| Error::Decode(format!("{}: {e}", body["type"])))
    }

    /// A read of a kind the desk keeps ([`kept`]), answered from the last answer when it is at most `max_ms` old: the
    /// desk's refresh right after its start (and after a reconnect) does not read every dex a second time within seconds.
    /// Only while a core of this host handed over ([`Self::hand_over`]): otherwise (a refresh the user asked for, a
    /// discovery of its own) it reads the exchange.
    pub async fn info_kept<T: DeserializeOwned>(&self, body: Value, max_ms: u64) -> Result<T> {
        let lent = handed_over()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&self.host_key())
            .is_some_and(|until| now_ms() < *until);
        if let Some(value) = self.kept(&body, max_ms).filter(|_| lent) {
            return serde_json::from_value(value)
                .map_err(|e| Error::Decode(format!("{}: {e}", body["type"])));
        }
        self.info(body).await
    }

    /// A core of this host stops and another starts (the LIVE lock opened or closed, a setting): for the next
    /// [`DISCOVERY_KEPT_MS`] the new core's discovery takes the answers of the last seconds ([`Self::info_kept`]).
    pub fn hand_over(&self) {
        handed_over()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(self.host_key(), now_ms() + DISCOVERY_KEPT_MS);
    }

    /// The same for a read a person waits for (an address looked at, an approval just signed): it may use a part of the
    /// minute the other reads leave ([`ip_weight::AWAITED_SHARE_PCT`]).
    pub async fn info_awaited<T: DeserializeOwned>(&self, body: Value) -> Result<T> {
        let value = self.post_json_as("/info", &body, Haste::Awaited).await?;
        serde_json::from_value(value).map_err(|e| Error::Decode(format!("{}: {e}", body["type"])))
    }

    /// The same for the orders and the fills of a LIVE desk: they have room of their own ([`ip_weight::LIVE_SHARE_PCT`]).
    pub async fn info_money<T: DeserializeOwned>(&self, body: Value) -> Result<T> {
        let value = self.post_json_as("/info", &body, Haste::Money).await?;
        serde_json::from_value(value).map_err(|e| Error::Decode(format!("{}: {e}", body["type"])))
    }

    /// The same for a look at the positions, or at what is left of a bot on its way out
    /// ([`ip_weight::POSITIONS_SHARE_PCT`]).
    pub async fn info_position<T: DeserializeOwned>(&self, body: Value) -> Result<T> {
        let value = self.post_json_as("/info", &body, Haste::Position).await?;
        serde_json::from_value(value).map_err(|e| Error::Decode(format!("{}: {e}", body["type"])))
    }

    /// The same for the first look at the open orders after a start or a gap ([`ip_weight::LOOK_SHARE_PCT`]).
    pub async fn info_look<T: DeserializeOwned>(&self, body: Value) -> Result<T> {
        let value = self.post_json_as("/info", &body, Haste::Look).await?;
        serde_json::from_value(value).map_err(|e| Error::Decode(format!("{}: {e}", body["type"])))
    }

    /// The history of a chart on the screen, which has [`CHART_ANSWER`] to be answered in once it is sent.
    pub async fn info_chart<T: DeserializeOwned>(&self, body: Value) -> Result<T> {
        let value = self.post_json_as("/info", &body, Haste::Chart).await?;
        serde_json::from_value(value).map_err(|e| Error::Decode(format!("{}: {e}", body["type"])))
    }

    /// In how many ms there is room for this read of a chart: `None`, now.
    pub fn chart_wait(&self, body: &Value) -> Option<u64> {
        let (host, now) = (self.host_key(), now_ms());
        if !ip_weight::paced(&host) {
            return None;
        }
        let share = ip_weight::cap() * ip_weight::read_share(&host) / 100;
        let limit = share.saturating_sub(ip_weight::owed(&host, now));
        ip_weight::wait_for(&host, ip_weight::weight_of("/info", body), limit, now)
    }

    /// That read waits: the other reads leave it its room until this is dropped.
    pub fn chart_first(&self, body: &Value) -> ip_weight::ChartFirst {
        ip_weight::ChartFirst::keep(&self.host_key(), ip_weight::weight_of("/info", body))
    }

    /// The reads of this process that wait for room in the minute: how many, and in how many ms the next of them goes.
    pub fn reads_waiting(&self) -> Option<(usize, u64)> {
        ip_weight::waiting(&self.host_key(), now_ms())
    }

    /// The same for a read an exit waits on: it does not wait for room in the minute's weight
    /// (the room the reads leave is the exits').
    pub async fn info_urgent<T: DeserializeOwned>(&self, body: Value) -> Result<T> {
        let value = self.post_json_as("/info", &body, Haste::Exit).await?;
        serde_json::from_value(value).map_err(|e| Error::Decode(format!("{}: {e}", body["type"])))
    }

    /// Signs and sends an L1 action with the given (agent) wallet, for the agent's master account.
    pub async fn exchange(
        &self,
        wallet: &Wallet,
        action: &Action,
    ) -> Result<(ExchangeResponse, ExecTiming)> {
        self.exchange_for(wallet, action, None).await
    }

    /// Same, acting for `vault`: a sub-account of the agent's master (or a vault it manages).
    /// The vault address is part of the signed hash, so it can't be swapped in transit.
    pub async fn exchange_for(
        &self,
        wallet: &Wallet,
        action: &Action,
        vault: Option<&Address>,
    ) -> Result<(ExchangeResponse, ExecTiming)> {
        self.exchange_for_expiring(wallet, action, vault, None)
            .await
    }

    /// [`Self::exchange_for`] with an expiry in the exchange's time (see [`sign_action_expiring`]).
    pub async fn exchange_for_expiring(
        &self,
        wallet: &Wallet,
        action: &Action,
        vault: Option<&Address>,
        expires_after: Option<u64>,
    ) -> Result<(ExchangeResponse, ExecTiming)> {
        let started = Instant::now();
        let nonce = self.next_nonce(&wallet.address());
        let signed =
            sign_action_expiring(wallet, action, vault, nonce, expires_after, self.network)?;
        let sent = Instant::now();
        let send_us = sent.duration_since(started).as_micros() as u64;
        let raw = self.post_json("/exchange", &signed.body).await?;
        let ack_ms = sent.elapsed().as_secs_f64() * 1000.0;
        Ok((
            parse_exchange_response(raw)?,
            ExecTiming {
                sign_us: signed.sign_us,
                ack_ms,
                send_us,
                nonce,
            },
        ))
    }

    /// Sends an action that was signed elsewhere (a user-signed action from a browser wallet,
    /// or one signed locally through [`crate::signing::UserSignedPayload::sign`]).
    pub async fn post_signed(
        &self,
        action: Value,
        nonce: u64,
        signature: &Signature,
    ) -> Result<Value> {
        let body = json!({ "action": action, "nonce": nonce, "signature": signature, "vaultAddress": null });
        let raw = self.post_json("/exchange", &body).await?;
        if raw["status"] == "ok" {
            Ok(raw)
        } else {
            Err(Error::Exchange(response_error_text(&raw)))
        }
    }

    /// This machine's clock against the exchange's: (`ours - theirs` in ms at the middle of the
    /// round trip, the round trip in ms). Nonces are the local time in milliseconds, and the
    /// exchange refuses one too far from its own clock: a machine whose clock has drifted signs
    /// actions that are refused, or that an expiry window cuts short.
    ///
    /// An answer that took longer than [`CLOCK_ANSWER_MS`] says little of the clock (the half of it is a guess): it is asked
    /// for again, twice at most, and of answers that are all slow the fastest counts.
    pub async fn clock_skew(&self) -> Result<(i64, f64)> {
        let mut best: Option<(i64, f64)> = None;
        for _ in 0..3 {
            match self.clock_look().await {
                Ok(look) => best = Some(best.filter(|b| b.1 <= look.1).unwrap_or(look)),
                Err(e) => return best.ok_or(e),
            }
            if best.is_some_and(|b| b.1 <= CLOCK_ANSWER_MS) {
                break;
            }
        }
        best.ok_or_else(|| Error::Decode("exchangeStatus: no answer".into()))
    }

    async fn clock_look(&self) -> Result<(i64, f64)> {
        let (status, sent_ms, rtt_ms) = self.status().await?;
        let theirs = status["time"]
            .as_u64()
            .ok_or_else(|| Error::Decode("exchangeStatus: no time".into()))?;
        let ours_mid = sent_ms as i64 + (rtt_ms / 2.0) as i64;
        Ok((ours_mid - theirs as i64, rtt_ms))
    }

    /// `exchangeStatus`, when it was sent, and how long the answer took from then. A read waits for room in the minute at
    /// the desk's own door first: counted as the way to the exchange, half a minute there put the exchange's clock
    /// fifteen seconds off, for as long as the desk ran.
    async fn status(&self) -> Result<(Value, u64, f64)> {
        let asked = (Instant::now(), now_ms());
        // a request of its own: one that joins another's on its way does not know when that one left
        let body = json!({ "type": "exchangeStatus" });
        let read = self.post_json_once("/info", &body, Haste::Read);
        let (status, left) = ip_weight::timed(read).await;
        let (sent, sent_ms) = left.unwrap_or(asked);
        Ok((status?, sent_ms, sent.elapsed().as_secs_f64() * 1000.0))
    }

    /// Measures a round trip to the API (also warms up the TLS connection pool).
    pub async fn ping(&self) -> Result<f64> {
        Ok(self.status().await?.2)
    }
}

fn truncate(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

fn response_error_text(raw: &Value) -> String {
    match &raw["response"] {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn dec(value: &Value) -> Decimal {
    value
        .as_str()
        .and_then(|s| Decimal::from_str(s).ok())
        .filter(|value| px::possible(*value))
        .unwrap_or(Decimal::ZERO)
}

/// The fields that are read out of an answer as a price or a size, wherever they stand in it.
const SIZES: [&str; 6] = ["szi", "sz", "origSz", "limitPx", "triggerPx", "px"];

/// The first price or size of `answer` that cannot be one ([`px::possible`]).
fn impossible(answer: &Value) -> Option<&str> {
    match answer {
        Value::Array(items) => items.iter().find_map(impossible),
        Value::Object(map) => map.iter().find_map(|(key, value)| match value {
            Value::String(text) if SIZES.contains(&key.as_str()) => Decimal::from_str(text)
                .is_ok_and(|value| !px::possible(value))
                .then_some(text.as_str()),
            value => impossible(value),
        }),
        _ => None,
    }
}

/// Parses an `/exchange` response into per-element statuses. A top-level `{"status": "err"}`
/// (bad signature, unknown agent, rate limit, validation failure of the whole batch) becomes
/// [`Error::Exchange`].
pub fn parse_exchange_response(raw: Value) -> Result<ExchangeResponse> {
    if raw["status"] != "ok" {
        return Err(Error::Exchange(response_error_text(&raw)));
    }
    let mut statuses = Vec::new();
    if let Some(items) = raw["response"]["data"]["statuses"].as_array() {
        for item in items {
            let status = if let Some(resting) = item.get("resting") {
                OrderStatus::Resting {
                    oid: resting["oid"].as_u64().unwrap_or(0),
                }
            } else if let Some(filled) = item.get("filled") {
                OrderStatus::Filled {
                    oid: filled["oid"].as_u64().unwrap_or(0),
                    total_sz: dec(&filled["totalSz"]),
                    avg_px: dec(&filled["avgPx"]),
                }
            } else if let Some(error) = item.get("error") {
                OrderStatus::Error(error.as_str().unwrap_or("unknown error").to_string())
            } else if item == "success" {
                OrderStatus::Success
            } else {
                OrderStatus::Other(item.clone())
            };
            statuses.push(status);
        }
    }
    Ok(ExchangeResponse { statuses, raw })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::actions::{CancelWire, OrderWire, Tif};
    use crate::builder::BuilderConfig;

    #[test]
    fn the_last_list_of_markets_is_kept_for_the_bots_by_dex() {
        use serde_json::json;
        let of = |dex: serde_json::Value| json!({ "type": "metaAndAssetCtxs", "dex": dex });
        kept::note("kept.test", &of(json!("")), "[1]", 1_000);
        kept::note("kept.test", &json!({ "type": "l2Book" }), "[2]", 1_000);
        let last = |body: &serde_json::Value, now| kept::last("kept.test", body, 60_000, now);
        assert_eq!(
            last(&json!({ "type": "metaAndAssetCtxs" }), 2_000),
            Some(json!([1]))
        );
        assert_eq!(last(&of(json!("xyz")), 2_000), None);
        assert_eq!(last(&of(json!("")), 61_000), None);
        assert_eq!(last(&json!({ "type": "l2Book" }), 2_000), None);
    }

    #[test]
    fn nonces_are_strictly_increasing() {
        let source = NonceSource::default();
        let mut last = 0;
        for _ in 0..10_000 {
            let n = source.next();
            assert!(n > last);
            last = n;
        }
        assert!(last >= now_ms());
    }

    #[test]
    fn clients_of_one_signer_share_its_nonces() {
        let signer = Address([0x5a; 20]);
        let other = Address([0x5b; 20]);
        let (a, b) = (
            HlClient::new(Network::Testnet).unwrap(),
            HlClient::new(Network::Mainnet).unwrap(),
        );
        let threads: Vec<_> = [a, b]
            .into_iter()
            .map(|client| {
                std::thread::spawn(move || {
                    (0..5_000)
                        .map(|_| client.next_nonce(&signer))
                        .collect::<Vec<u64>>()
                })
            })
            .collect();
        let mut all: Vec<u64> = threads
            .into_iter()
            .flat_map(|t| t.join().unwrap())
            .collect();
        let drawn = all.len();
        all.sort_unstable();
        all.dedup();
        assert_eq!(all.len(), drawn, "a nonce was handed out twice");
        // a source of its own for another key, and one source for this key whoever asks
        let highest = *all.last().unwrap();
        assert!(nonces_for(&signer).next() > highest);
        assert!(Arc::ptr_eq(&nonces_for(&signer), &nonces_for(&signer)));
        assert!(!Arc::ptr_eq(&nonces_for(&signer), &nonces_for(&other)));
    }

    #[test]
    fn requests_go_to_the_networks_allow_listed_host() {
        let client = HlClient::new(Network::Testnet).unwrap();
        assert_eq!(
            client.url("/info").unwrap(),
            "https://api.hyperliquid-testnet.xyz/info"
        );
        assert_eq!(
            HlClient::new(Network::Mainnet)
                .unwrap()
                .url("/exchange")
                .unwrap(),
            "https://api.hyperliquid.xyz/exchange"
        );
    }

    #[test]
    #[cfg(feature = "test-endpoints")]
    fn test_endpoint_client_talks_to_loopback_only() {
        let client =
            HlClient::with_test_endpoint(Network::Testnet, "http://127.0.0.1:61234/").unwrap();
        assert_eq!(
            client.url("/exchange").unwrap(),
            "http://127.0.0.1:61234/exchange"
        );
        assert_eq!(
            client.network(),
            Network::Testnet,
            "signing stays the network's"
        );
        for base in [
            "https://api.hyperliquid.xyz",
            "http://example.com:80",
            "http://localhost:61234",
        ] {
            assert!(
                HlClient::with_test_endpoint(Network::Mainnet, base).is_err(),
                "{base}"
            );
        }
    }

    #[test]
    fn parses_order_statuses() {
        let raw = json!({"status":"ok","response":{"type":"order","data":{"statuses":[
            {"resting":{"oid":77738308}},
            {"filled":{"totalSz":"0.02","avgPx":"1891.4","oid":77747314}},
            {"error":"Post only order would have immediately matched, bbo was 141.64@141.65."}
        ]}}});
        let parsed = parse_exchange_response(raw).unwrap();
        assert_eq!(parsed.statuses[0], OrderStatus::Resting { oid: 77738308 });
        assert_eq!(
            parsed.statuses[1],
            OrderStatus::Filled {
                oid: 77747314,
                total_sz: "0.02".parse().unwrap(),
                avg_px: "1891.4".parse().unwrap()
            }
        );
        assert!(matches!(&parsed.statuses[2], OrderStatus::Error(e) if e.contains("Post only")));
    }

    #[test]
    fn parses_cancel_and_top_level_errors() {
        let raw = json!({"status":"ok","response":{"type":"cancel","data":{"statuses":["success",
            {"error":"Order was never placed, already canceled, or filled."}]}}});
        let parsed = parse_exchange_response(raw).unwrap();
        assert_eq!(parsed.statuses[0], OrderStatus::Success);
        assert!(matches!(&parsed.statuses[1], OrderStatus::Error(_)));

        let err = parse_exchange_response(
            json!({"status":"err","response":"User or API Wallet 0xabc does not exist."}),
        );
        assert!(matches!(err, Err(Error::Exchange(msg)) if msg.contains("0xabc")));
    }

    #[test]
    fn signed_body_has_the_documented_shape() {
        let wallet = Wallet::random();
        let order = OrderWire::limit(
            3,
            false,
            "10".parse().unwrap(),
            "2".parse().unwrap(),
            Tif::Alo,
            true,
            None,
        );
        let action = BuilderConfig::new(
            Address::from_hex("0x00000000000000000000000000000000000000b1").unwrap(),
        )
        .order_action(vec![order], crate::builder::FeeTier::Standard)
        .unwrap();
        let signed = sign_action(&wallet, &action, None, 1234, Network::Testnet).unwrap();
        assert_eq!(signed.body["nonce"], 1234);
        assert_eq!(signed.body["action"]["type"], "order");
        assert_eq!(signed.body["action"]["orders"][0]["r"], true);
        assert!(signed.body["vaultAddress"].is_null());
        assert_eq!(signed.body["signature"]["r"].as_str().unwrap().len(), 66);
        let v = signed.body["signature"]["v"].as_u64().unwrap();
        assert!(v == 27 || v == 28);

        let cancel = Action::Cancel {
            cancels: vec![CancelWire { a: 3, o: 9 }],
            fast: false,
        };
        let signed = sign_action(&wallet, &cancel, None, 1235, Network::Testnet).unwrap();
        assert_eq!(signed.body["action"]["cancels"][0]["o"], 9);
    }

    /// An expiry is signed (it changes the hash, so the signature recovers to the signer only with
    /// it) and sent as `expiresAfter` next to the nonce; without one the key is not in the body.
    #[test]
    fn an_expiry_is_signed_and_sent_next_to_the_nonce() {
        use crate::signing::{action_hash, l1_signing_digest, recover_signer};
        let wallet = Wallet::from_hex(crate::signing::tests::TEST_KEY).unwrap();
        let action = Action::Cancel {
            cancels: vec![CancelWire { a: 3, o: 9 }],
            fast: false,
        };
        let plain = sign_action(&wallet, &action, None, 77, Network::Mainnet).unwrap();
        assert!(plain.body.get("expiresAfter").is_none(), "{}", plain.body);
        let expiring = sign_action_expiring(
            &wallet,
            &action,
            None,
            77,
            Some(1_700_000_030_000),
            Network::Mainnet,
        )
        .unwrap();
        assert_eq!(expiring.body["expiresAfter"], 1_700_000_030_000u64);
        assert_eq!(expiring.body["nonce"], 77);
        assert_ne!(plain.body["signature"], expiring.body["signature"]);
        let digest = |expires| {
            l1_signing_digest(
                &action_hash(&action, None, 77, expires).unwrap(),
                Network::Mainnet,
            )
        };
        let part = |key: &str| -> [u8; 32] {
            let hex = expiring.body["signature"][key].as_str().unwrap();
            hex::decode(hex.trim_start_matches("0x"))
                .unwrap()
                .try_into()
                .unwrap()
        };
        let signature = crate::signing::Signature {
            r: part("r"),
            s: part("s"),
            v: expiring.body["signature"]["v"].as_u64().unwrap() as u8,
        };
        assert_eq!(
            recover_signer(&digest(Some(1_700_000_030_000)), &signature).unwrap(),
            wallet.address()
        );
        assert_ne!(
            recover_signer(&digest(None), &signature).unwrap(),
            wallet.address(),
            "the signature holds the expiry"
        );
    }

    /// The signer is the last gate: an order whose price or size reads as zero is not signed.
    #[test]
    fn an_order_with_a_zero_price_or_size_is_not_signed() {
        let wallet = Wallet::from_hex(crate::signing::tests::TEST_KEY).unwrap();
        let place = |px: Decimal, sz: Decimal| Action::Order {
            orders: vec![OrderWire::limit(1, true, px, sz, Tif::Gtc, false, None)],
            grouping: crate::actions::Grouping::Na,
            builder: None,
        };
        let one = Decimal::ONE;
        let nan = crate::px::from_f64(f64::NAN);
        assert!(sign_action(&wallet, &place(one, one), None, 1, Network::Testnet).is_ok());
        for (what, action) in [
            ("a NaN price", place(nan, one)),
            ("a zero price", place(Decimal::ZERO, one)),
            ("a zero size", place(one, Decimal::ZERO)),
        ] {
            match sign_action(&wallet, &action, None, 1, Network::Testnet) {
                Err(Error::Invalid(why)) => {
                    assert!(why.starts_with("order not signed: the "), "{what}: {why}")
                }
                other => panic!("{what}: {other:?}"),
            }
        }
    }

    /// The keep-warm clock: a client that has sent nothing is not "idle", one that has is, from
    /// its last request on.
    #[test]
    fn a_client_knows_how_long_it_has_been_idle() {
        let client = HlClient::new(Network::Testnet).unwrap();
        assert_eq!(client.idle_ms(now_ms()), None);
        client.last_request_ms.store(1_000, Ordering::Relaxed);
        assert_eq!(client.idle_ms(31_000), Some(30_000));
        assert_eq!(client.idle_ms(500), Some(0), "a clock that stepped back");
    }

    /// `prefer_ipv4` is a switch of the process: off unless set.
    #[test]
    fn ipv4_only_is_off_unless_asked_for() {
        if std::env::var("KERF_PREFER_IPV4").is_err() {
            assert!(!prefers_ipv4());
            set_prefer_ipv4(true);
            assert!(prefers_ipv4());
            assert!(
                HlClient::new(Network::Mainnet).is_ok(),
                "an IPv4-bound client builds"
            );
            set_prefer_ipv4(false);
            assert!(!prefers_ipv4());
        }
    }

    /// An action for a sub-account or a vault is bound to that address by the signature itself:
    /// the vault is part of the signed hash, so the same order signed for the master, for the
    /// sub-account and for another sub-account gives three different hashes and signatures, and
    /// the body names the vault that was signed. An order of a sub-account cannot be replayed on
    /// the master or on a sibling by changing `vaultAddress` in transit.
    #[test]
    fn a_sub_account_action_is_bound_to_its_vault() {
        use crate::signing::action_hash;
        let wallet = Wallet::random();
        let action = Action::Cancel {
            cancels: vec![CancelWire { a: 3, o: 9 }],
            fast: false,
        };
        let sub = Address::from_hex("0x00000000000000000000000000000000000000a1").unwrap();
        let sibling = Address::from_hex("0x00000000000000000000000000000000000000a2").unwrap();
        let hash = |vault: Option<&Address>| action_hash(&action, vault, 77, None).unwrap();
        assert_ne!(hash(None), hash(Some(&sub)), "master against sub-account");
        assert_ne!(hash(Some(&sub)), hash(Some(&sibling)), "sibling vaults");
        assert_eq!(hash(Some(&sub)), hash(Some(&sub)));

        let sign = |vault: Option<&Address>| {
            sign_action(&wallet, &action, vault, 77, Network::Mainnet).unwrap()
        };
        let (master, for_sub, for_sibling) = (sign(None), sign(Some(&sub)), sign(Some(&sibling)));
        assert!(master.body["vaultAddress"].is_null());
        assert_eq!(for_sub.body["vaultAddress"], sub.to_hex());
        assert_eq!(for_sibling.body["vaultAddress"], sibling.to_hex());
        let rs = |signed: &SignedAction| {
            (
                signed.body["signature"]["r"].clone(),
                signed.body["signature"]["s"].clone(),
            )
        };
        assert_ne!(rs(&master), rs(&for_sub));
        assert_ne!(rs(&for_sub), rs(&for_sibling));
        // the same vault, another network: not interchangeable either
        let testnet = sign_action(&wallet, &action, Some(&sub), 77, Network::Testnet).unwrap();
        assert_ne!(rs(&for_sub), rs(&testnet));
    }

    /// Hyperliquid's table of REST weights ("Rate limits and user limits" of its documentation):
    /// what the meter charges the moment a request leaves.
    #[test]
    fn the_meter_charges_what_hyperliquid_s_table_says() {
        use ip_weight::weight_of;
        let info = |kind: &str| weight_of("/info", &json!({ "type": kind, "user": "0x00" }));
        for light in [
            "l2Book",
            "allMids",
            "clearinghouseState",
            "orderStatus",
            "spotClearinghouseState",
            "exchangeStatus",
        ] {
            assert_eq!(info(light), 2, "{light}");
        }
        assert_eq!(info("userRole"), 60);
        for other in [
            "frontendOpenOrders",
            "openOrders",
            "userRateLimit",
            "userFillsByTime",
            "userFills",
            "metaAndAssetCtxs",
            "spotMetaAndAssetCtxs",
            "perpDexs",
            "candleSnapshot",
            "userFees",
            "maxBuilderFee",
            "userAbstraction",
            "userFunding",
            "fundingHistory",
            "extraAgents",
            "subAccounts",
            "referral",
            "historicalOrders",
        ] {
            assert_eq!(info(other), 20, "{other}");
        }
        // an action: 1, and one more for every 40 of its batch
        let batch = |key: &str, n: usize| {
            let mut action = json!({ "type": "x" });
            action[key] = Value::Array(vec![json!({}); n]);
            weight_of("/exchange", &json!({ "action": action, "nonce": 1 }))
        };
        for (n, weight) in [
            (0, 1),
            (1, 1),
            (39, 1),
            (40, 2),
            (79, 2),
            (80, 3),
            (400, 11),
        ] {
            for key in ["orders", "cancels", "modifies"] {
                assert_eq!(batch(key, n), weight, "{key} x {n}");
            }
        }
        // an action without a batch (leverage, scheduleCancel, a transfer) is 1
        assert_eq!(
            weight_of(
                "/exchange",
                &json!({ "action": { "type": "updateLeverage" } })
            ),
            1
        );
    }

    /// (owner 20.12, broker (a)) A candle read is let in by its estimate, a range past now ending
    /// now; once its answer is here the minute holds what it cost, less or more.
    #[test]
    fn a_candle_read_is_counted_by_its_estimate_and_settled_at_its_cost() {
        use ip_weight::{actual_weight_of, by_kind, candles_asked, settle, take, used, weight_of};
        let now = crate::now_ms();
        let minute = 60_000;
        let body = |start: u64, end: u64| json!({ "type": "candleSnapshot", "req": { "coin": "BTC", "interval": "1m", "startTime": start, "endTime": end } });
        // since + 5000 candles: 4000 of them are still to come
        let ahead = body(now - 1_000 * minute, now + 4_000 * minute);
        assert!((1_000..=1_001).contains(&candles_asked(&ahead)));
        assert_eq!(weight_of("/info", &ahead), 36);
        let rows = |n: usize| Value::Array(vec![json!({}); n]);
        // a range before the market's first candle: 300 came of the 1000 asked
        assert_eq!(actual_weight_of("/info", &ahead, &rows(300)), 25);
        assert_eq!(actual_weight_of("/info", &ahead, &rows(0)), 20);
        // the other reads: what they were counted at and what the answer added
        let fills = json!({ "type": "userFills", "user": "0x0" });
        assert_eq!(actual_weight_of("/info", &fills, &rows(80)), 24);

        let host = format!("https://settle-test-{}", crate::random_hex(6));
        let t0 = 9_000_000;
        assert_eq!(take(&host, "candleSnapshot", 36, 900, t0), None);
        assert_eq!(take(&host, "l2Book", 2, 900, t0), None);
        settle(&host, "candleSnapshot", t0, 36, 25, t0 + 300);
        assert_eq!(
            used(&host, t0 + 400),
            27,
            "the room the estimate held comes back"
        );
        assert_eq!(
            by_kind(&host, t0 + 400)[0],
            ("candleSnapshot".to_string(), 25, 1)
        );
        // more than the estimate: the difference is the answer's weight, no request
        assert_eq!(take(&host, "userFills", 20, 900, t0 + 500), None);
        settle(&host, "userFills", t0 + 500, 20, 24, t0 + 600);
        assert_eq!(used(&host, t0 + 700), 51);
        // a sample already gone, or one that is not there, is left alone
        settle(&host, "candleSnapshot", t0 + 1, 36, 20, t0 + 800);
        assert_eq!(used(&host, t0 + 900), 51);
        settle(&host, "candleSnapshot", t0, 25, 20, t0 + minute + 1);
        assert_eq!(used(&host, t0 + minute + 1), 24);
    }

    /// What the answer adds: one for every 20 rows of the reads that return rows, one for every
    /// 60 candles; nothing for the other reads, whatever their length, and nothing for an action.
    #[test]
    fn a_long_answer_costs_more_than_its_request() {
        use ip_weight::extra_weight_of;
        let rows = |n: usize| Value::Array(vec![json!({}); n]);
        let extra =
            |kind: &str, n: usize| extra_weight_of("/info", &json!({ "type": kind }), &rows(n));
        for kind in [
            "userFillsByTime",
            "userFills",
            "recentTrades",
            "historicalOrders",
            "fundingHistory",
            "userFunding",
            "nonUserFundingUpdates",
            "twapHistory",
            "userTwapSliceFills",
            "userTwapSliceFillsByTime",
            "delegatorHistory",
            "delegatorRewards",
            "validatorStats",
        ] {
            assert_eq!(extra(kind, 0), 0, "{kind}");
            assert_eq!(extra(kind, 19), 0, "{kind}");
            assert_eq!(extra(kind, 20), 1, "{kind}");
            assert_eq!(extra(kind, 2_000), 100, "{kind}: a full page");
        }
        assert_eq!(extra("candleSnapshot", 59), 0);
        assert_eq!(extra("candleSnapshot", 60), 1);
        assert_eq!(extra("candleSnapshot", 5_000), 83);
        for kind in [
            "frontendOpenOrders",
            "clearinghouseState",
            "l2Book",
            "metaAndAssetCtxs",
            "userRole",
        ] {
            assert_eq!(extra(kind, 500), 0, "{kind}");
        }
        assert_eq!(
            extra_weight_of(
                "/info",
                &json!({ "type": "userFills" }),
                &json!({ "error": "x" })
            ),
            0,
            "an answer that is no list"
        );
        assert_eq!(
            extra_weight_of(
                "/exchange",
                &json!({ "action": { "type": "order" } }),
                &rows(100)
            ),
            0
        );
    }

    /// What the minute's weight went to: by kind of request, the heaviest first; what an answer
    /// added counts for its request's kind; a kind is gone with its last sample.
    #[test]
    fn the_meter_says_what_the_weight_went_to() {
        use ip_weight::{by_kind, kind_of, note, note_extra, note_kind, used, OTHER};
        let info = |kind: &str| json!({ "type": kind, "user": "0x00" });
        assert_eq!(
            kind_of("/info", &info("metaAndAssetCtxs")),
            "metaAndAssetCtxs"
        );
        assert_eq!(
            kind_of(
                "/exchange",
                &json!({ "action": { "type": "batchModify" }, "nonce": 1 })
            ),
            "batchModify"
        );
        assert_eq!(kind_of("/info", &json!({})), OTHER);
        assert_eq!(kind_of("/exchange", &json!({ "action": {} })), OTHER);

        let host = format!("https://kinds-test-{}", crate::random_hex(6));
        let t0 = 7_000_000;
        assert!(by_kind(&host, t0).is_empty());
        for dex in 0..11 {
            note_kind(&host, "metaAndAssetCtxs", 20, t0 + dex);
        }
        note_kind(&host, "userRole", 60, t0 + 20);
        note_kind(&host, "userRole", 60, t0 + 21);
        note_kind(&host, "userFillsByTime", 20, t0 + 30);
        note_extra(&host, "userFillsByTime", 4, t0 + 31); // 80 fills in its answer
        note(&host, 1, t0 + 40);
        let row = |kind: &str, weight: u32, requests: u32| (kind.to_string(), weight, requests);
        assert_eq!(
            by_kind(&host, t0 + 100),
            vec![
                row("metaAndAssetCtxs", 220, 11),
                row("userRole", 120, 2),
                row("userFillsByTime", 24, 1),
                row(OTHER, 1, 1),
            ]
        );
        assert_eq!(used(&host, t0 + 100), 365, "the kinds add up to the meter");
        // the eleven leave a minute after they were sent, one by one
        assert_eq!(by_kind(&host, t0 + 60_005)[0], row("userRole", 120, 2));
        assert_eq!(
            by_kind(&host, t0 + 60_005)[1],
            row("metaAndAssetCtxs", 100, 5)
        );
        // the request has left and what its answer added a millisecond later has not: weight of
        // its kind, and no request
        assert_eq!(
            by_kind(&host, t0 + 60_030),
            vec![row("userFillsByTime", 4, 0), row(OTHER, 1, 1)]
        );
        assert_eq!(by_kind(&host, t0 + 60_040), Vec::new());
        assert_eq!(used(&host, t0 + 60_040), 0);
    }

    /// The allowance is a sliding minute: a request counts for exactly 60 s from the moment it
    /// left and not a millisecond longer, and a steady reader never adds up past its own minute.
    #[test]
    fn a_request_leaves_the_meter_exactly_a_minute_after_it_was_sent() {
        use ip_weight::{note, used};
        let host = format!("https://meter-test-{}", crate::random_hex(6));
        let t0 = 5_000_000;
        note(&host, 20, t0);
        note(&host, 2, t0 + 1_000);
        note(&host, 220, t0 + 30_000);
        assert_eq!(used(&host, t0 + 30_000), 242);
        assert_eq!(used(&host, t0 + 59_999), 242, "a millisecond before");
        assert_eq!(used(&host, t0 + 60_000), 222, "the first is a minute old");
        assert_eq!(used(&host, t0 + 60_999), 222);
        assert_eq!(used(&host, t0 + 61_000), 220);
        assert_eq!(used(&host, t0 + 89_999), 220);
        assert_eq!(used(&host, t0 + 90_000), 0, "nothing lingers");
        // 4 every 5 s is 48 a minute, however long the desk runs
        let steady = format!("https://meter-test-{}", crate::random_hex(6));
        for k in 0..600u64 {
            note(&steady, 4, t0 + k * 5_000);
            assert!(used(&steady, t0 + k * 5_000) <= 48, "tick {k}");
        }
        assert_eq!(used(&steady, t0 + 599 * 5_000), 48);
        assert_eq!(used("https://never-asked.example", t0), 0);
    }

    /// Reads fill at most their share of the minute; what does not fit is told when to come back,
    /// and an order on top is counted at once whatever the reads took.
    #[test]
    fn reads_wait_at_their_share_and_orders_do_not() {
        use ip_weight::{note_kind, take, used};
        let host = format!("https://door-test-{}", crate::random_hex(6));
        let t0 = 7_000_000;
        let limit = 900;
        let mut took = 0;
        // a burst of 60 reads of 20 at the same moment: 45 fit (900), 15 wait
        let waits: Vec<Option<u64>> = (0..60)
            .map(|_| take(&host, "clearinghouseState", 20, limit, t0))
            .collect();
        for w in &waits {
            if w.is_none() {
                took += 1;
            }
        }
        assert_eq!(took, 45);
        assert_eq!(used(&host, t0), 900);
        assert!(waits[45..].iter().all(|w| *w == Some(60_000)), "{waits:?}");
        note_kind(&host, "order", 1, t0 + 1);
        assert_eq!(used(&host, t0 + 1), 901, "an order is never held");
        assert_eq!(take(&host, "l2Book", 2, limit, t0 + 59_999), Some(50));
        assert_eq!(take(&host, "l2Book", 2, limit, t0 + 60_000), None);
        // a read heavier than the share goes once the minute is empty, not never
        let empty = format!("https://door-test-{}", crate::random_hex(6));
        assert_eq!(take(&empty, "userRole", 60, 45, t0), None);
        assert_eq!(take(&empty, "userRole", 60, 45, t0 + 10), Some(60_000 - 10));
    }

    /// The exchange, which answers these many requests about its clock, each after its delay.
    fn clock_server(delays: Vec<u64>) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let served = std::thread::spawn(move || {
            for delay in delays {
                let (mut socket, _) = listener.accept().unwrap();
                let (mut heard, mut part) = (Vec::new(), [0_u8; 1_024]);
                while !String::from_utf8_lossy(&heard).contains("exchangeStatus") {
                    let n = socket.read(&mut part).unwrap();
                    heard.extend_from_slice(&part[..n]);
                }
                let body = json!({ "time": now_ms() }).to_string();
                std::thread::sleep(std::time::Duration::from_millis(delay));
                let answer = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(answer.as_bytes()).unwrap();
            }
        });
        (base, served)
    }

    /// The first answer about the clock takes longer than it may: it is asked for again, and the next one counts. When
    /// all of them are slow the fastest does: half of its way is the most it can be wrong by.
    #[tokio::test]
    async fn a_slow_answer_does_not_tell_the_clock() {
        for (delays, most) in [(vec![5_400, 0], 500), (vec![6_400, 5_200, 5_900], 2_900)] {
            let (base, served) = clock_server(delays);
            let client = HlClient::with_test_endpoint(Network::Testnet, &base).unwrap();
            let (skew_ms, rtt_ms) = client.clock_skew().await.unwrap();
            // (before the server is waited for: it would wait for ever for a question that is not asked again)
            assert!(skew_ms.abs() < most, "{skew_ms}, {rtt_ms}");
            served.join().unwrap();
        }
    }
}
