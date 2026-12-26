// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! X-Ray: who is behind the large prints of a market, what they are doing with their position,
//! and where the positions of the large accounts would be liquidated.
//!
//! Hyperliquid's public `trades` stream names both accounts of every print (`users`, buyer and
//! seller). The scanner groups the prints of one taker order, reads the position of the taker
//! behind a large order (and of the wallets and vaults the user watches) through
//! `clearinghouseState`, and compares the position before and after: `OPEN LONG`, `ADD LONG`,
//! `CLOSE LONG`, the same for shorts, `FLIP / REVERSE` and `LIQUIDATION`.
//!
//! The reads share Hyperliquid's per-IP budget (1,200 weight a minute) with the desk's trading,
//! so the scanner has a budget of its own far below it: a sliding minute of at most
//! [`MAX_BUDGET_PER_MIN`] weight, every read counted at [`CHECK_WEIGHT`], reads spaced evenly, one
//! at a time, and a pause that doubles on every HTTP 429 (or whenever the host says its own
//! requests need the room). Trading never waits for the scanner: the scanner waits for trading.
//!
//! No I/O and no clock: the host feeds prints and answers and asks [`Xray::next_request`] what to
//! read next.

use hl_core::signing::Address;
use hl_core::ws::Trade;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};

/// Weight every read is counted at. Hyperliquid weighs `clearinghouseState` lower; counting each
/// read at 20 keeps the scanner's share small whatever the published weights become.
pub const CHECK_WEIGHT: u32 = 20;
/// The most weight a minute the scanner may use (a fifth of the IP budget).
pub const MAX_BUDGET_PER_MIN: u32 = 240;
pub const MIN_BUDGET_PER_MIN: u32 = 40;
pub const DEFAULT_BUDGET_PER_MIN: u32 = 200;
const WINDOW_MS: u64 = 60_000;
/// The first pause after an HTTP 429, doubled on every further one up to the longest.
pub const BACKOFF_FIRST_MS: u64 = 30_000;
pub const BACKOFF_MAX_MS: u64 = 600_000;
/// Accounts whose positions are kept, the least recently useful dropped first.
pub const PROFILES_CAP: usize = 512;
/// Rows of the X-Ray tape kept.
pub const TAPE_CAP: usize = 200;
/// Reads waiting at most; beyond this the least urgent is dropped.
pub const QUEUE_CAP: usize = 256;
pub const WATCH_CAP: usize = 200;
pub const SCAN_MARKETS_CAP: usize = 6;
/// A read of the taker this long after its print, so the answer has the print in it.
pub const CONFIRM_AFTER_MS: u64 = 1_500;
/// A read that failed for another reason than the budget is tried again this much later...
pub const RETRY_AFTER_ERROR_MS: u64 = 30_000;
/// ...this many times in a row at most; then the account waits for its next print or due read.
pub const MAX_FAILURES: u32 = 2;
/// Positions read longer ago than this are left out of the liquidation map.
pub const MAGNET_MAX_AGE_MS: u64 = 30 * 60_000;
/// Liquidation prices further than this from the mid are not shown.
const MAGNET_RANGE_BPS: f64 = 2_500.0;
/// Liquidation prices closer together than this (bps of the mid) form one zone.
pub const MAGNET_GAP_BPS: f64 = 20.0;
pub const MAGNETS_MAX: usize = 16;
/// The taker of a watched wallet's order this large or larger is shown whatever the size limit.
const WATCHED_MIN_USD: f64 = 1_000.0;
/// A position estimate older than this is not used to label a print.
const ESTIMATE_MAX_AGE_MS: u64 = 30 * 60_000;
/// Accounts behind orders (or fills) smaller than the tape's limit are kept as candidates and read
/// when the budget has nothing more urgent to do: the largest first, while recent.
pub const CANDIDATES_CAP: usize = 64;
const CANDIDATE_MAX_AGE_MS: u64 = 5 * 60_000;
/// A candidate's order is at least this share of the tape's limit (and at least $5,000).
const CANDIDATE_SHARE: f64 = 0.1;

/// Time to live of a read: how soon the account is read again.
pub const TTL_WATCHED_MS: u64 = 60_000;
pub const TTL_ACTIVE_MS: u64 = 3 * 60_000;
pub const TTL_WHALE_MS: u64 = 10 * 60_000;
pub const TTL_SMALL_MS: u64 = 30 * 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WatchKind {
    Whale,
    Vault,
}

/// A wallet or vault the user follows.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WatchEntry {
    pub address: Address,
    #[serde(default)]
    pub label: String,
    pub kind: WatchKind,
    #[serde(default)]
    pub added_ms: u64,
    /// the desk alerts once on this account's next print on a followed market
    #[serde(default)]
    pub alert_next: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct XrayConfig {
    pub enabled: bool,
    /// a taker order this large (USD) is looked into
    pub min_print_usd: f64,
    /// an account with a position this large is followed as a whale
    pub min_position_usd: f64,
    /// weight a minute the scanner may use, within [`MIN_BUDGET_PER_MIN`]..=[`MAX_BUDGET_PER_MIN`]
    pub budget_per_min: u32,
    pub watch: Vec<WatchEntry>,
    /// markets whose prints are followed for discovery even when nothing else follows them
    pub scan_markets: Vec<String>,
}

impl Default for XrayConfig {
    fn default() -> Self {
        XrayConfig {
            enabled: true,
            min_print_usd: 100_000.0,
            min_position_usd: 500_000.0,
            budget_per_min: DEFAULT_BUDGET_PER_MIN,
            watch: Vec::new(),
            scan_markets: vec!["BTC".into(), "ETH".into(), "HYPE".into()],
        }
    }
}

impl XrayConfig {
    /// The configuration within its limits, or why it cannot be used.
    pub fn checked(mut self) -> Result<XrayConfig, String> {
        if !(self.min_print_usd >= 1_000.0) || !self.min_print_usd.is_finite() {
            return Err("the print size to look into is at least $1,000".into());
        }
        if !(self.min_position_usd >= 10_000.0) || !self.min_position_usd.is_finite() {
            return Err("the whale position size is at least $10,000".into());
        }
        if !(MIN_BUDGET_PER_MIN..=MAX_BUDGET_PER_MIN).contains(&self.budget_per_min) {
            return Err(format!(
                "the X-Ray budget is {MIN_BUDGET_PER_MIN}..={MAX_BUDGET_PER_MIN} weight a minute (Hyperliquid allows 1,200 per IP, shared with trading)"
            ));
        }
        if self.watch.len() > WATCH_CAP {
            return Err(format!("at most {WATCH_CAP} watched wallets"));
        }
        let mut seen = Vec::with_capacity(self.watch.len());
        for entry in &mut self.watch {
            if seen.contains(&entry.address) {
                return Err(format!("{} is listed twice", entry.address));
            }
            seen.push(entry.address);
            entry.label = entry.label.trim().chars().take(32).collect();
        }
        self.scan_markets.retain(|m| !m.trim().is_empty());
        self.scan_markets.dedup();
        if self.scan_markets.len() > SCAN_MARKETS_CAP {
            return Err(format!("at most {SCAN_MARKETS_CAP} scan markets"));
        }
        Ok(self)
    }
}

/// The scanner's own request budget: a sliding minute of weight, reads spaced evenly, and a pause
/// after a rate limit or while the host needs the room.
#[derive(Debug, Clone)]
pub struct WeightBudget {
    per_min: u32,
    spent: VecDeque<(u64, u32)>,
    backoff_ms: u64,
    backoff_until: u64,
    yield_until: u64,
    /// when the last 429 came; the pause resets after a long enough quiet spell
    last_limited: u64,
}

impl WeightBudget {
    pub fn new(per_min: u32) -> Self {
        WeightBudget {
            per_min: per_min.clamp(MIN_BUDGET_PER_MIN, MAX_BUDGET_PER_MIN),
            spent: VecDeque::new(),
            backoff_ms: 0,
            backoff_until: 0,
            yield_until: 0,
            last_limited: 0,
        }
    }

    pub fn per_min(&self) -> u32 {
        self.per_min
    }

    pub fn set_per_min(&mut self, per_min: u32) {
        self.per_min = per_min.clamp(MIN_BUDGET_PER_MIN, MAX_BUDGET_PER_MIN);
    }

    fn prune(&mut self, now: u64) {
        while self
            .spent
            .front()
            .is_some_and(|(at, _)| at + WINDOW_MS <= now)
        {
            self.spent.pop_front();
        }
    }

    /// Weight used in the minute ending now.
    pub fn used(&mut self, now: u64) -> u32 {
        self.prune(now);
        self.spent.iter().map(|(_, w)| w).sum()
    }

    /// Reads at this weight are this far apart at least.
    fn spacing_ms(&self, weight: u32) -> u64 {
        WINDOW_MS * weight as u64 / self.per_min.max(1) as u64
    }

    /// `Ok` and the weight is booked, or how long to wait.
    pub fn try_take(&mut self, now: u64, weight: u32) -> Result<(), u64> {
        let paused = self.backoff_until.max(self.yield_until);
        if now < paused {
            return Err(paused - now);
        }
        self.prune(now);
        if let Some((last, _)) = self.spent.back() {
            let next = last + self.spacing_ms(weight);
            if now < next {
                return Err(next - now);
            }
        }
        let used: u32 = self.spent.iter().map(|(_, w)| w).sum();
        if used + weight > self.per_min {
            // wait until enough of the window has passed
            let mut free = used + weight - self.per_min;
            for (at, w) in &self.spent {
                if *w >= free {
                    return Err((at + WINDOW_MS).saturating_sub(now).max(1));
                }
                free -= w;
            }
            return Err(WINDOW_MS);
        }
        self.spent.push_back((now, weight));
        Ok(())
    }

    /// Hyperliquid answered 429: pause, twice as long as the last pause.
    pub fn on_rate_limited(&mut self, now: u64) -> u64 {
        // a 429 long after the last one starts over from the first pause
        if self.last_limited > 0 && now.saturating_sub(self.last_limited) > 4 * BACKOFF_MAX_MS {
            self.backoff_ms = 0;
        }
        self.backoff_ms = if self.backoff_ms == 0 {
            BACKOFF_FIRST_MS
        } else {
            (self.backoff_ms * 2).min(BACKOFF_MAX_MS)
        };
        self.last_limited = now;
        self.backoff_until = now + self.backoff_ms;
        self.backoff_ms
    }

    /// A read went through: after a quiet spell twice the pause long, the pause starts over.
    pub fn on_answered(&mut self, now: u64) {
        if self.backoff_ms > 0 && now >= self.backoff_until + 2 * self.backoff_ms {
            self.backoff_ms = 0;
        }
    }

    /// The host's own requests need the room (they met a 429, or its trading budget is short):
    /// no read before `until`.
    pub fn yield_until(&mut self, until: u64) {
        self.yield_until = self.yield_until.max(until);
    }

    /// Books `weight` at once when the minute has room for it under `ceiling`, without the even
    /// spacing of the scanner's own reads: a read the user asked for by a click. `Err`: how
    /// long to wait.
    pub fn try_reserve(&mut self, now: u64, weight: u32, ceiling: u32) -> Result<(), u64> {
        // only a 429 pause holds a reservation back: the scanner's own stand-back
        // (`yield_until`) is often there to make room for it
        if now < self.backoff_until {
            return Err(self.backoff_until - now);
        }
        self.prune(now);
        let used: u32 = self.spent.iter().map(|(_, w)| w).sum();
        if used + weight > ceiling {
            let mut free = used + weight - ceiling;
            for (at, w) in &self.spent {
                if *w >= free {
                    return Err((at + WINDOW_MS).saturating_sub(now).max(1));
                }
                free -= w;
            }
            return Err(WINDOW_MS);
        }
        self.spent.push_back((now, weight));
        Ok(())
    }

    /// Gives back what a reserved read did not use (the newest bookings first).
    pub fn refund(&mut self, mut weight: u32) {
        for (_, booked) in self.spent.iter_mut().rev() {
            let back = weight.min(*booked);
            *booked -= back;
            weight -= back;
            if weight == 0 {
                break;
            }
        }
        self.spent.retain(|(_, w)| *w > 0);
    }

    /// When reads may start again, if they are paused now.
    pub fn paused_until(&self, now: u64) -> Option<u64> {
        let until = self.backoff_until.max(self.yield_until);
        (until > now).then_some(until)
    }
}

/// One position of a read account.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WhalePosition {
    pub coin: String,
    /// signed size: positive long, negative short
    pub szi: f64,
    pub entry_px: f64,
    pub position_value: f64,
    pub liquidation_px: Option<f64>,
    pub leverage: f64,
    pub cross: bool,
    pub unrealized_pnl: f64,
}

/// An account's perp positions on one dex, as `clearinghouseState` answered.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Profile {
    pub address: Address,
    /// `""` for the validator dex
    pub dex: String,
    pub account_value: f64,
    pub positions: Vec<WhalePosition>,
    pub fetched_ms: u64,
}

impl Profile {
    pub fn position(&self, coin: &str) -> Option<&WhalePosition> {
        self.positions.iter().find(|p| p.coin == coin)
    }

    pub fn largest_usd(&self) -> f64 {
        self.positions
            .iter()
            .map(|p| p.position_value.abs())
            .fold(0.0, f64::max)
    }
}

fn num(value: &Value) -> Option<f64> {
    match value {
        Value::String(s) => s.parse::<f64>().ok(),
        Value::Number(n) => n.as_f64(),
        _ => None,
    }
    .filter(|v| v.is_finite())
}

/// A `clearinghouseState` answer. `None` when it is not one (an error object, garbage).
pub fn parse_clearinghouse(address: Address, dex: &str, raw: &Value, now: u64) -> Option<Profile> {
    let summary = raw.get("marginSummary")?;
    let account_value = num(&summary["accountValue"]).unwrap_or(0.0);
    let positions = raw
        .get("assetPositions")?
        .as_array()?
        .iter()
        .filter_map(|entry| {
            let p = &entry["position"];
            let coin = p["coin"].as_str()?.to_string();
            let szi = num(&p["szi"])?;
            if szi == 0.0 {
                return None;
            }
            Some(WhalePosition {
                coin,
                szi,
                entry_px: num(&p["entryPx"]).unwrap_or(0.0),
                position_value: num(&p["positionValue"]).unwrap_or(0.0),
                liquidation_px: num(&p["liquidationPx"]).filter(|v| *v > 0.0),
                leverage: num(&p["leverage"]["value"]).unwrap_or(0.0),
                cross: p["leverage"]["type"].as_str() != Some("isolated"),
                unrealized_pnl: num(&p["unrealizedPnl"]).unwrap_or(0.0),
            })
        })
        .collect();
    Some(Profile {
        address,
        dex: dex.to_string(),
        account_value,
        positions,
        fetched_ms: now,
    })
}

/// A `vaultDetails` answer: the vault's name and, for a parent vault such as HLP, the accounts
/// that hold its positions.
pub fn parse_vault(raw: &Value) -> Option<(String, Vec<Address>)> {
    let name = raw.get("name")?.as_str().unwrap_or("").trim().to_string();
    let children = match raw["relationship"]["type"].as_str() {
        Some("parent") => raw["relationship"]["data"]["childAddresses"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|a| a.as_str().and_then(|s| Address::from_hex(s).ok()))
                    .take(32)
                    .collect()
            })
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    Some((name, children))
}

/// What an account did with its position.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Intent {
    OpenLong,
    AddLong,
    CloseLong,
    OpenShort,
    AddShort,
    CloseShort,
    Flip,
    Liquidation,
}

impl Intent {
    pub fn label(self) -> &'static str {
        match self {
            Intent::OpenLong => "OPEN LONG",
            Intent::AddLong => "ADD LONG",
            Intent::CloseLong => "CLOSE LONG",
            Intent::OpenShort => "OPEN SHORT",
            Intent::AddShort => "ADD SHORT",
            Intent::CloseShort => "CLOSE SHORT",
            Intent::Flip => "FLIP / REVERSE",
            Intent::Liquidation => "LIQUIDATION",
        }
    }
}

/// The change from a signed position `before` to `after`; `None` when it did not change (within
/// `eps`). A partial close is a close: the position got smaller on the same side.
pub fn classify(before: f64, after: f64, eps: f64) -> Option<Intent> {
    if !before.is_finite() || !after.is_finite() {
        return None;
    }
    let eps = eps.abs();
    let flat = |v: f64| v.abs() <= eps;
    if (after - before).abs() <= eps {
        return None;
    }
    Some(if flat(before) {
        if after > 0.0 {
            Intent::OpenLong
        } else {
            Intent::OpenShort
        }
    } else if before > 0.0 {
        if after > before {
            Intent::AddLong
        } else if after >= -eps {
            Intent::CloseLong
        } else {
            Intent::Flip
        }
    } else if after < before {
        Intent::AddShort
    } else if after <= eps {
        Intent::CloseShort
    } else {
        Intent::Flip
    })
}

/// A position that shrank after the price reached its liquidation price was liquidated.
/// `low` / `high` are the extremes of the price since the position was read.
pub fn liquidated(
    before: f64,
    after: f64,
    liquidation_px: Option<f64>,
    low: f64,
    high: f64,
) -> bool {
    let Some(liq) = liquidation_px else {
        return false;
    };
    if !(after.abs() < before.abs()) || after * before < 0.0 {
        return false;
    }
    if before > 0.0 {
        low > 0.0 && low <= liq
    } else {
        high > 0.0 && high >= liq
    }
}

/// Where a row of the X-Ray tape came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RowSource {
    /// prints of one taker order on a followed market
    Print,
    /// a watched account's position changed between two reads
    Read,
}

/// A row of the X-Ray tape: one taker order (or a position change of a watched account).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct XrayRow {
    pub id: u64,
    pub source: RowSource,
    pub coin: String,
    pub t_ms: u64,
    /// the taker bought (a read row: the position grew on the long side)
    pub buy: bool,
    /// average price of the prints
    pub px: f64,
    pub sz: f64,
    pub usd: f64,
    pub prints: u32,
    pub taker: Address,
    /// the watched wallet's label, the vault's name, or "whale"
    pub tag: Option<String>,
    /// the largest account on the other side and its share of the notional
    pub maker: Option<Address>,
    pub maker_usd: f64,
    pub intent: Option<Intent>,
    /// from a read of the position after the order; otherwise estimated from the last read
    pub confirmed: bool,
    pub before_szi: Option<f64>,
    pub after_szi: Option<f64>,
    /// the desk's clock when the row was made (`t_ms` is the exchange's)
    pub seen_ms: u64,
}

/// A price zone where the read positions of large accounts would be liquidated.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Magnet {
    /// whose positions: `long` zones lie below the price, `short` zones above
    pub side: &'static str,
    pub lo: f64,
    pub hi: f64,
    /// notional-weighted liquidation price of the zone
    pub px: f64,
    pub notional_usd: f64,
    pub wallets: u32,
    pub distance_bps: f64,
}

/// What to read next.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum XrayRequest {
    Clearinghouse { address: Address, dex: String },
    Vault { address: Address },
}

impl XrayRequest {
    /// The `/info` body of the read.
    pub fn body(&self) -> Value {
        match self {
            XrayRequest::Clearinghouse { address, dex } if dex.is_empty() => {
                serde_json::json!({ "type": "clearinghouseState", "user": address })
            }
            XrayRequest::Clearinghouse { address, dex } => {
                serde_json::json!({ "type": "clearinghouseState", "user": address, "dex": dex })
            }
            XrayRequest::Vault { address } => {
                serde_json::json!({ "type": "vaultDetails", "vaultAddress": address })
            }
        }
    }
}

/// Why a read failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadError {
    RateLimited,
    Other(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Priority {
    /// the taker of a large order just now: read again to see what the order did
    Confirm = 0,
    /// a watched wallet or vault whose read is due
    Watch = 1,
    /// the unknown taker of a large order
    Discover = 2,
    /// a known large account whose read is due
    Refresh = 3,
}

#[derive(Debug, Clone)]
struct Queued {
    priority: Priority,
    due_ms: u64,
    /// the market whose print asked for the read: the market on screen goes first
    coin: Option<String>,
}

/// A confirm or a discovery that has waited this long past its time is dropped: a fresh order is
/// worth more than an old one (the account is read again when its turn comes).
pub const STALE_ASK_MS: u64 = 3 * 60_000;

type Key = (Address, String);

/// Seconds of price range kept per market: as long as a read stays useful.
const PRICE_TRACK_S: u64 = MAGNET_MAX_AGE_MS / 1_000;

/// The lowest and highest print of every second of a market, for the last half hour: whether
/// the price reached a position's liquidation price between two reads of it.
#[derive(Debug, Clone, Default)]
struct PriceTrack {
    seconds: VecDeque<(u64, f64, f64)>,
}

impl PriceTrack {
    fn add(&mut self, now: u64, px: f64) {
        let second = now / 1_000;
        match self.seconds.back_mut() {
            Some((s, lo, hi)) if *s == second => {
                *lo = lo.min(px);
                *hi = hi.max(px);
            }
            _ => self.seconds.push_back((second, px, px)),
        }
        while self
            .seconds
            .front()
            .is_some_and(|(s, _, _)| s + PRICE_TRACK_S < second)
        {
            self.seconds.pop_front();
        }
    }

    /// Lowest and highest price since `from` (desk clock), `(0, 0)` with no print since.
    fn range_since(&self, from: u64) -> (f64, f64) {
        let from = from / 1_000;
        self.seconds
            .iter()
            .rev()
            .take_while(|(s, _, _)| *s >= from)
            .fold(None, |acc: Option<(f64, f64)>, (_, lo, hi)| {
                Some(acc.map_or((*lo, *hi), |(a, b)| (a.min(*lo), b.max(*hi))))
            })
            .unwrap_or((0.0, 0.0))
    }
}

#[derive(Debug, Clone, Default)]
struct Tracked {
    profile: Option<Profile>,
    /// net signed size of the prints of this account seen per coin since the read
    drift: HashMap<String, f64>,
    /// last time this account was worth keeping (a large print, a watch, a read)
    touched_ms: u64,
    /// taker of a large order recently: read more often
    active_until: u64,
    failed_until: u64,
    /// reads that failed in a row
    failures: u32,
}

/// The X-Ray scanner of one desk.
#[derive(Debug, Clone)]
pub struct Xray {
    config: XrayConfig,
    budget: WeightBudget,
    tracked: HashMap<Key, Tracked>,
    queue: HashMap<Key, Queued>,
    vault_queue: HashMap<Address, u64>,
    /// accounts not read yet behind smaller orders and large fills: (account, USD, when)
    candidates: Vec<(Key, f64, u64)>,
    /// the last read was a refresh: a candidate may take the next turn
    last_was_refresh: bool,
    /// the market on screen
    focus: String,
    in_flight: Option<XrayRequest>,
    rows: VecDeque<XrayRow>,
    next_id: u64,
    /// labels of watched accounts and of vault members (`HLP · 3`)
    labels: HashMap<Address, String>,
    /// the vault each member belongs to, and its place in the vault's list
    members: HashMap<Address, (Address, usize)>,
    /// names of the watched vaults as `vaultDetails` gave them
    vault_names: HashMap<Address, String>,
    /// markets whose every print has reached the scanner since this time
    followed_since: HashMap<String, u64>,
    prices: HashMap<String, PriceTrack>,
    stats: XrayStats,
    dirty: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct XrayStats {
    pub reads: u64,
    pub vault_reads: u64,
    /// reads of candidates made with budget nothing else needed
    pub idle_reads: u64,
    pub rate_limited: u64,
    pub errors: u64,
    pub dropped_queue: u64,
    pub last_error: Option<String>,
}

/// The scanner as the desk shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct XrayStatus {
    pub enabled: bool,
    pub budget_per_min: u32,
    pub used_last_min: u32,
    pub weight_per_read: u32,
    pub queue: usize,
    pub profiles: usize,
    pub in_flight: bool,
    pub paused_until: Option<u64>,
    pub stats: XrayStats,
}

/// A watched account (or a large one) as the desk lists it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WhaleView {
    pub address: Address,
    pub label: Option<String>,
    pub kind: Option<WatchKind>,
    pub vault: Option<Address>,
    pub account_value: Option<f64>,
    pub read_ms: Option<u64>,
    /// the position on the market asked about, if any
    pub position: Option<WhalePosition>,
    pub positions: usize,
    pub largest_usd: f64,
}

fn dex_of(coin: &str) -> Option<&str> {
    // spot pairs have no perp position to read
    if coin.starts_with('@') || coin.contains('/') {
        return None;
    }
    Some(coin.split_once(':').map_or("", |(dex, _)| dex))
}

impl Xray {
    pub fn new(config: XrayConfig) -> Self {
        let mut xray = Xray {
            budget: WeightBudget::new(config.budget_per_min),
            config: XrayConfig::default(),
            tracked: HashMap::new(),
            queue: HashMap::new(),
            vault_queue: HashMap::new(),
            candidates: Vec::new(),
            last_was_refresh: false,
            focus: String::new(),
            in_flight: None,
            rows: VecDeque::new(),
            next_id: 1,
            labels: HashMap::new(),
            members: HashMap::new(),
            vault_names: HashMap::new(),
            followed_since: HashMap::new(),
            prices: HashMap::new(),
            stats: XrayStats::default(),
            dirty: true,
        };
        xray.configure(config, 0);
        xray
    }

    pub fn config(&self) -> &XrayConfig {
        &self.config
    }

    /// A new configuration: watched accounts added are read soon, removed ones forgotten unless
    /// they are large accounts in their own right.
    pub fn configure(&mut self, config: XrayConfig, now: u64) {
        self.budget.set_per_min(config.budget_per_min);
        let before: Vec<Address> = self.config.watch.iter().map(|w| w.address).collect();
        let vaults: Vec<Address> = config
            .watch
            .iter()
            .filter(|w| w.kind == WatchKind::Vault)
            .map(|w| w.address)
            .collect();
        // the members of a vault no longer watched are nobody's members any more
        self.members.retain(|_, (vault, _)| vaults.contains(vault));
        self.vault_names.retain(|vault, _| vaults.contains(vault));
        self.vault_queue.retain(|vault, _| vaults.contains(vault));
        for entry in &config.watch {
            if !before.contains(&entry.address) {
                if entry.kind == WatchKind::Vault {
                    self.vault_queue.insert(entry.address, now);
                }
                self.enqueue((entry.address, String::new()), Priority::Watch, now);
            }
        }
        // an account no longer watched waits for nothing
        let watched = |a: &Address| {
            config.watch.iter().any(|w| w.address == *a) || self.members.contains_key(a)
        };
        let unwatched: Vec<Key> = self
            .queue
            .iter()
            .filter(|(k, q)| q.priority == Priority::Watch && !watched(&k.0))
            .map(|(k, _)| k.clone())
            .collect();
        for key in unwatched {
            self.queue.remove(&key);
        }
        self.config = config;
        self.relabel();
        self.dirty = true;
    }

    /// The labels from the watch list, the vaults' names and the vaults' members.
    fn relabel(&mut self) {
        self.labels.clear();
        for entry in &self.config.watch {
            let label = match (entry.label.is_empty(), entry.kind) {
                (false, _) => entry.label.clone(),
                (true, WatchKind::Vault) => self
                    .vault_names
                    .get(&entry.address)
                    .cloned()
                    .unwrap_or_else(|| "vault".to_string()),
                (true, WatchKind::Whale) => "watched".to_string(),
            };
            self.labels.insert(entry.address, label);
        }
        for (member, (vault, place)) in &self.members {
            if self.labels.contains_key(member) {
                continue;
            }
            let name = self
                .labels
                .get(vault)
                .cloned()
                .unwrap_or_else(|| "vault".into());
            self.labels
                .insert(*member, format!("{name} · {}", place + 1));
        }
    }

    pub fn enabled(&self) -> bool {
        self.config.enabled
    }

    /// The markets whose prints reach the scanner from now on (each with the time it started).
    pub fn follow(&mut self, markets: impl IntoIterator<Item = String>, now: u64) {
        let wanted: Vec<String> = markets.into_iter().collect();
        self.followed_since.retain(|m, _| wanted.contains(m));
        self.prices.retain(|m, _| wanted.contains(m));
        for market in wanted {
            self.followed_since.entry(market).or_insert(now);
        }
    }

    fn is_watched(&self, address: &Address) -> bool {
        self.labels.contains_key(address)
    }

    fn enqueue(&mut self, key: Key, priority: Priority, due_ms: u64) {
        self.enqueue_for(key, priority, due_ms, None);
    }

    /// The market on screen: the reads its prints ask for go before the scan markets' ones.
    pub fn focus(&mut self, coin: &str) {
        if self.focus != coin {
            self.focus = coin.to_string();
        }
    }

    fn enqueue_for(&mut self, key: Key, priority: Priority, due_ms: u64, coin: Option<&str>) {
        if let Some(item) = self.queue.get_mut(&key) {
            if let Some(coin) = coin {
                if coin == self.focus || item.coin.is_none() {
                    item.coin = Some(coin.to_string());
                }
            }
            // a read that confirms an order waits until the order is in the account; any other
            // read is due at the earliest of the asks
            item.due_ms = if priority == Priority::Confirm {
                item.due_ms.max(due_ms)
            } else {
                item.due_ms.min(due_ms)
            };
            item.priority = item.priority.min(priority);
            return;
        }
        if self.queue.len() >= QUEUE_CAP {
            // drop the least urgent: lowest priority, latest due
            let worst = self
                .queue
                .iter()
                .max_by_key(|(_, q)| (q.priority, q.due_ms))
                .map(|(k, q)| (k.clone(), q.priority));
            match worst {
                Some((worst_key, worst_priority)) if worst_priority >= priority => {
                    self.queue.remove(&worst_key);
                    self.stats.dropped_queue += 1;
                }
                _ => {
                    self.stats.dropped_queue += 1;
                    return;
                }
            }
        }
        self.queue.insert(
            key,
            Queued {
                priority,
                due_ms,
                coin: coin.map(str::to_string),
            },
        );
    }

    /// Public prints of a followed market. Large taker orders become rows of the tape and their
    /// takers are read; every print of a known account moves its position estimate.
    pub fn on_trades(&mut self, trades: &[Trade], now: u64) {
        if !self.config.enabled {
            return;
        }
        struct Group {
            coin: String,
            taker: Address,
            buy: bool,
            time: u64,
            sz: f64,
            usd: f64,
            prints: u32,
            makers: Vec<(Address, f64)>,
        }
        let mut groups: Vec<Group> = Vec::new();
        for trade in trades {
            let Some(_) = dex_of(&trade.coin) else {
                continue;
            };
            let (Some(taker), Some(maker)) = (trade.aggressor(), trade.passive()) else {
                continue;
            };
            let buy = match trade.side.as_str() {
                "B" => true,
                "A" => false,
                _ => continue,
            };
            let px = hl_core::px::to_f64(trade.px);
            let sz = hl_core::px::to_f64(trade.sz);
            if !(px > 0.0) || !(sz > 0.0) {
                continue;
            }
            let usd = px * sz;
            if let Some(track) = self.prices.get_mut(&trade.coin) {
                track.add(now, px);
            } else if self.followed_since.contains_key(&trade.coin) {
                self.prices
                    .entry(trade.coin.clone())
                    .or_default()
                    .add(now, px);
            }
            // every known party's position moves with its prints
            if !self.tracked.is_empty() {
                let dex = dex_of(&trade.coin).unwrap_or("").to_string();
                for (who, signed) in [
                    (taker, if buy { sz } else { -sz }),
                    (maker, if buy { -sz } else { sz }),
                ] {
                    if let Some(t) = self.tracked.get_mut(&(who, dex.clone())) {
                        *t.drift.entry(trade.coin.clone()).or_insert(0.0) += signed;
                    }
                }
            }
            match groups.iter_mut().find(|g| {
                g.taker == taker && g.buy == buy && g.time == trade.time && g.coin == trade.coin
            }) {
                Some(group) => {
                    group.sz += sz;
                    group.usd += usd;
                    group.prints += 1;
                    match group.makers.iter_mut().find(|(a, _)| *a == maker) {
                        Some(m) => m.1 += usd,
                        None => group.makers.push((maker, usd)),
                    }
                }
                None => groups.push(Group {
                    coin: trade.coin.clone(),
                    taker,
                    buy,
                    time: trade.time,
                    sz,
                    usd,
                    prints: 1,
                    makers: vec![(maker, usd)],
                }),
            }
        }
        for group in groups {
            let watched = self.is_watched(&group.taker);
            // an order split over two frames: the row of its first part takes the rest
            if let Some(row) = self.rows.iter_mut().rev().take(8).find(|r| {
                r.source == RowSource::Print
                    && r.taker == group.taker
                    && r.buy == group.buy
                    && r.t_ms == group.time
                    && r.coin == group.coin
            }) {
                let total = row.sz + group.sz;
                row.px = (row.px * row.sz + group.usd) / total;
                row.sz = total;
                row.usd += group.usd;
                row.prints += group.prints;
                let signed = if row.buy { group.sz } else { -group.sz };
                let mut read_already = false;
                match (row.confirmed, row.before_szi, row.after_szi) {
                    // not read yet: the estimate takes the rest of the order
                    (false, _, Some(after)) => {
                        let after = after + signed;
                        row.after_szi = Some(after);
                        row.intent = row.before_szi.and_then(|b| classify(b, after, 1e-9));
                    }
                    // read between the order's frames: the exchange fills a taker order in one
                    // block, so the read holds these prints already and the position before the
                    // order was smaller by them
                    (true, Some(before), Some(after)) => {
                        let before = before - signed;
                        row.before_szi = Some(before);
                        if row.intent != Some(Intent::Liquidation) {
                            row.intent = classify(before, after, 1e-9);
                        }
                        read_already = true;
                    }
                    _ => {}
                }
                if read_already {
                    // nor are they a move since that read
                    let key = (group.taker, dex_of(&group.coin).unwrap_or("").to_string());
                    if let Some(t) = self.tracked.get_mut(&key) {
                        *t.drift.entry(group.coin.clone()).or_insert(0.0) -= signed;
                    }
                }
                self.dirty = true;
                continue;
            }
            let large = group.usd >= self.config.min_print_usd;
            let dex = dex_of(&group.coin).unwrap_or("").to_string();
            // the makers of a large fill and the takers of smaller orders are worth a read when
            // nothing more urgent waits
            let floor = (self.config.min_print_usd * CANDIDATE_SHARE).max(5_000.0);
            for (maker, usd) in &group.makers {
                if *usd >= floor {
                    self.candidate((*maker, dex.clone()), *usd, now);
                }
            }
            if !large && !(watched && group.usd >= WATCHED_MIN_USD) {
                if group.usd >= floor {
                    self.candidate((group.taker, dex.clone()), group.usd, now);
                }
                continue;
            }
            let key = (group.taker, dex);
            let signed = if group.buy { group.sz } else { -group.sz };
            // the position before the order, from the last read and the prints seen since
            let estimate = self.tracked.get(&key).and_then(|t| {
                let profile = t.profile.as_ref()?;
                let followed = self.followed_since.get(&group.coin)?;
                if *followed > profile.fetched_ms
                    || now.saturating_sub(profile.fetched_ms) > ESTIMATE_MAX_AGE_MS
                {
                    return None;
                }
                let at_read = profile.position(&group.coin).map_or(0.0, |p| p.szi);
                let drift = t.drift.get(&group.coin).copied().unwrap_or(0.0);
                // this order's own prints are in the drift already
                Some(at_read + drift - signed)
            });
            let (maker, maker_usd) = group
                .makers
                .iter()
                .copied()
                .max_by(|a, b| a.1.total_cmp(&b.1))
                .unwrap_or((Address::ZERO, 0.0));
            let tag = self.tag_of(&key);
            let row = XrayRow {
                id: self.next_id,
                source: RowSource::Print,
                coin: group.coin.clone(),
                t_ms: group.time,
                buy: group.buy,
                px: group.usd / group.sz,
                sz: group.sz,
                usd: group.usd,
                prints: group.prints,
                taker: group.taker,
                tag,
                maker: (maker != Address::ZERO).then_some(maker),
                maker_usd,
                intent: estimate.and_then(|b| classify(b, b + signed, 1e-9)),
                confirmed: false,
                before_szi: estimate,
                after_szi: estimate.map(|b| b + signed),
                seen_ms: now,
            };
            self.next_id += 1;
            self.push_row(row);
            let tracked = self.tracked.entry(key.clone()).or_default();
            tracked.touched_ms = now;
            tracked.active_until = now + 10 * 60_000;
            let priority = if tracked.profile.is_some() || watched {
                Priority::Confirm
            } else {
                Priority::Discover
            };
            self.enqueue_for(key, priority, now + CONFIRM_AFTER_MS, Some(&group.coin));
            self.evict(now);
        }
    }

    /// An account worth a read when the budget is idle (not one the scanner knows already).
    fn candidate(&mut self, key: Key, usd: f64, now: u64) {
        if self.tracked.contains_key(&key) || self.queue.contains_key(&key) {
            return;
        }
        if let Some(c) = self.candidates.iter_mut().find(|c| c.0 == key) {
            c.1 = c.1.max(usd);
            c.2 = now;
            return;
        }
        self.candidates
            .retain(|c| now.saturating_sub(c.2) <= CANDIDATE_MAX_AGE_MS);
        if self.candidates.len() >= CANDIDATES_CAP {
            // the smallest goes
            let Some((i, smallest)) = self
                .candidates
                .iter()
                .enumerate()
                .min_by(|a, b| a.1 .1.total_cmp(&b.1 .1))
                .map(|(i, c)| (i, c.1))
            else {
                return;
            };
            if smallest >= usd {
                return;
            }
            self.candidates.swap_remove(i);
        }
        self.candidates.push((key, usd, now));
    }

    fn push_row(&mut self, row: XrayRow) {
        if self.rows.len() >= TAPE_CAP {
            self.rows.pop_front();
        }
        self.rows.push_back(row);
        self.dirty = true;
    }

    fn tag_of(&self, key: &Key) -> Option<String> {
        if let Some(label) = self.labels.get(&key.0) {
            return Some(label.clone());
        }
        let profile = self.tracked.get(key)?.profile.as_ref()?;
        (profile.largest_usd() >= self.config.min_position_usd
            || profile.account_value >= self.config.min_position_usd)
            .then(|| "whale".to_string())
    }

    /// Drops the least useful accounts beyond [`PROFILES_CAP`]: never a watched one, never one
    /// waiting for a read.
    fn evict(&mut self, now: u64) {
        if self.tracked.len() <= PROFILES_CAP {
            return;
        }
        let min_position = self.config.min_position_usd;
        let victim = self
            .tracked
            .iter()
            .filter(|(k, _)| !self.labels.contains_key(&k.0) && !self.queue.contains_key(*k))
            .filter(|(k, _)| match &self.in_flight {
                Some(XrayRequest::Clearinghouse { address, dex }) => {
                    !(k.0 == *address && k.1 == *dex)
                }
                _ => true,
            })
            .min_by_key(|(_, t)| {
                let large = t
                    .profile
                    .as_ref()
                    .is_some_and(|p| p.largest_usd() >= min_position);
                // small accounts go first, then the least recently touched
                (large, t.touched_ms.min(now))
            })
            .map(|(k, _)| k.clone());
        if let Some(key) = victim {
            self.tracked.remove(&key);
        }
    }

    fn ttl(&self, key: &Key, t: &Tracked, now: u64) -> u64 {
        if self.labels.contains_key(&key.0) {
            return TTL_WATCHED_MS;
        }
        if t.active_until > now {
            return TTL_ACTIVE_MS;
        }
        let large = t.profile.as_ref().is_some_and(|p| {
            p.largest_usd() >= self.config.min_position_usd
                || p.account_value >= self.config.min_position_usd
        });
        if large {
            TTL_WHALE_MS
        } else {
            TTL_SMALL_MS
        }
    }

    /// Queues the reads that are due (once a second is enough).
    pub fn on_tick(&mut self, now: u64) {
        if !self.config.enabled {
            return;
        }
        let mut due = Vec::new();
        for (key, t) in &self.tracked {
            if self.queue.contains_key(key) || t.failed_until > now {
                continue;
            }
            let read = t.profile.as_ref().map(|p| p.fetched_ms);
            let next = match read {
                Some(at) => at + self.ttl(key, t, now),
                None => continue,
            };
            if next <= now {
                let priority = if self.labels.contains_key(&key.0) {
                    Priority::Watch
                } else {
                    Priority::Refresh
                };
                due.push((key.clone(), priority));
            }
        }
        // watched accounts never read yet (added before the scanner ran, or failed)
        for address in self.labels.keys() {
            let key = (*address, String::new());
            let never = self
                .tracked
                .get(&key)
                .is_none_or(|t| t.profile.is_none() && t.failed_until <= now);
            if never && !self.queue.contains_key(&key) && !self.is_in_flight(&key) {
                due.push((key, Priority::Watch));
            }
        }
        for (key, priority) in due {
            self.enqueue(key, priority, now);
        }
    }

    fn is_in_flight(&self, key: &Key) -> bool {
        matches!(&self.in_flight, Some(XrayRequest::Clearinghouse { address, dex }) if *address == key.0 && *dex == key.1)
    }

    /// The next read to send now, if the budget allows one (it is booked when returned).
    pub fn next_request(&mut self, now: u64) -> Option<XrayRequest> {
        if !self.config.enabled || self.in_flight.is_some() {
            return None;
        }
        // a vault's members first: without them the vault's positions are unknown
        let vault = self
            .vault_queue
            .iter()
            .filter(|(_, due)| **due <= now)
            .min_by_key(|(_, due)| **due)
            .map(|(a, _)| *a);
        let before = self.queue.len();
        self.queue.retain(|_, q| {
            !(matches!(q.priority, Priority::Confirm | Priority::Discover)
                && now > q.due_ms + STALE_ASK_MS)
        });
        self.stats.dropped_queue += (before - self.queue.len()) as u64;
        let focus = self.focus.as_str();
        let next = self
            .queue
            .iter()
            .filter(|(_, q)| q.due_ms <= now)
            .min_by_key(|(_, q)| (q.priority, q.coin.as_deref() != Some(focus), q.due_ms))
            .map(|(k, q)| (k.clone(), q.priority));
        // Candidates use the budget nothing urgent waits for (a confirm, a watched account, a
        // large order's unknown taker, due or soon), taking turns with the refreshes of known
        // accounts so neither starves the other.
        let urgent = !self.vault_queue.is_empty()
            || self.queue.values().any(|q| q.priority < Priority::Refresh);
        let idle_turn = !urgent
            && match &next {
                None => true,
                Some((_, Priority::Refresh)) => self.last_was_refresh,
                Some(_) => false,
            };
        let idle = if idle_turn {
            let tracked = &self.tracked;
            self.candidates.retain(|c| {
                now.saturating_sub(c.2) <= CANDIDATE_MAX_AGE_MS && !tracked.contains_key(&c.0)
            });
            self.candidates
                .iter()
                .enumerate()
                .max_by(|a, b| a.1 .1.total_cmp(&b.1 .1))
                .map(|(i, c)| (i, c.0.clone()))
        } else {
            None
        };
        let (request, priority) = match (vault, &idle, &next) {
            (Some(address), _, _) => (XrayRequest::Vault { address }, None),
            (None, Some((_, key)), _) => (
                XrayRequest::Clearinghouse {
                    address: key.0,
                    dex: key.1.clone(),
                },
                None,
            ),
            (None, None, Some((key, priority))) => (
                XrayRequest::Clearinghouse {
                    address: key.0,
                    dex: key.1.clone(),
                },
                Some(*priority),
            ),
            (None, None, None) => return None,
        };
        self.budget.try_take(now, CHECK_WEIGHT).ok()?;
        match &request {
            XrayRequest::Vault { address } => {
                self.vault_queue.remove(address);
            }
            XrayRequest::Clearinghouse { address, dex } => {
                if let Some((i, _)) = idle {
                    self.candidates.swap_remove(i);
                    self.stats.idle_reads += 1;
                    self.last_was_refresh = false;
                } else {
                    self.queue.remove(&(*address, dex.clone()));
                    self.last_was_refresh = priority == Some(Priority::Refresh);
                }
            }
        }
        self.in_flight = Some(request.clone());
        Some(request)
    }

    /// The answer to the read [`Xray::next_request`] returned.
    pub fn on_answer(&mut self, request: XrayRequest, answer: Result<Value, ReadError>, now: u64) {
        if self.in_flight.as_ref() == Some(&request) {
            self.in_flight = None;
        }
        let raw = match answer {
            Ok(raw) => {
                self.budget.on_answered(now);
                raw
            }
            Err(ReadError::RateLimited) => {
                self.stats.rate_limited += 1;
                let pause = self.budget.on_rate_limited(now);
                self.stats.last_error = Some(format!(
                    "Hyperliquid answered 429: X-Ray pauses for {} s",
                    pause / 1_000
                ));
                // the read is tried again after the pause
                match request {
                    XrayRequest::Vault { address } => {
                        self.vault_queue.insert(address, now + pause);
                    }
                    XrayRequest::Clearinghouse { address, dex } => {
                        self.enqueue((address, dex), Priority::Watch, now + pause);
                    }
                }
                self.dirty = true;
                return;
            }
            Err(ReadError::Other(error)) => {
                self.stats.errors += 1;
                self.stats.last_error = Some(error);
                match request {
                    XrayRequest::Vault { address } => {
                        self.vault_queue.insert(address, now + RETRY_AFTER_ERROR_MS);
                    }
                    XrayRequest::Clearinghouse { address, dex } => {
                        let key = (address, dex);
                        let t = self.tracked.entry(key.clone()).or_default();
                        t.failed_until = now + RETRY_AFTER_ERROR_MS;
                        t.failures += 1;
                        // a few more tries, then the next print or due read asks again
                        if t.failures <= MAX_FAILURES {
                            let priority = if self.labels.contains_key(&key.0) {
                                Priority::Watch
                            } else {
                                Priority::Discover
                            };
                            self.enqueue(key, priority, now + RETRY_AFTER_ERROR_MS);
                        }
                    }
                }
                self.dirty = true;
                return;
            }
        };
        match request {
            XrayRequest::Vault { address } => {
                self.stats.vault_reads += 1;
                let Some((name, children)) = parse_vault(&raw) else {
                    self.stats.errors += 1;
                    self.stats.last_error = Some(format!("{address}: not a vault"));
                    return;
                };
                if !name.is_empty() {
                    self.vault_names
                        .insert(address, name.chars().take(32).collect());
                }
                for (place, child) in children.iter().enumerate() {
                    // a watched wallet stays the user's, whatever vault lists it
                    if self.config.watch.iter().any(|w| w.address == *child) {
                        continue;
                    }
                    self.members.insert(*child, (address, place));
                    self.enqueue((*child, String::new()), Priority::Watch, now);
                }
                self.relabel();
                self.dirty = true;
            }
            XrayRequest::Clearinghouse { address, dex } => {
                self.stats.reads += 1;
                let Some(profile) = parse_clearinghouse(address, &dex, &raw, now) else {
                    self.stats.errors += 1;
                    self.stats.last_error = Some(format!("{address}: unreadable account"));
                    return;
                };
                self.on_profile(profile, now);
            }
        }
    }

    fn on_profile(&mut self, profile: Profile, now: u64) {
        let key = (profile.address, profile.dex.clone());
        let watched = self.is_watched(&profile.address);
        let large = profile.largest_usd() >= self.config.min_position_usd
            || profile.account_value >= self.config.min_position_usd;
        let tag = self
            .labels
            .get(&profile.address)
            .cloned()
            .or_else(|| large.then(|| "whale".to_string()));
        let tracked = self.tracked.entry(key.clone()).or_default();
        let previous = tracked.profile.take();
        let drift = std::mem::take(&mut tracked.drift);
        tracked.failed_until = 0;
        tracked.failures = 0;
        tracked.touched_ms = now;
        // what the unconfirmed rows of this account said, against the read
        let mut coins: Vec<String> = profile.positions.iter().map(|p| p.coin.clone()).collect();
        if let Some(prev) = &previous {
            coins.extend(prev.positions.iter().map(|p| p.coin.clone()));
        }
        coins.extend(drift.keys().cloned());
        coins.sort();
        coins.dedup();
        let mut read_rows = Vec::new();
        for coin in coins {
            let after = profile.position(&coin).map_or(0.0, |p| p.szi);
            let before_pos = previous.as_ref().and_then(|p| p.position(&coin));
            let before = before_pos.map_or(0.0, |p| p.szi);
            let (low, high) = match (&previous, self.prices.get(&coin)) {
                (Some(prev), Some(track)) => track.range_since(prev.fetched_ms),
                _ => (0.0, 0.0),
            };
            let liquidation = previous.is_some()
                && liquidated(
                    before,
                    after,
                    before_pos.and_then(|p| p.liquidation_px),
                    low,
                    high,
                );
            // the unconfirmed rows of this account on this market since the previous read
            let since = previous.as_ref().map_or(0, |p| p.fetched_ms);
            let mut pending: Vec<&mut XrayRow> = self
                .rows
                .iter_mut()
                .filter(|r| {
                    r.source == RowSource::Print
                        && r.taker == profile.address
                        && r.coin == coin
                        && !r.confirmed
                        && r.seen_ms >= since
                })
                .collect();
            match pending.pop() {
                Some(row) => {
                    // the rows' own estimate stands when the read agrees with the newest
                    let agrees = row
                        .after_szi
                        .is_some_and(|e| (e - after).abs() <= 1e-6 * e.abs().max(1.0));
                    if agrees {
                        for older in pending {
                            older.confirmed = true;
                        }
                    } else {
                        // prints the scanner did not see moved the position too: the order is
                        // measured against the read, the position before it is the read minus it
                        let signed = if row.buy { row.sz } else { -row.sz };
                        let before_row = after - signed;
                        row.before_szi = Some(before_row);
                        row.after_szi = Some(after);
                        row.intent = classify(before_row, after, 1e-9);
                    }
                    if liquidation {
                        row.intent = Some(Intent::Liquidation);
                    }
                    row.confirmed = true;
                    if tag.is_some() {
                        row.tag = tag.clone();
                    }
                    self.dirty = true;
                }
                None if previous.is_some() => {
                    // a position change nobody printed in front of the scanner: shown for the
                    // accounts the user watches, and for liquidations of any large account
                    let moved = before + drift.get(&coin).copied().unwrap_or(0.0);
                    let intent = if liquidation {
                        Some(Intent::Liquidation)
                    } else {
                        classify(moved, after, 1e-9)
                    };
                    if let Some(intent) = intent.filter(|_| watched || liquidation) {
                        let change = after - moved;
                        let px = profile
                            .position(&coin)
                            .map(|p| p.position_value.abs() / p.szi.abs())
                            .filter(|v| v.is_finite() && *v > 0.0)
                            .or_else(|| {
                                before_pos.map(|p| {
                                    if p.szi != 0.0 {
                                        p.position_value.abs() / p.szi.abs()
                                    } else {
                                        0.0
                                    }
                                })
                            })
                            .unwrap_or(0.0);
                        read_rows.push(XrayRow {
                            id: 0,
                            source: RowSource::Read,
                            coin: coin.clone(),
                            t_ms: now,
                            buy: change > 0.0,
                            px,
                            sz: change.abs(),
                            usd: change.abs() * px,
                            prints: 0,
                            taker: profile.address,
                            tag: tag.clone(),
                            maker: None,
                            maker_usd: 0.0,
                            intent: Some(intent),
                            confirmed: true,
                            before_szi: Some(moved),
                            after_szi: Some(after),
                            seen_ms: now,
                        });
                    }
                }
                None => {}
            }
        }
        for mut row in read_rows {
            row.id = self.next_id;
            self.next_id += 1;
            self.push_row(row);
        }
        if let Some(t) = self.tracked.get_mut(&key) {
            t.profile = Some(profile);
        }
        self.dirty = true;
        self.evict(now);
    }

    /// The liquidation zones of the read positions on `coin` around `mid`.
    pub fn magnets(&self, coin: &str, mid: f64, now: u64) -> Vec<Magnet> {
        if !(mid > 0.0) || !mid.is_finite() {
            return Vec::new();
        }
        let mut points: Vec<(f64, f64, bool, Address)> = self
            .tracked
            .values()
            .filter_map(|t| t.profile.as_ref())
            .filter(|p| now.saturating_sub(p.fetched_ms) <= MAGNET_MAX_AGE_MS)
            .filter_map(|p| {
                let pos = p.position(coin)?;
                let liq = pos.liquidation_px?;
                let long = pos.szi > 0.0;
                // a long is liquidated below the price, a short above; anything else is stale
                if (long && liq >= mid) || (!long && liq <= mid) {
                    return None;
                }
                if ((liq / mid - 1.0) * 10_000.0).abs() > MAGNET_RANGE_BPS {
                    return None;
                }
                let notional = (pos.szi * mid).abs();
                Some((liq, notional, long, p.address))
            })
            .collect();
        points.sort_by(|a, b| a.0.total_cmp(&b.0));
        let gap = mid * MAGNET_GAP_BPS / 10_000.0;
        let mut zones: Vec<(Magnet, Vec<Address>, f64)> = Vec::new();
        for (px, notional, long, address) in points {
            let side = if long { "long" } else { "short" };
            match zones.last_mut() {
                Some((zone, wallets, weighted)) if zone.side == side && px - zone.hi <= gap => {
                    zone.hi = px;
                    zone.notional_usd += notional;
                    *weighted += px * notional;
                    if !wallets.contains(&address) {
                        wallets.push(address);
                    }
                }
                _ => zones.push((
                    Magnet {
                        side,
                        lo: px,
                        hi: px,
                        px,
                        notional_usd: notional,
                        wallets: 0,
                        distance_bps: 0.0,
                    },
                    vec![address],
                    px * notional,
                )),
            }
        }
        let mut magnets: Vec<Magnet> = zones
            .into_iter()
            .map(|(mut zone, wallets, weighted)| {
                zone.px = if zone.notional_usd > 0.0 {
                    weighted / zone.notional_usd
                } else {
                    zone.lo
                };
                zone.wallets = wallets.len() as u32;
                zone.distance_bps = (zone.px / mid - 1.0) * 10_000.0;
                zone
            })
            .collect();
        // the largest zones, shown in price order
        magnets.sort_by(|a, b| b.notional_usd.total_cmp(&a.notional_usd));
        magnets.truncate(MAGNETS_MAX);
        magnets.sort_by(|a, b| a.px.total_cmp(&b.px));
        magnets
    }

    /// The newest rows of the tape, newest first.
    pub fn rows(&self, limit: usize) -> impl Iterator<Item = &XrayRow> {
        self.rows.iter().rev().take(limit)
    }

    /// Watched accounts and the largest read accounts, with their position on `coin`.
    pub fn whales(&self, coin: &str, limit: usize) -> Vec<WhaleView> {
        let watch_kind = |a: &Address| {
            self.config
                .watch
                .iter()
                .find(|w| w.address == *a)
                .map(|w| w.kind)
        };
        let mut views: Vec<WhaleView> = Vec::new();
        for ((address, _), t) in &self.tracked {
            let watched = self.labels.contains_key(address);
            let profile = t.profile.as_ref();
            let largest = profile.map_or(0.0, |p| p.largest_usd());
            if !watched && largest < self.config.min_position_usd {
                continue;
            }
            if let Some(existing) = views.iter_mut().find(|v| v.address == *address) {
                // a second dex of the same account
                if let Some(p) = profile {
                    existing.positions += p.positions.len();
                    existing.largest_usd = existing.largest_usd.max(largest);
                    if existing.position.is_none() {
                        existing.position = p.position(coin).cloned();
                    }
                }
                continue;
            }
            views.push(WhaleView {
                address: *address,
                label: self.labels.get(address).cloned(),
                kind: watch_kind(address),
                vault: self.members.get(address).map(|(vault, _)| *vault),
                account_value: profile.map(|p| p.account_value),
                read_ms: profile.map(|p| p.fetched_ms),
                position: profile.and_then(|p| p.position(coin).cloned()),
                positions: profile.map_or(0, |p| p.positions.len()),
                largest_usd: largest,
            });
        }
        for entry in &self.config.watch {
            if !views.iter().any(|v| v.address == entry.address) {
                views.push(WhaleView {
                    address: entry.address,
                    label: self.labels.get(&entry.address).cloned(),
                    kind: Some(entry.kind),
                    vault: None,
                    account_value: None,
                    read_ms: None,
                    position: None,
                    positions: 0,
                    largest_usd: 0.0,
                });
            }
        }
        // watched first, then by the position on this market, then by size
        views.sort_by(|a, b| {
            let pos = |v: &WhaleView| v.position.as_ref().map_or(0.0, |p| p.position_value.abs());
            b.kind
                .is_some()
                .cmp(&a.kind.is_some())
                .then(pos(b).total_cmp(&pos(a)))
                .then(b.largest_usd.total_cmp(&a.largest_usd))
        });
        views.truncate(limit);
        views
    }

    pub fn status(&mut self, now: u64) -> XrayStatus {
        XrayStatus {
            enabled: self.config.enabled,
            budget_per_min: self.budget.per_min(),
            used_last_min: self.budget.used(now),
            weight_per_read: CHECK_WEIGHT,
            queue: self.queue.len() + self.vault_queue.len(),
            profiles: self
                .tracked
                .values()
                .filter(|t| t.profile.is_some())
                .count(),
            in_flight: self.in_flight.is_some(),
            paused_until: self.budget.paused_until(now),
            stats: self.stats.clone(),
        }
    }

    /// The host's own requests need the room until `until`.
    pub fn yield_until(&mut self, until: u64) {
        self.budget.yield_until(until);
    }

    /// Room in the minute for a read the user asked for, up to the hard ceiling
    /// ([`MAX_BUDGET_PER_MIN`]) whatever the scanner's own budget is. `Err`: how long to wait.
    pub fn reserve(&mut self, now: u64, weight: u32) -> Result<(), u64> {
        self.budget.try_reserve(now, weight, MAX_BUDGET_PER_MIN)
    }

    /// Gives back the part of a reservation a read did not use.
    pub fn refund(&mut self, weight: u32) {
        self.budget.refund(weight);
    }

    /// A read made on a reservation met a 429: the scanner pauses as for one of its own.
    pub fn rate_limited(&mut self, now: u64) -> u64 {
        self.stats.rate_limited += 1;
        self.dirty = true;
        self.budget.on_rate_limited(now)
    }

    /// The label of a watched account or of a vault's member, if it has one.
    pub fn label_of(&self, address: &Address) -> Option<&str> {
        self.labels.get(address).map(String::as_str)
    }

    /// The vault an account belongs to (as one of the accounts that hold its positions).
    pub fn vault_of(&self, address: &Address) -> Option<Address> {
        self.members.get(address).map(|(vault, _)| *vault)
    }

    /// The rows of the tape whose taker or largest maker is `address`, newest first.
    pub fn rows_of(&self, address: &Address, limit: usize) -> Vec<&XrayRow> {
        self.rows
            .iter()
            .rev()
            .filter(|row| row.taker == *address || row.maker == Some(*address))
            .take(limit)
            .collect()
    }

    /// Whether anything shown changed since the last call.
    pub fn take_dirty(&mut self) -> bool {
        std::mem::take(&mut self.dirty)
    }

    /// Accounts waiting for an idle read.
    pub fn candidates(&self) -> usize {
        self.candidates.len()
    }

    /// Sizes of the collections, for the "nothing grows without bound" checks.
    pub fn footprint(&self) -> (usize, usize, usize, usize) {
        (
            self.tracked.len(),
            self.queue.len() + self.vault_queue.len(),
            self.rows.len(),
            self.labels.len(),
        )
    }
}

#[cfg(test)]
#[path = "xray_tests.rs"]
mod tests;
